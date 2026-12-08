
const path = require("path");

// Load environment variables from the backend root .env file
require("dotenv").config({
    path: path.resolve(__dirname, "../../.env"),
});

async function testDarajaAuthentication() {
    try {
        const consumerKey = process.env.MPESA_CONSUMER_KEY;
        const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
        const environment = process.env.MPESA_ENVIRONMENT;

        // Validate configuration
        if (!consumerKey || !consumerSecret) {
            throw new Error("Daraja Consumer Key or Consumer Secret is missing.");
        }

        if (environment !== "sandbox") {
            throw new Error("This test only supports the Sandbox environment.");
        }

        // Encode credentials for HTTP Basic Authentication
        const credentials = Buffer
            .from(`${consumerKey}:${consumerSecret}`)
            .toString("base64");

        const url =
            "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials";

        console.log("Connecting to Safaricom Daraja Sandbox...");

        // Request an OAuth access token
        const response = await fetch(url, {
            method: "GET",
            headers: {
                Authorization: `Basic ${credentials}`,
                Accept: "application/json",
            },
            signal: AbortSignal.timeout(15000),
        });

        const data = await response.json();

        if (!response.ok) {
            const message =
                data.error_description ||
                data.errorMessage ||
                data.error ||
                "Safaricom rejected the authentication request.";

            throw new Error(
                `Daraja authentication failed (${response.status}): ${message}`
            );
        }

        if (!data.access_token) {
            throw new Error("Daraja response did not contain an access token.");
        }

        console.log("\nAuthentication successful!");
        console.log("Daraja Sandbox connection: SUCCESS");
        console.log("Access token received: YES");
        console.log(`Token expires in: ${data.expires_in} seconds`);

        // Never print the actual access token.
    } catch (error) {
        console.error("\nDaraja authentication test failed.");
        console.error("Reason:", error.message);
    }
}

testDarajaAuthentication();
