
require("dotenv").config();

const crypto = require("crypto");

const BASE_URL = "https://sandbox.safaricom.co.ke";

// The CheckoutRequestID from your latest STK Push request
const CHECKOUT_REQUEST_ID =
    "ws_CO_061220261633241708374149";

function getNairobiTimestamp() {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Nairobi",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    }).formatToParts(new Date());

    const values = {};

    for (const part of parts) {
        values[part.type] = part.value;
    }

    return (
        values.year +
        values.month +
        values.day +
        values.hour +
        values.minute +
        values.second
    );
}

async function getAccessToken() {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;

    if (!key || !secret) {
        throw new Error("Daraja consumer credentials are missing.");
    }

    const credentials = Buffer
        .from(`${key}:${secret}`)
        .toString("base64");

    const response = await fetch(
        `${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
        {
            method: "GET",
            headers: {
                Authorization: `Basic ${credentials}`,
            },
        }
    );

    const data = await response.json();

    if (!response.ok || !data.access_token) {
        throw new Error(
            data.errorMessage || "Could not obtain Daraja access token."
        );
    }

    return data.access_token;
}

async function queryStkPush() {
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;

    if (!shortcode || !passkey) {
        throw new Error("M-Pesa shortcode or passkey is missing.");
    }

    const timestamp = getNairobiTimestamp();

    const password = Buffer
        .from(`${shortcode}${passkey}${timestamp}`)
        .toString("base64");

    console.log("\nQuerying STK Push transaction...");
    console.log("Checkout Request ID:", CHECKOUT_REQUEST_ID);

    const accessToken = await getAccessToken();

    const response = await fetch(
        `${BASE_URL}/mpesa/stkpushquery/v1/query`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                BusinessShortCode: shortcode,
                Password: password,
                Timestamp: timestamp,
                CheckoutRequestID: CHECKOUT_REQUEST_ID,
            }),
        }
    );

    const data = await response.json();

    console.log("\n========== STK QUERY RESULT ==========");
    console.log(JSON.stringify(data, null, 2));
    console.log("======================================\n");

    if (!response.ok) {
        throw new Error(
            data.errorMessage || "STK Push query request failed."
        );
    }
}

queryStkPush().catch((error) => {
    console.error("\nSTK Query Error:", error.message);
});
