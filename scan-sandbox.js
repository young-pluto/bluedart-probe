require("dotenv").config();
const axios = require("axios");
const fs = require("fs");
const config = require("./config");

// Credentials from .env
const CREDS = {
    clientApiKey: process.env.BLUEDART_CLIENT_API_KEY,
    clientSecretKey: process.env.BLUEDART_CLIENT_API_SECRET_KEY,
    loginId: process.env.BLUEDART_LOGIN_ID || "GGN67657",
    shippingLicence: process.env.BLUEDART_SHIPPING_LICENCE_KEY,
    trackingLicence: process.env.BLUEDART_TRACKING_LICENCE_KEY,
};

async function runSandboxScan() {
    console.log("╔═══════════════════════════════════════════════════════════╗");
    console.log("║  BLUEDART PROBE - SANDBOX MODE                            ║");
    console.log("╚═══════════════════════════════════════════════════════════╝\n");

    const awb = config.testAwbs[0];
    const results = { gateway: null };

    // Step 1: Get JWT Token
    console.log("📡 Step 1: Getting JWT Token...");
    let jwtToken = null;
    try {
        const authRes = await axios.get(`${config.sandbox.gateway}${config.sandbox.authEndpoint}`, {
            headers: { ClientID: CREDS.clientApiKey, clientSecret: CREDS.clientSecretKey },
            timeout: 10000,
        });
        jwtToken = authRes.data?.JWTToken;
        console.log(jwtToken ? "   ✅ Got token" : "   ❌ No token");
    } catch (e) {
        console.log(`   ❌ Auth failed: ${e.message}`);
        return;
    }

    // Step 2: Gateway REST TrackWaybill (POST)
    console.log(`\n📡 Step 2: Gateway REST /TrackWaybill (POST) for AWB ${awb}...`);
    try {
        const trackUrl = `${config.sandbox.gateway}/in/transportation/waybill/v1/TrackWaybill`;
        const res = await axios.post(trackUrl, {
            waybillNumber: [awb],
            profile: { LoginID: CREDS.loginId, LicenceKey: CREDS.shippingLicence, Api_type: "S" }
        }, {
            headers: { "Content-Type": "application/json", "JWTToken": jwtToken },
            timeout: 10000,
        });
        console.log("   ✅ Got response (POST)");
    } catch (e) {
        console.log(`   ❌ POST Failed: ${e.message}`);
    }

    // Step 3: Gateway GET /tracking/v1
    console.log(`\n📡 Step 3: Gateway GET /tracking/v1 for AWB ${awb}...`);
    try {
        const params = new URLSearchParams({
            handler: "tnt",
            action: "custawbquery",
            loginid: CREDS.loginId,
            awb: "awb",
            numbers: awb,
            format: "json",
            lickey: CREDS.trackingLicence,
            verno: "1",
            scan: "1",
        });
        const url = `${config.sandbox.gateway}${config.sandbox.trackingV1}?${params}`;

        const res = await axios.get(url, {
            headers: { "JWTToken": jwtToken },
            timeout: 10000,
        });
        results.gateway = res.data;
        console.log("   ✅ Got response (GET)");
        fs.writeFileSync("response_sandbox.json", JSON.stringify(res.data, null, 2));
    } catch (e) {
        console.log(`   ❌ GET Failed: ${e.message}`);
    }

    // Summary
    console.log("\n════════════════════════════════════════════════════════════");
    console.log("SUMMARY");
    console.log("════════════════════════════════════════════════════════════");
    console.log(`AWB Tested:     ${awb}`);
    console.log(`Sandbox GET:    ${results.gateway ? "✅ Done" : "❌ Failed"}`);
    console.log("════════════════════════════════════════════════════════════");
}

runSandboxScan();
