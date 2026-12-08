
const path = require("path");
const crypto = require("crypto");

require("dotenv").config({
    path: path.resolve(__dirname, "../../.env"),
});

const BASE_URL = "https://sandbox.safaricom.co.ke";

function generateTimestamp() {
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

    const values = Object.fromEntries(
        parts.map(({ type, value }) => [type, value])
    );

    return (
        values.year +
        values.month +
        values.day +
        values.hour +
        values.minute +
        values.second
    );
}

function generatePassword(shortcode, passkey, timestamp) {
    return Buffer.from(
        `${shortcode}${passkey}${timestamp}`
    ).toString("base64");
}

function normalizePhoneNumber(phone) {
    let normalized = String(phone).replace(/\D/g, "");

    if (normalized.startsWith("0")) {
        normalized = `254${normalized.slice(1)}`;
    } else if (normalized.startsWith("7") || normalized.startsWith("1")) {
        normalized = `254${normalized}`;
    }

    if (!/^254[17]\d{8}$/.test(normalized)) {
        throw new Error("Invalid Kenyan M-Pesa phone number.");
    }

    return normalized;
}

async function getAccessToken() {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;

    if (!key || !secret) {
        throw new Error("Missing Daraja application credentials.");
    }

    const credentials = Buffer
        .from(`${key}:${secret}`)
        .toString("base64");

    const response = await fetch(
        `${BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
        {
            headers: {
                Authorization: `Basic ${credentials}`,
                Accept: "application/json",
            },
            signal: AbortSignal.timeout(15000),
        }
    );

    const data = await response.json();

    if (!response.ok || !data.access_token) {
        throw new Error("Unable to obtain Daraja access token.");
    }

    return data.access_token;
}

async function initiateStkPush() {
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;
    const callbackUrl = process.env.MPESA_CALLBACK_URL;

    if (process.env.MPESA_ENVIRONMENT !== "sandbox") {
        throw new Error("This script only supports Sandbox.");
    }

    if (!shortcode || !passkey || !callbackUrl) {
        throw new Error("Missing shortcode, passkey or callback URL.");
    }

    const parsedCallbackUrl = new URL(callbackUrl);

    if (parsedCallbackUrl.protocol !== "https:") {
        throw new Error("Callback URL must use HTTPS.");
    }

    // Sandbox test details
    const phoneNumber = normalizePhoneNumber(
        process.env.MPESA_TEST_PHONE || ""
    );

    const amount = 1;
    const timestamp = generateTimestamp();
    const password = generatePassword(shortcode, passkey, timestamp);

    const accessToken = await getAccessToken();

    const requestBody = {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: phoneNumber,
        PartyB: shortcode,
        PhoneNumber: phoneNumber,
        CallBackURL: callbackUrl,
        AccountReference: `MANAGEASY-${crypto.randomUUID().slice(0, 8)}`,
        TransactionDesc: "Manageasy Sandbox rent payment",
    };

    console.log("Sending STK Push request to Daraja Sandbox...");

    const response = await fetch(
        `${BASE_URL}/mpesa/stkpush/v1/processrequest`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
                Accept: "application/json",
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(20000),
        }
    );

    const data = await response.json();

    if (!response.ok) {
        console.error("Daraja rejected the STK Push request.");
        console.error("HTTP status:", response.status);
        console.error("Response:", data);
        return;
    }

    console.log("\nDaraja response:");
    console.log("Response Code:", data.ResponseCode);
    console.log("Description:", data.ResponseDescription);
    console.log("Merchant Request ID:", data.MerchantRequestID);
    console.log("Checkout Request ID:", data.CheckoutRequestID);

    if (data.ResponseCode === "0") {
        console.log("\nSTK Push request accepted for processing.");
        console.log("This does NOT yet mean payment succeeded.");
    }
}

async function main() {
    try {
        await initiateStkPush();
    } catch (error) {
        console.error("STK Push test failed:", error.message);
    }
}

main();
