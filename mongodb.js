const mongoose = require('mongoose');

let isConnected = false;

// Schema for AWB lifecycle/tracking data (from BlueDart)
// Schema for AWB lifecycle/tracking data (from BlueDart)
const lifecycleSchema = new mongoose.Schema({
    awb: { type: String, required: true, unique: true, index: true },
    currentStatus: { type: String, default: '' },
    statusType: { type: String, default: '' },
    statusDate: { type: String, default: '' },
    statusTime: { type: String, default: '' },
    origin: { type: String, default: '' },
    destination: { type: String, default: '' },
    productType: { type: String, default: '' },
    service: { type: String, default: '' },
    weight: { type: String, default: '' },

    // OFD tracking
    ofdCount: { type: Number, default: 0 },
    firstOfdDate: { type: String, default: '' },
    firstOfdTime: { type: String, default: '' },
    latestOfdDate: { type: String, default: '' },
    latestOfdTime: { type: String, default: '' },

    // NDR tracking
    ndrAttemptCount: { type: Number, default: 0 },
    firstNdrDate: { type: String, default: '' },
    firstNdrTime: { type: String, default: '' },
    firstNdrRemark: { type: String, default: '' },
    latestNdrDate: { type: String, default: '' },
    latestNdrTime: { type: String, default: '' },
    latestNdrRemark: { type: String, default: '' },

    // Delivery
    deliveredDate: { type: String, default: '' },
    deliveredTime: { type: String, default: '' },
    deliveredLocation: { type: String, default: '' },

    // RTO
    rtoDate: { type: String, default: '' },
    rtoTime: { type: String, default: '' },

    // Latest scan info
    latestTrackInfo: { type: String, default: '' },
    latestLocation: { type: String, default: '' },
    latestScanDate: { type: String, default: '' },
    latestScanTime: { type: String, default: '' },

    // Journey
    totalScans: { type: Number, default: 0 },
    journeySummary: { type: String, default: '' },

    lastUpdated: { type: Date, default: Date.now },
}, { strict: true, strictQuery: true });

const AWBLifecycle = mongoose.model('AWBLifecycle', lifecycleSchema, 'awbLifecycle');

// Schema to read/update AWBs from the extraction collection
const awbTrackingSchema = new mongoose.Schema({
    awb: String,
    created: Date,
    dispatched: Date,
    // ACTIVE = needs tracking, DELIVERED/RTO = stop tracking, EXPIRED = pending delete
    trackingStatus: { type: String, default: 'ACTIVE', enum: ['ACTIVE', 'DELIVERED', 'RTO', 'EXPIRED'], index: true },
    extractedAt: Date,
}, { strict: true, strictQuery: true });
const AWBTracking = mongoose.model('AWBTracking', awbTrackingSchema, 'awbTracking');

// Schema for logging probe runs (Audit Trail) - same collection as extraction runs
const runLogSchema = new mongoose.Schema({
    runType: { type: String, enum: ['EXTRACTION', 'TRACKING', 'CLEANUP'], required: true },
    startedAt: { type: Date, default: Date.now },
    completedAt: Date,
    status: { type: String, enum: ['SUCCESS', 'PARTIAL', 'FAILED'] },
    isDryRun: { type: Boolean, default: false }, // Track dry runs
    stats: {
        total: Number, // AWBs attempted
        success: Number, // Tracking API success
        apiErrors: Number,
        delivered: Number, // Newly marked delivered
        rto: Number, // Newly marked RTO
        cleanupCount: Number, // Deleted records
    },
    errorMessage: String,
}, { strict: true, strictQuery: true });

const RunLog = mongoose.model('RunLog', runLogSchema, 'extractionRuns');

async function connect() {
    if (isConnected) return;
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('Missing MONGODB_URI in .env');

    // Safety check: Ensure we are connecting to the correct database
    if (!uri.includes('dailyobjects') && !uri.includes('marche')) {
        // console.warn('⚠️  Warning: MONGODB_URI check failed.');
    }

    await mongoose.connect(uri);
    isConnected = true;
    console.log('✅ Connected to MongoDB');
}

async function disconnect() {
    if (isConnected) {
        await mongoose.disconnect();
        isConnected = false;
        console.log('🔌 Disconnected from MongoDB');
    }
}

/**
 * Read ACTIVE AWBs from the awbTracking collection.
 * Skips DELIVERED, RTO, or EXPIRED AWBs to save API calls.
 */
async function readActiveAwbs() {
    await connect();
    // Only fetch AWBs that are still ACTIVE
    const docs = await AWBTracking.find({ trackingStatus: 'ACTIVE' }, { awb: 1, _id: 0 }).lean();
    const awbs = docs.map(d => d.awb).filter(Boolean);
    console.log(`📖 Read ${awbs.length} ACTIVE AWBs from MongoDB (awbTracking)`);
    return awbs;
}

/**
 * Write lifecycle results to MongoDB (replaces writing to Sheet2).
 * Uses upsert so re-running updates existing records with latest data.
 * @param {Array} allRows - Data to write
 * @param {boolean} [dryRun=false] - If true, skip DB writes
 */
async function writeLifecycleResults(allRows, dryRun = false) {
    if (dryRun) {
        console.log(`[DRY RUN] Would write ${allRows.length} lifecycle results to MongoDB.`);
        return { added: allRows.length, updated: 0, errors: 0 };
    }

    await connect();

    console.log(`📝 Writing ${allRows.length} lifecycle results to MongoDB (awbLifecycle)...`);

    let added = 0, updated = 0, errors = 0;

    const bulkOps = allRows.map(row => ({
        updateOne: {
            filter: { awb: row.awb },
            update: { $set: { ...row, lastUpdated: new Date() } },
            upsert: true
        }
    }));

    if (bulkOps.length === 0) return { added: 0, updated: 0, errors: 0 };

    try {
        const result = await AWBLifecycle.bulkWrite(bulkOps);
        // bulkWrite result structure: { nUpserted, nModified, ... }
        // It doesn't map 1:1 to "added/updated" simply, but:
        // nUpserted = new documents
        // nModified = existing documents updated
        // nMatched = existing documents found (might not be modified if data is identical, but we set lastUpdated so they should modify)

        added = result.upsertedCount;
        updated = result.modifiedCount;

        console.log(`   ✅ MongoDB: Added ${added} | Updated ${updated}`);
    } catch (err) {
        errors = bulkOps.length; // Assume all failed if bulk write fails
        console.error(`   ⚠️ Error during bulk write: ${err.message}`);
    }

    return { added, updated, errors };
}

/**
 * Mark AWBs as DELIVERED or RTO in awbTracking so they aren't tracked again.
 * @param {Array} lifecycleResults - Analysis results
 * @param {boolean} [dryRun=false] - If true, skip DB updates
 */
async function markTerminalStatuses(lifecycleResults, dryRun = false) {
    let delivered = 0, rto = 0;

    // Count theoretical updates first
    const toUpdate = lifecycleResults.filter(r => r.deliveredDate || r.rtoDate);

    if (dryRun) {
        delivered = lifecycleResults.filter(r => r.deliveredDate).length;
        rto = lifecycleResults.filter(r => r.rtoDate).length;
        if (delivered > 0 || rto > 0) {
            console.log(`[DRY RUN] Would mark ${delivered} as DELIVERED and ${rto} as RTO in awbTracking.`);
        }
        return { delivered, rto };
    }

    await connect();

    for (const result of lifecycleResults) {
        if (result.deliveredDate) {
            await AWBTracking.updateOne({ awb: result.awb }, { trackingStatus: 'DELIVERED' });
            delivered++;
        } else if (result.rtoDate) {
            await AWBTracking.updateOne({ awb: result.awb }, { trackingStatus: 'RTO' });
            rto++;
        }
    }

    if (delivered > 0 || rto > 0) {
        console.log(`🏁 Terminal Status Update: Marked ${delivered} as DELIVERED, ${rto} as RTO.`);
    }
    return { delivered, rto };
}

/**
 * Clean up records older than 90 days.
 * @param {boolean} [dryRun=false] - If true, skip deletions
 */
async function cleanupExpiredRecords(dryRun = false) {
    await connect();
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

    if (dryRun) {
        const expiredTracking = await AWBTracking.countDocuments({ trackingStatus: 'EXPIRED' });
        const oldLifecycle = await AWBLifecycle.countDocuments({ lastUpdated: { $lt: cutoff } });
        console.log(`[DRY RUN] Would delete ~${expiredTracking} expired tracking records and ~${oldLifecycle} old lifecycle records.`);
        return { markedExpired: 0, deletedTracking: expiredTracking, deletedLifecycle: oldLifecycle };
    }

    // Mark old AWBs as expired (if not already)
    const marked = await AWBTracking.updateMany(
        { extractedAt: { $lt: cutoff }, trackingStatus: { $ne: 'EXPIRED' } },
        { $set: { trackingStatus: 'EXPIRED' } }
    );

    // Hard delete expired records from both collections
    const deletedTracking = await AWBTracking.deleteMany({ trackingStatus: 'EXPIRED' });
    const deletedLifecycle = await AWBLifecycle.deleteMany({ lastUpdated: { $lt: cutoff } });

    if (deletedTracking.deletedCount > 0 || deletedLifecycle.deletedCount > 0) {
        console.log(`🧹 Cleanup: Deleted ${deletedTracking.deletedCount} old tracking records and ${deletedLifecycle.deletedCount} old lifecycle records.`);
    }

    return {
        markedExpired: marked.modifiedCount,
        deletedTracking: deletedTracking.deletedCount,
        deletedLifecycle: deletedLifecycle.deletedCount
    };
}

/**
 * Fetch ALL lifecycle records for reporting (Active + Delivered + RTO)
 * Sorts by lastUpdated descending (most recently updated first)
 */
async function getAllLifecycleRecords() {
    await connect();
    const docs = await AWBLifecycle.find({}).sort({ lastUpdated: -1 }).lean();
    console.log(`📖 Read ${docs.length} total history records from MongoDB (awbLifecycle)`);
    return docs;
}

async function logProbeRun(runData) {
    await connect();
    try {
        await RunLog.create(runData);
        console.log('📝 Run logged to extractionRuns');
    } catch (e) {
        console.error('⚠️ Failed to log run:', e.message);
    }
}

module.exports = {
    connect, disconnect,
    readActiveAwbs, writeLifecycleResults, markTerminalStatuses, cleanupExpiredRecords, logProbeRun, getAllLifecycleRecords,
    AWBLifecycle, AWBTracking
};
