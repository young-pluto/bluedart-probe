// ============================================================================
// BLUEDART PRODUCTION TRACKER v2 — Lifecycle Tracking
// Reads AWBs from Sheet1 → Tracks via BlueDart → Writes lifecycle data to Sheet2
// ============================================================================

require("dotenv").config();
const axios = require("axios");
const { google } = require("googleapis");
const path = require("path");
const fs = require("fs");
const config = require("./config"); // Removed external config to keep it self-contained or updated
const { readActiveAwbs, writeLifecycleResults, markTerminalStatuses, cleanupExpiredRecords, logProbeRun, disconnect, getAllLifecycleRecords } = require("./mongodb");
const { uploadToS3 } = require("./s3-upload");

// ── Configuration ────────────────────────────────────────────────────────────
// const config = {
//     production: {
//         gateway: "https://api.bluedart.com",
//         trackingV1: "/servlet/RoutingServlet",
//         login: "/servlet/RoutingServlet",
//     },
//     batch: {
//         size: 25,          // Increased to 25
//         delayMs: 2000,     // 2s delay
//         backoffMs: 5000,   // 5s backoff
//     },
//     maxRetries: 3,         // Max retries per batch
//     circuitBreakerErrors: 5 // Abort after 5 failed batches
// };

// ── Credentials ──────────────────────────────────────────────────────────────
const BLUEDART = {
    clientApiKey: process.env.BLUEDART_CLIENT_API_KEY,
    clientSecretKey: process.env.BLUEDART_CLIENT_API_SECRET_KEY,
    loginId: process.env.BLUEDART_LOGIN_ID || "GGN76970",
    trackingLicence: process.env.BLUEDART_TRACKING_LICENCE_KEY,
};

// ── Google Sheets Auth ───────────────────────────────────────────────────────
function getSheetsClient() {
    const keyFile = path.join(__dirname, "bluedart-sla-a4af7c72fc1a.json");
    const auth = new google.auth.GoogleAuth({
        keyFile,
        scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    return google.sheets({ version: "v4", auth });
}

// ── Read AWBs from Sheet1 ────────────────────────────────────────────────────
async function readAwbsFromSheet(sheets) {
    console.log("📖 Reading AWBs from Sheet1...");
    const res = await sheets.spreadsheets.values.get({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `${config.sheets.sourceSheet}!A2:A`,
    });
    const rows = res.data.values || [];
    const awbs = rows.map(r => r[0]).filter(Boolean);
    console.log(`   Found ${awbs.length} AWBs`);
    return awbs;
}

// ── Get BlueDart JWT Token ───────────────────────────────────────────────────
async function getJwtToken() {
    console.log("🔑 Authenticating with BlueDart...");
    const authUrl = `${config.production.gateway}${config.production.authEndpoint}`;
    const maskedKey = BLUEDART.clientApiKey ? `${BLUEDART.clientApiKey.substring(0, 4)}...` : "UNDEFINED";

    console.log(`   URL: ${authUrl}`);
    console.log(`   ClientID: ${maskedKey}`);

    const res = await axios.get(
        authUrl,
        {
            headers: {
                ClientID: BLUEDART.clientApiKey,
                clientSecret: BLUEDART.clientSecretKey,
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            },
            timeout: 10000,
        }
    );
    const token = res.data?.JWTToken;
    if (!token) throw new Error("No JWT token received");
    console.log("   ✅ Got token");
    return token;
}

// ── Track a batch of AWBs ────────────────────────────────────────────────────
async function trackBatch(awbs, jwtToken) {
    const params = new URLSearchParams({
        handler: "tnt", action: "custawbquery", loginid: BLUEDART.loginId,
        awb: "awb", numbers: awbs.join(","), format: "json",
        lickey: BLUEDART.trackingLicence, verno: "1", scan: "1",
    });
    const url = `${config.production.gateway}${config.production.trackingV1}?${params}`;
    const res = await axios.get(url, {
        headers: { JWTToken: jwtToken },
        timeout: 15000,
    });
    return res.data;
}

// ══════════════════════════════════════════════════════════════════════════════
// LIFECYCLE ANALYSIS ENGINE
// ══════════════════════════════════════════════════════════════════════════════

// BlueDart scan classifications
const SCAN_PATTERNS = {
    // Out For Delivery patterns
    OFD: [
        "SHIPMENT OUT FOR DELIVERY",
    ],
    // Non-Delivery Report / failed delivery patterns
    NDR: [
        "CONSIGNEE'S ADDRESS INCOMPLETE/INCORRECT",
        "CNEE REFUSED",
        "CNEE NOT AVAILABLE",
        "WRONG PINCODE",
        "CONSIGNEE REFUSED",
        "DELIVERY NOT ATTEMPTED",
        "INCOMPLETE ADDRESS",
        "OFFICE CLOSED",
        "ADDRESS NOT LOCATABLE",
        "DOOR LOCKED",
        "NOT ATTENDED",
        "CONTACT NUMBER NOT REACHABLE",
        "RESTRICTED ENTRY",
        "CONSIGNEE OUT OF STATION",
        "OTP NOT SHARED",
        "ID NOT SHARED",
        "SECURITY REFUSED",
        "CNEE REFUSED ID/OTP NOT SHARED",
    ],
    // Delivered
    DELIVERED: [
        "SHIPMENT DELIVERED",
    ],
    // RTO (Return to Origin)
    RTO: [
        "RETURNED TO ORIGIN",
        "RETURN SHIPMENT",
    ],
};

function matchesPattern(scanText, patterns) {
    const upper = (scanText || "").toUpperCase().trim();
    return patterns.some(p => upper.includes(p));
}

function analyzeLifecycle(shipment) {
    const scans = shipment.Scans || [];
    // BlueDart returns scans newest-first; reverse for chronological order
    const chronologicalScans = [...scans].reverse();

    const lifecycle = {
        awb: shipment.WaybillNo || "",
        currentStatus: shipment.Status || "",
        statusType: shipment.StatusType || "",  // DL=Delivered, IT=In Transit, UD=Update, RT=RTO
        statusDate: shipment.StatusDate || "",
        statusTime: shipment.StatusTime || "",
        origin: shipment.Origin || "",
        destination: shipment.Destination || "",
        productType: shipment.ProductType || "",
        service: shipment.Service || "",
        weight: shipment.Weight || "",

        // OFD tracking
        ofdCount: 0,
        firstOfdDate: "",
        firstOfdTime: "",
        latestOfdDate: "",
        latestOfdTime: "",

        // NDR tracking
        ndrAttemptCount: 0,
        firstNdrDate: "",
        firstNdrTime: "",
        firstNdrRemark: "",
        latestNdrDate: "",
        latestNdrTime: "",
        latestNdrRemark: "",

        // Delivery
        deliveredDate: "",
        deliveredTime: "",
        deliveredLocation: "",

        // RTO
        rtoDate: "",
        rtoTime: "",

        // Latest scan info
        latestTrackInfo: "",
        latestLocation: "",
        latestScanDate: "",
        latestScanTime: "",

        // Journey summary
        totalScans: scans.length,
        journeySummary: "",
    };

    // Walk through scans chronologically (oldest first)
    const journeySteps = [];

    for (const scan of chronologicalScans) {
        const d = scan.ScanDetail;
        if (!d) continue;

        const scanText = (d.Scan || "").trim();
        const scanDate = d.ScanDate || "";
        const scanTime = d.ScanTime || "";
        const scanLocation = d.ScannedLocation || "";

        // Build journey summary
        journeySteps.push(`${scanDate} ${scanTime} - ${scanText} (${scanLocation})`);

        // Check for OFD
        if (matchesPattern(scanText, SCAN_PATTERNS.OFD)) {
            lifecycle.ofdCount++;
            if (!lifecycle.firstOfdDate) {
                lifecycle.firstOfdDate = scanDate;
                lifecycle.firstOfdTime = scanTime;
            }
            lifecycle.latestOfdDate = scanDate;
            lifecycle.latestOfdTime = scanTime;
        }

        // Check for NDR
        if (matchesPattern(scanText, SCAN_PATTERNS.NDR)) {
            lifecycle.ndrAttemptCount++;
            if (!lifecycle.firstNdrDate) {
                lifecycle.firstNdrDate = scanDate;
                lifecycle.firstNdrTime = scanTime;
                lifecycle.firstNdrRemark = scanText;
            }
            lifecycle.latestNdrDate = scanDate;
            lifecycle.latestNdrTime = scanTime;
            lifecycle.latestNdrRemark = scanText;
        }

        // Check for Delivered
        if (matchesPattern(scanText, SCAN_PATTERNS.DELIVERED)) {
            lifecycle.deliveredDate = scanDate;
            lifecycle.deliveredTime = scanTime;
            lifecycle.deliveredLocation = scanLocation;
        }

        // Check for RTO
        if (matchesPattern(scanText, SCAN_PATTERNS.RTO)) {
            lifecycle.rtoDate = scanDate;
            lifecycle.rtoTime = scanTime;
        }
    }

    // Latest scan (from the original order — first element is newest)
    if (scans.length > 0 && scans[0].ScanDetail) {
        const latest = scans[0].ScanDetail;
        lifecycle.latestTrackInfo = (latest.Scan || "").trim();
        lifecycle.latestLocation = latest.ScannedLocation || "";
        lifecycle.latestScanDate = latest.ScanDate || "";
        lifecycle.latestScanTime = latest.ScanTime || "";
    }

    // Delivery attempts = OFD count (each OFD is an attempt)
    // Journey summary = condensed timeline
    lifecycle.journeySummary = journeySteps.join(" → ");

    return lifecycle;
}

// ── Parse all shipments through lifecycle engine ─────────────────────────────
function parseAllShipments(apiResponse) {
    const shipments = apiResponse?.ShipmentData?.Shipment;
    if (!shipments) return [];
    const list = Array.isArray(shipments) ? shipments : [shipments];
    return list.map(analyzeLifecycle);
}

// ── Write results to Sheet2 ──────────────────────────────────────────────────
async function writeResultsToSheet(sheets, allRows) {
    console.log(`\n📝 Writing ${allRows.length} results to "${config.sheets.outputSheet}"...`);

    const headers = [
        "AWB", "Current Status", "Status Type", "Status Date", "Status Time",
        "Origin", "Destination", "Product Type", "Service", "Weight",
        "Delivery Attempts (OFD Count)", "First OFD Date", "First OFD Time",
        "Latest OFD Date", "Latest OFD Time",
        "NDR Attempt Count", "First NDR Date", "First NDR Time", "First NDR Remark",
        "Latest NDR Date", "Latest NDR Time", "Latest NDR Remark",
        "Delivered Date", "Delivered Time", "Delivered Location",
        "RTO Date", "RTO Time",
        "Latest Track Info", "Latest Location", "Latest Scan Date", "Latest Scan Time",
        "Total Scans", "Journey Summary", "Last Updated",
    ];

    const now = new Date().toISOString();
    const dataRows = allRows.map(r => [
        r.awb, r.currentStatus, r.statusType, r.statusDate, r.statusTime,
        r.origin, r.destination, r.productType, r.service, r.weight,
        r.ofdCount, r.firstOfdDate, r.firstOfdTime,
        r.latestOfdDate, r.latestOfdTime,
        r.ndrAttemptCount, r.firstNdrDate, r.firstNdrTime, r.firstNdrRemark,
        r.latestNdrDate, r.latestNdrTime, r.latestNdrRemark,
        r.deliveredDate, r.deliveredTime, r.deliveredLocation,
        r.rtoDate, r.rtoTime,
        r.latestTrackInfo, r.latestLocation, r.latestScanDate, r.latestScanTime,
        r.totalScans, r.journeySummary, now,
    ]);

    // Ensure output tab exists
    try {
        const spreadsheet = await sheets.spreadsheets.get({
            spreadsheetId: config.sheets.spreadsheetId,
        });
        const sheetExists = spreadsheet.data.sheets.some(
            s => s.properties.title === config.sheets.outputSheet
        );
        if (!sheetExists) {
            console.log(`   Creating new tab "${config.sheets.outputSheet}"...`);
            await sheets.spreadsheets.batchUpdate({
                spreadsheetId: config.sheets.spreadsheetId,
                requestBody: {
                    requests: [{
                        addSheet: { properties: { title: config.sheets.outputSheet } }
                    }]
                }
            });
        }
    } catch (e) {
        console.log(`   ⚠️  Could not check/create sheet: ${e.message}`);
    }

    // Clear and write
    try {
        await sheets.spreadsheets.values.clear({
            spreadsheetId: config.sheets.spreadsheetId,
            range: `'${config.sheets.outputSheet}'!A:AH`,
        });
    } catch (e) { /* ignore */ }

    await sheets.spreadsheets.values.update({
        spreadsheetId: config.sheets.spreadsheetId,
        range: `'${config.sheets.outputSheet}'!A1`,
        valueInputOption: "RAW",
        requestBody: { values: [headers, ...dataRows] },
    });

    console.log("   ✅ Sheet updated");
}

// ── Utility ──────────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// ── Main Pipeline ────────────────────────────────────────────────────────────
// ── Track a batch of AWBs with Retry ─────────────────────────────────────────
async function trackBatchWithRetry(awbs, jwtToken, maxRetries = config.maxRetries) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            return await trackBatch(awbs, jwtToken);
        } catch (e) {
            const isAuthError = e.response?.status === 401;
            const isRateLimit = e.response?.status === 429;

            if (isAuthError) {
                console.log('   🔄 Token expired (401). Refreshing...');
                jwtToken = await getJwtToken();
                continue;
            }

            if (attempt < maxRetries - 1) {
                const delay = isRateLimit ? config.batch.backoffMs : 1000 * Math.pow(2, attempt);
                console.log(`   ⏳ Batch retry ${attempt + 1}/${maxRetries} after ${delay}ms...`);
                await sleep(delay);
            } else {
                throw e;
            }
        }
    }
}

exports.handler = async (event, context) => {
    // AWS Lambda optimization: freeze the process as soon as the callback is called
    if (context) {
        context.callbackWaitsForEmptyEventLoop = false;
    }

    const isDryRun = (event && event.dryRun) || process.argv.includes('--dry-run');

    if (isDryRun) {
        console.log('🚧 RUNNING IN DRY-RUN MODE: No changes will be written to MongoDB 🚧');
    }

    console.log(`\n[${new Date().toISOString()}] Starting BlueDart Tracking Probe...`);
    const startTime = Date.now();

    // Stats for this run
    let runStats = {
        total: 0,
        success: 0,
        apiErrors: 0,
        delivered: 0,
        rto: 0,
        cleanupCount: 0
    };
    let status = 'SUCCESS';
    let errorMessage = '';

    try {
        // 1. Cleanup old records first
        console.log('🧹 Checking for expired records...');
        const cleanup = await cleanupExpiredRecords(isDryRun);
        runStats.cleanupCount = cleanup.deletedTracking + cleanup.deletedLifecycle;

        const sheets = getSheetsClient();

        // 2. Read ONLY Active AWBs
        const awbs = await readActiveAwbs();

        if (awbs.length === 0) {
            console.log("❌ No ACTIVE AWBs found. Nothing to track.");
            return { statusCode: 200, body: "No ACTIVE AWBs found" };
        }
        runStats.total = awbs.length;

        let jwtToken = await getJwtToken();

        const batchSize = config.batch.size;
        const totalBatches = Math.ceil(awbs.length / batchSize);
        const allResults = [];
        let consecutiveFailures = 0;

        console.log(`\n📡 Tracking ${awbs.length} AWBs in ${totalBatches} batch(es) of ${batchSize}...\n`);

        for (let i = 0; i < totalBatches; i++) {
            // Circuit Breaker
            if (consecutiveFailures >= config.circuitBreakerErrors) {
                const msg = `🔴 CIRCUIT BREAKER TRIPPED: ${consecutiveFailures} consecutive batch failures. Aborting run.`;
                console.error(msg);
                status = 'FAILED';
                errorMessage = msg;
                break;
            }

            const batch = awbs.slice(i * batchSize, (i + 1) * batchSize);
            const batchNum = i + 1;

            console.log(`   Batch ${batchNum}/${totalBatches}: ${batch.length} AWBs`);

            try {
                const response = await trackBatchWithRetry(batch, jwtToken);
                const parsed = parseAllShipments(response);
                allResults.push(...parsed);
                runStats.success += parsed.length;
                consecutiveFailures = 0; // Reset on success

                // Quick stats
                const dlv = parsed.filter(r => r.deliveredDate).length;
                const rto = parsed.filter(r => r.rtoDate).length;
                console.log(`   ✅ Success: ${parsed.length} results | ${dlv} delivered, ${rto} RTO`);

            } catch (e) {
                console.log(`   ❌ Batch ${batchNum} failed: ${e.message}`);
                consecutiveFailures++;
                runStats.apiErrors += batch.length;

                // Add error placeholders
                for (const awb of batch) {
                    allResults.push({
                        awb, currentStatus: "API_ERROR", latestTrackInfo: e.message,
                        lastUpdated: new Date()
                    });
                }
            }

            if (i < totalBatches - 1) {
                await sleep(config.batch.delayMs);
            }
        }

        // 3. Write results to MongoDB
        if (allResults.length > 0) {
            console.log('\nSyncing lifecycle results to MongoDB...');
            await writeLifecycleResults(allResults, isDryRun);

            // 4. Update Terminal Statuses (Delivered/RTO)
            const terminalUpdates = await markTerminalStatuses(allResults, isDryRun);
            runStats.delivered = terminalUpdates.delivered;
            runStats.rto = terminalUpdates.rto;

            // 5. Write to Sheets (Backup)
            // FETCH FULL HISTORY for reporting, not just what we tracked today
            if (!isDryRun) {
                console.log('\n📊 Fetching full tracking history for report...');
                const fullHistory = await getAllLifecycleRecords();
                await writeResultsToSheet(sheets, fullHistory);

                // 6. Upload to S3 (Public Excel)
                // Use a standard name or timestamped name
                await uploadToS3(fullHistory, "tracking_report.xlsx");
            } else {
                console.log('\n📊 Fetching full tracking history for report (DRY RUN)...');
                const fullHistory = await getAllLifecycleRecords();
                console.log(`[DRY RUN] Would write ${fullHistory.length} rows (full history) to Google Sheet & S3.`);
            }
        }

        // Summary
        const duration = ((Date.now() - startTime) / 1000).toFixed(2);
        console.log(`\n✅ Probe Complete in ${duration}s`);
        console.log(`Stats: ${runStats.success} tracked, ${runStats.apiErrors} errors, ${runStats.delivered} new delivered, ${runStats.rto} new RTO`);

        return {
            statusCode: 200,
            body: JSON.stringify({
                message: "Probe Complete",
                stats: runStats,
                duration
            })
        };

    } catch (e) {
        console.error(`\n❌ Fatal error: ${e.message}`);
        if (e.response?.data) {
            console.error("   API Response:", JSON.stringify(e.response.data));
        }
        status = 'FAILED';
        errorMessage = e.message;
        process.exitCode = 1;
        throw e; // Ensure Lambda sees the error
    } finally {
        // Log the run
        await logProbeRun({
            runType: 'TRACKING',
            completedAt: new Date(),
            status,
            isDryRun,
            stats: runStats,
            errorMessage
        });

        // In Lambda mode with callbackWaitsForEmptyEventLoop = false, we usually keep connection open.
        // But to be safe and avoid "max connections" issues on small clusters, we can close it if we want,
        // OR rely on freezing. Mongoose recommends creating connection outside handler.
        // We are creating it lazily inside `connect()`.
        if (!context) {
            await disconnect();
        } else {
            console.log('[LAMBDA] Keeping MongoDB connection open');
        }
    }
};

// Run directly if called via CLI
if (require.main === module) {
    exports.handler({}, null);
}

