
const ENVIRONMENTS = {
    sandbox: "https://sandbox.safaricom.co.ke",
    production: "https://api.safaricom.co.ke",
};

const SANDBOX_SHORTCODE = "174379";

let cachedAccessToken = null;
let tokenExpiresAt = 0;
let cachedEnvironment = null;

/**
 * Create an error with a stage identifier.
 */
function createMpesaError(message, stage, code) {
    const error = new Error(message);
    error.mpesaStage = stage;

    if (code) {
        error.code = code;
    }

    return error;
}

/**
 * Get the selected Daraja environment.
 * Sandbox is always the default.
 */
function getMpesaEnvironment() {
    const environment = (
        process.env.MPESA_ENVIRONMENT || "sandbox"
    ).trim().toLowerCase();

    if (!Object.prototype.hasOwnProperty.call(ENVIRONMENTS, environment)) {
        throw createMpesaError(
            "Invalid MPESA_ENVIRONMENT. Use sandbox or production.",
            "preflight",
            "MPESA_INVALID_ENVIRONMENT"
        );
    }

    return environment;
}

function getMpesaBaseUrl() {
    return ENVIRONMENTS[getMpesaEnvironment()];
}

/**
 * Validate a public HTTPS callback URL.
 */
function validateProductionCallbackUrl(callbackUrl, variableName) {
    if (!callbackUrl) {
        throw createMpesaError(
            `${variableName} is required for production M-Pesa.`,
            "preflight",
            "MPESA_CALLBACK_MISSING"
        );
    }

    let parsedUrl;

    try {
        parsedUrl = new URL(callbackUrl);
    } catch {
        throw createMpesaError(
            `${variableName} must be a valid URL.`,
            "preflight",
            "MPESA_INVALID_CALLBACK"
        );
    }

    if (parsedUrl.protocol !== "https:") {
        throw createMpesaError(
            `${variableName} must use HTTPS.`,
            "preflight",
            "MPESA_INVALID_CALLBACK"
        );
    }

    const hostname = parsedUrl.hostname.toLowerCase();

    if (
        hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname.endsWith(".ngrok-free.dev") ||
        hostname.endsWith(".ngrok.io")
    ) {
        throw createMpesaError(
            `${variableName} must use a stable public production domain, not localhost or ngrok.`,
            "preflight",
            "MPESA_INVALID_CALLBACK"
        );
    }

    return parsedUrl;
}

/**
 * Prevent accidental live payments.
 * This check runs before any STK Push network request.
 */
function assertProductionPaymentsAllowed(callbackUrl) {
    if (getMpesaEnvironment() !== "production") {
        return;
    }

    if (
        (process.env.MPESA_LIVE_PAYMENTS_ENABLED || "")
            .trim()
            .toLowerCase() !== "true"
    ) {
        throw createMpesaError(
            "Live M-Pesa payments are disabled. Production STK Push requires MPESA_LIVE_PAYMENTS_ENABLED=true.",
            "preflight",
            "MPESA_LIVE_PAYMENTS_DISABLED"
        );
    }

    const shortcode = (process.env.MPESA_SHORTCODE || "").trim();

    if (!shortcode || !/^\d+$/.test(shortcode)) {
        throw createMpesaError(
            "A valid production M-Pesa shortcode is required.",
            "preflight",
            "MPESA_INVALID_SHORTCODE"
        );
    }

    if (shortcode === SANDBOX_SHORTCODE) {
        throw createMpesaError(
            "The sandbox shortcode 174379 cannot be used for production payments.",
            "preflight",
            "MPESA_SANDBOX_SHORTCODE_IN_PRODUCTION"
        );
    }

    if (!(process.env.MPESA_CONSUMER_KEY || "").trim()) {
        throw createMpesaError(
            "Production M-Pesa Consumer Key is missing.",
            "preflight",
            "MPESA_CONSUMER_KEY_MISSING"
        );
    }

    if (!(process.env.MPESA_CONSUMER_SECRET || "").trim()) {
        throw createMpesaError(
            "Production M-Pesa Consumer Secret is missing.",
            "preflight",
            "MPESA_CONSUMER_SECRET_MISSING"
        );
    }

    if (!(process.env.MPESA_PASSKEY || "").trim()) {
        throw createMpesaError(
            "Production M-Pesa Passkey is missing.",
            "preflight",
            "MPESA_PASSKEY_MISSING"
        );
    }

    validateProductionCallbackUrl(
        process.env.MPESA_CALLBACK_URL,
        "MPESA_CALLBACK_URL"
    );

    validateProductionCallbackUrl(
        process.env.MPESA_SUBSCRIPTION_CALLBACK_URL,
        "MPESA_SUBSCRIPTION_CALLBACK_URL"
    );

    const selectedCallback = validateProductionCallbackUrl(
        callbackUrl,
        "Selected M-Pesa callback URL"
    );

    const allowedCallbacks = [
        process.env.MPESA_CALLBACK_URL,
        process.env.MPESA_SUBSCRIPTION_CALLBACK_URL,
    ].map(value => new URL(value).href);

    if (!allowedCallbacks.includes(selectedCallback.href)) {
        throw createMpesaError(
            "The selected production callback URL is not one of the configured M-Pesa callback URLs.",
            "preflight",
            "MPESA_UNAPPROVED_CALLBACK"
        );
    }
}

/**
 * Generate Safaricom timestamp using Kenya local time.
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
        throw createMpesaError(
            "Phone number must be a string.",
            "preflight",
            "MPESA_INVALID_PHONE"
        );
    }

    let phone = phoneNumber.trim().replace(/[\s-]/g, "");

    if (phone.startsWith("+")) {
        phone = phone.substring(1);
    }

    if (/^0[17]\d{8}$/.test(phone)) {
        phone = `254${phone.substring(1)}`;
    }

    if (!/^254[17]\d{8}$/.test(phone)) {
        throw createMpesaError(
            "Invalid Kenyan phone number. Use 07XXXXXXXX, 01XXXXXXXX, or 254XXXXXXXXX.",
            "preflight",
            "MPESA_INVALID_PHONE"
        );
    }

    return phone;
}

/**
 * Obtain and cache a Daraja access token.
 */
async function getAccessToken() {
    let environment;
    let baseUrl;

    try {
        environment = getMpesaEnvironment();
        baseUrl = getMpesaBaseUrl();
    } catch (error) {
        throw error;
    }

    const consumerKey = process.env.MPESA_CONSUMER_KEY;
    const consumerSecret = process.env.MPESA_CONSUMER_SECRET;

    if (!consumerKey || !consumerSecret) {
        throw createMpesaError(
            "M-Pesa Consumer Key or Consumer Secret is missing.",
            "authentication",
            "MPESA_CREDENTIALS_MISSING"
        );
    }

    if (
        cachedAccessToken &&
        Date.now() < tokenExpiresAt &&
        cachedEnvironment === environment
    ) {
        return cachedAccessToken;
    }

    const credentials = Buffer
        .from(`${consumerKey}:${consumerSecret}`)
        .toString("base64");

    const url =
        `${baseUrl}/oauth/v1/generate` +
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
        throw createMpesaError(
            `Unable to connect to Daraja authentication: ${error.message}`,
            "authentication",
            "MPESA_AUTH_NETWORK_ERROR"
        );
    }

    let data;

    try {
        data = await response.json();
    } catch {
        throw createMpesaError(
            "Daraja returned an invalid authentication response.",
            "authentication",
            "MPESA_AUTH_INVALID_RESPONSE"
        );
    }

    if (!response.ok) {
        throw createMpesaError(
            `Daraja OAuth authentication failed (${response.status}). ` +
            `Error code: ${data.errorCode || "UNKNOWN"}. ` +
            `Message: ${data.errorMessage || "No error message supplied."}`,
            "authentication",
            "MPESA_AUTH_FAILED"
        );
    }

    if (!data.access_token) {
        throw createMpesaError(
            "Daraja authentication response did not contain an access token.",
            "authentication",
            "MPESA_AUTH_TOKEN_MISSING"
        );
    }

    cachedAccessToken = data.access_token;
    cachedEnvironment = environment;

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
    callbackUrl = process.env.MPESA_CALLBACK_URL,
}) {
    // All local validation happens before the STK request.
    if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw createMpesaError(
            "Amount must be a positive whole number in Kenyan shillings.",
            "preflight",
            "MPESA_INVALID_AMOUNT"
        );
    }

    assertProductionPaymentsAllowed(callbackUrl);

    let baseUrl;

    try {
        baseUrl = getMpesaBaseUrl();
    } catch (error) {
        throw error;
    }

    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;

    if (!shortcode || !passkey) {
        throw createMpesaError(
            "M-Pesa shortcode or passkey is missing.",
            "preflight",
            "MPESA_CREDENTIALS_MISSING"
        );
    }

    if (!/^\d+$/.test(shortcode)) {
        throw createMpesaError(
            "M-Pesa shortcode must contain digits only.",
            "preflight",
            "MPESA_INVALID_SHORTCODE"
        );
    }

    if (!callbackUrl) {
        throw createMpesaError(
            "M-Pesa callback URL is missing.",
            "preflight",
            "MPESA_CALLBACK_MISSING"
        );
    }

    let parsedCallbackUrl;

    try {
        parsedCallbackUrl = new URL(callbackUrl);
    } catch {
        throw createMpesaError(
            "M-Pesa callback URL is not a valid URL.",
            "preflight",
            "MPESA_INVALID_CALLBACK"
        );
    }

    if (parsedCallbackUrl.protocol !== "https:") {
        throw createMpesaError(
            "The M-Pesa callback URL must use public HTTPS.",
            "preflight",
            "MPESA_INVALID_CALLBACK"
        );
    }

    if (
        typeof accountReference !== "string" ||
        !/^[A-Za-z0-9_-]{1,12}$/.test(accountReference)
    ) {
        throw createMpesaError(
            "Account reference must contain 1–12 valid characters.",
            "preflight",
            "MPESA_INVALID_ACCOUNT_REFERENCE"
        );
    }

    if (
        typeof transactionDesc !== "string" ||
        transactionDesc.length < 1 ||
        transactionDesc.length > 13
    ) {
        throw createMpesaError(
            "Transaction description must contain 1–13 characters.",
            "preflight",
            "MPESA_INVALID_TRANSACTION_DESCRIPTION"
        );
    }

    const normalizedPhone = normalizePhoneNumber(phoneNumber);
    const timestamp = generateMpesaTimestamp();

    const password = generateStkPassword(
        shortcode,
        passkey,
        timestamp
    );

    // Authentication happens before the STK request.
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

    // From this point onward, the request may reach Safaricom.
    try {
        response = await fetch(
            `${baseUrl}/mpesa/stkpush/v1/processrequest`,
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
        const requestError = createMpesaError(
            `Unable to confirm the STK Push request: ${error.message}`,
            "stk_request",
            "MPESA_STK_OUTCOME_UNCERTAIN"
        );

        requestError.outcomeUncertain = true;

        throw requestError;
    }

    let data;

    try {
        data = await response.json();
    } catch {
        const responseError = createMpesaError(
            `Daraja returned an invalid STK Push response. HTTP status: ${response.status}.`,
            "stk_response",
            "MPESA_STK_INVALID_RESPONSE"
        );

        responseError.httpStatus = response.status;
        responseError.outcomeUncertain = true;

        throw responseError;
    }

    if (!response.ok || data.ResponseCode !== "0") {
        const error = createMpesaError(
            data.errorMessage ||
            data.ResponseDescription ||
            `Daraja returned an unsuccessful STK response (${response.status}).`,
            "stk_response",
            "MPESA_STK_RESPONSE_ERROR"
        );

        error.darajaResponse = data;
        error.httpStatus = response.status;

        // A valid non-zero ResponseCode is a clear rejection.
        // Otherwise the result remains uncertain.
        const validResponseCode =
            typeof data.ResponseCode === "string" &&
            /^\d+$/.test(data.ResponseCode);

        error.outcomeUncertain =
            !validResponseCode || data.ResponseCode === "0";

        throw error;
    }

    if (
        !data.CheckoutRequestID ||
        !data.MerchantRequestID
    ) {
        const error = createMpesaError(
            "Daraja accepted the STK request but did not return all checkout identifiers.",
            "stk_response",
            "MPESA_STK_IDENTIFIERS_MISSING"
        );

        error.darajaResponse = data;
        error.httpStatus = response.status;
        error.outcomeUncertain = true;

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
 */
async function queryStkPush(checkoutRequestId) {
    if (
        typeof checkoutRequestId !== "string" ||
        !checkoutRequestId.trim()
    ) {
        throw createMpesaError(
            "A valid CheckoutRequestID is required.",
            "preflight",
            "MPESA_INVALID_CHECKOUT_ID"
        );
    }

    const baseUrl = getMpesaBaseUrl();
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;

    if (!shortcode || !passkey) {
        throw createMpesaError(
            "M-Pesa shortcode or passkey is missing.",
            "preflight",
            "MPESA_CREDENTIALS_MISSING"
        );
    }

    if (!/^\d+$/.test(shortcode)) {
        throw createMpesaError(
            "M-Pesa shortcode must contain digits only.",
            "preflight",
            "MPESA_INVALID_SHORTCODE"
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
            `${baseUrl}/mpesa/stkpushquery/v1/query`,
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
        throw createMpesaError(
            `Unable to query Daraja STK transaction: ${error.message}`,
            "query",
            "MPESA_QUERY_NETWORK_ERROR"
        );
    }

    let data;

    try {
        data = await response.json();
    } catch {
        throw createMpesaError(
            `Daraja STK Query returned an invalid response. HTTP status: ${response.status}.`,
            "query",
            "MPESA_QUERY_INVALID_RESPONSE"
        );
    }

    if (
        !response.ok ||
        typeof data.ResponseCode !== "string" ||
        !/^\d+$/.test(data.ResponseCode)
    ) {
        const error = createMpesaError(
            `Daraja STK Query failed or returned an invalid response (${response.status}). ` +
            `Error code: ${data.errorCode || data.ResponseCode || "UNKNOWN"}. ` +
            `Request ID: ${data.requestId || "UNKNOWN"}. ` +
            `Message: ${data.errorMessage || data.ResponseDescription || "No valid response code supplied."}`,
            "query",
            "MPESA_QUERY_FAILED"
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
    getMpesaBaseUrl,
    normalizePhoneNumber,
    initiateStkPush,
    queryStkPush,
};
