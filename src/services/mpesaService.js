
const SANDBOX_BASE_URL = "https://sandbox.safaricom.co.ke";

let cachedAccessToken = null;
let tokenExpiresAt = 0;

/**
 * Generate Safaricom timestamp using Kenya local time.
 * Format: YYYYMMDDHHmmss
 */
function generateMpesaTimestamp() {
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

/**
 * Normalize Kenyan phone numbers.
 */
function normalizePhoneNumber(phoneNumber) {
    if (typeof phoneNumber !== "string") {
        throw new Error("Phone number must be a string.");
    }

    let phone = phoneNumber.trim().replace(/[\s-]/g, "");

    if (phone.startsWith("+")) {
        phone = phone.substring(1);
    }

    if (/^0[17]\d{8}$/.test(phone)) {
        phone = `254${phone.substring(1)}`;
    }

    if (!/^254[17]\d{8}$/.test(phone)) {
        throw new Error(
            "Invalid Kenyan phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 254XXXXXXXXX."
        );
    }

    return phone;
}

/**
 * Obtain and cache a Daraja access token.
 */
async function getAccessToken() {
    if (process.env.MPESA_ENVIRONMENT !== "sandbox") {
        throw new Error(
            "M-Pesa integration is restricted to sandbox."
        );
    }

    const consumerKey = process.env.MPESA_CONSUMER_KEY;
    const consumerSecret = process.env.MPESA_CONSUMER_SECRET;

    if (!consumerKey || !consumerSecret) {
        throw new Error(
            "M-Pesa Consumer Key or Consumer Secret is missing."
        );
    }

    if (
        cachedAccessToken &&
        Date.now() < tokenExpiresAt
    ) {
        return cachedAccessToken;
    }

    const credentials = Buffer
        .from(`${consumerKey}:${consumerSecret}`)
        .toString("base64");

    const url =
        `${SANDBOX_BASE_URL}/oauth/v1/generate` +
        "?grant_type=client_credentials";

    let response;

    try {
        response = await fetch(url, {
            method: "GET",
            headers: {
                Authorization: `Basic ${credentials}`,
                Accept: "application/json",
            },
            signal: AbortSignal.timeout(15000),
        });
    } catch (error) {
        throw new Error(
            `Unable to connect to Daraja authentication: ${error.message}`
        );
    }

    let data;

    try {
        data = await response.json();
    } catch {
        throw new Error(
            "Daraja returned an invalid authentication response."
        );
    }

    if (!response.ok || !data.access_token) {
        const description =
            data.error_description ||
            data.errorMessage ||
            "Authentication was rejected.";

        throw new Error(
            `Daraja authentication failed (${response.status}): ${description}`
        );
    }

    cachedAccessToken = data.access_token;

    const expiresIn = Number(data.expires_in) || 3599;

    tokenExpiresAt =
        Date.now() + Math.max(expiresIn - 60, 0) * 1000;

    return cachedAccessToken;
}

/**
 * Generate the STK password.
 */
function generateStkPassword(shortcode, passkey, timestamp) {
    return Buffer
        .from(`${shortcode}${passkey}${timestamp}`)
        .toString("base64");
}

/**
 * Initiate an M-Pesa STK Push.
 */
async function initiateStkPush({
    phoneNumber,
    amount,
    accountReference,
    transactionDesc = "Manageasy Rent",
}) {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new Error(
            "Amount must be a positive whole number in Kenyan shillings."
        );
    }

    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;
    const callbackUrl = process.env.MPESA_CALLBACK_URL;

    if (!shortcode || !passkey) {
        throw new Error(
            "M-Pesa shortcode or passkey is missing."
        );
    }

    if (!/^\d+$/.test(shortcode)) {
        throw new Error(
            "M-Pesa shortcode must contain digits only."
        );
    }

    if (!callbackUrl) {
        throw new Error(
            "MPESA_CALLBACK_URL is missing from the environment configuration."
        );
    }

    let parsedCallbackUrl;

    try {
        parsedCallbackUrl = new URL(callbackUrl);
    } catch {
        throw new Error(
            "MPESA_CALLBACK_URL is not a valid URL."
        );
    }

    if (parsedCallbackUrl.protocol !== "https:") {
        throw new Error(
            "The M-Pesa callback URL must use public HTTPS."
        );
    }

    if (
        typeof accountReference !== "string" ||
        !/^[A-Za-z0-9_-]{1,12}$/.test(accountReference)
    ) {
        throw new Error(
            "Account reference must contain 1–12 letters, numbers, underscores, or hyphens."
        );
    }

    if (
        typeof transactionDesc !== "string" ||
        transactionDesc.length < 1 ||
        transactionDesc.length > 13
    ) {
        throw new Error(
            "Transaction description must contain 1–13 characters."
        );
    }

    const normalizedPhone =
        normalizePhoneNumber(phoneNumber);

    const timestamp = generateMpesaTimestamp();

    const password = generateStkPassword(
        shortcode,
        passkey,
        timestamp
    );

    const accessToken = await getAccessToken();

    const requestBody = {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: normalizedPhone,
        PartyB: shortcode,
        PhoneNumber: normalizedPhone,
        CallBackURL: callbackUrl,
        AccountReference: accountReference,
        TransactionDesc: transactionDesc,
    };

    let response;

    try {
        response = await fetch(
            `${SANDBOX_BASE_URL}/mpesa/stkpush/v1/processrequest`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                    Accept: "application/json",
                },
                body: JSON.stringify(requestBody),
                signal: AbortSignal.timeout(30000),
            }
        );
    } catch (error) {
        throw new Error(
            `Unable to send STK Push request to Daraja: ${error.message}`
        );
    }

    let data;

    try {
        data = await response.json();
    } catch {
        throw new Error(
            "Daraja returned an invalid STK Push response."
        );
    }

    if (!response.ok || data.ResponseCode !== "0") {
        const error = new Error(
            data.errorMessage ||
            data.ResponseDescription ||
            `Daraja rejected the STK Push request (${response.status}).`
        );

        error.darajaResponse = data;
        error.httpStatus = response.status;

        throw error;
    }

    return {
        merchantRequestId: data.MerchantRequestID,
        checkoutRequestId: data.CheckoutRequestID,
        responseCode: data.ResponseCode,
        responseDescription: data.ResponseDescription,
        customerMessage: data.CustomerMessage,
    };
}

/**
 * Query the status of an existing STK Push.
 *
 * This does not create a payment or update the database.
 * It only asks Safaricom for the transaction outcome.
 */
async function queryStkPush(checkoutRequestId) {
    if (
        typeof checkoutRequestId !== "string" ||
        !checkoutRequestId.trim()
    ) {
        throw new Error(
            "A valid CheckoutRequestID is required."
        );
    }

    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;

    if (!shortcode || !passkey) {
        throw new Error(
            "M-Pesa shortcode or passkey is missing."
        );
    }

    if (!/^\d+$/.test(shortcode)) {
        throw new Error(
            "M-Pesa shortcode must contain digits only."
        );
    }

    const timestamp = generateMpesaTimestamp();

    const password = generateStkPassword(
        shortcode,
        passkey,
        timestamp
    );

    const accessToken = await getAccessToken();

    const requestBody = {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId.trim(),
    };

    let response;

    try {
        response = await fetch(
            `${SANDBOX_BASE_URL}/mpesa/stkpushquery/v1/query`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json",
                    Accept: "application/json",
                },
                body: JSON.stringify(requestBody),
                signal: AbortSignal.timeout(30000),
            }
        );
    } catch (error) {
        throw new Error(
            `Unable to query Daraja STK transaction: ${error.message}`
        );
    }

    let data;

    try {
        data = await response.json();
    } catch {
        throw new Error(
            "Daraja returned an invalid STK Query response."
        );
    }

    if (!response.ok) {
        const error = new Error(
            data.errorMessage ||
            data.ResponseDescription ||
            `Daraja STK Query failed (${response.status}).`
        );

        error.darajaResponse = data;
        error.httpStatus = response.status;

        throw error;
    }

    return {
        responseCode: data.ResponseCode ?? null,
        responseDescription: data.ResponseDescription ?? null,
        merchantRequestId: data.MerchantRequestID ?? null,
        checkoutRequestId: data.CheckoutRequestID ?? null,
        resultCode: data.ResultCode ?? null,
        resultDescription: data.ResultDesc ?? null,
    };
}

module.exports = {
    getAccessToken,
    normalizePhoneNumber,
    initiateStkPush,
    queryStkPush,
};
