// ============================================================================
// BLUEDART PROBE CONFIGURATION
// ============================================================================

module.exports = {
    // BlueDart Production Gateway
    production: {
        gateway: "https://apigateway.bluedart.com",
        authEndpoint: "/in/transportation/token/v1/login",
        trackingV1: "/in/transportation/tracking/v1",
    },

    // BlueDart Sandbox Gateway
    sandbox: {
        gateway: "https://apigateway-sandbox.bluedart.com",
        authEndpoint: "/in/transportation/token/v1/login",
        trackingV1: "/in/transportation/tracking/v1",
    },

    // Google Sheets
    sheets: {
        spreadsheetId: process.env.SPREADSHEET_ID,
        sourceSheet: "Sheet1",              // Where UniCommerce AWBs live
        outputSheet: "Bluedart Tracking Results",  // Where we write tracking data
    },

    // Batch & Rate Limiting
    batch: {
        size: 50,           // AWBs per BlueDart API call (keep conservative)
        delayMs: 2000,      // 2 seconds between batch calls
        backoffMs: 5000,   // 5s backoff
    },
    maxRetries: 3,         // Max retries per batch
    circuitBreakerErrors: 5 // Abort after 5 failed batches
};
