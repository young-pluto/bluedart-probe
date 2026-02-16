const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");
const xlsx = require("xlsx");

// Initialize S3 Client
const s3Client = new S3Client({
    region: process.env.AWS_REGION || "ap-south-1",
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
});

/**
 * Converts data to Excel and uploads to public S3 bucket
 * @param {Array} data - Array of objects (tracking data)
 * @param {String} fileName - Name of the file (e.g., 'daily_tracking_report.xlsx')
 */
async function uploadToS3(data, fileName = "tracking_report.xlsx") {
    if (!process.env.S3_BUCKET_NAME || !process.env.AWS_ACCESS_KEY_ID) {
        console.log("⚠️ AWS Credentials or Bucket Name missing. Skipping S3 upload.");
        return;
    }

    console.log(`\n☁️  Generating Excel and uploading to S3: ${process.env.S3_BUCKET_NAME}...`);

    try {
        // 1. Create Excel Workbook
        const worksheet = xlsx.utils.json_to_sheet(data);
        const workbook = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(workbook, worksheet, "Tracking Data");

        // 2. Generate Buffer
        const buffer = xlsx.write(workbook, { type: "buffer", bookType: "xlsx" });

        // 3. Upload to S3
        const command = new PutObjectCommand({
            Bucket: process.env.S3_BUCKET_NAME,
            Key: fileName,
            Body: buffer,
            ContentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            // ACL: 'public-read' // Not needed if bucket policy is set, but sometimes helpful
        });

        await s3Client.send(command);

        const fileUrl = `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION || "ap-south-1"}.amazonaws.com/${fileName}`;
        console.log(`   ✅ Upload Successful!`);
        console.log(`   🔗 Public Link: ${fileUrl}`);

        return fileUrl;

    } catch (error) {
        console.error(`   ❌ S3 Upload Failed: ${error.message}`);
        // Don't throw, just log. We don't want to crash the whole probe if S3 fails.
    }
}

module.exports = { uploadToS3 };
