
const pool = require("../config/db");

const {
    normalizePhoneNumber,
} = require("./mpesaService");

const {
    applyAvailableTenantCreditInTransaction,
} = require("./tenantCreditService");

const {
    allocateConfirmedPaymentInTransaction,
} = require("./paymentAllocationService");

const CALLBACK_LOOKUP_ATTEMPTS = 8;
const CALLBACK_LOOKUP_DELAY_MS = 250;

function createError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function sleep(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function moneyToCents(value) {
    const amount = Number(value);

    if (
        !Number.isFinite(amount) ||
        amount <= 0 ||
        !Number.isSafeInteger(Math.round(amount * 100))
    ) {
        throw createError("Invalid monetary amount.");
    }

    return Math.round(amount * 100);
}

function getCallbackMetadata(callbackMetadata) {
    const items = callbackMetadata?.Item;

    if (!Array.isArray(items)) {
        return {};
    }

    const metadata = {};

    for (const item of items) {
        if (item && typeof item.Name === "string") {
            metadata[item.Name] = item.Value;
        }
    }

    return metadata;
}

function validateDatabaseName(actualDatabase) {
    const approvedDatabase =
        process.env.MPESA_ALLOWED_DATABASE;

    if (!approvedDatabase) {
        throw new Error(
            "MPESA_ALLOWED_DATABASE is not configured."
        );
    }

    if (actualDatabase !== approvedDatabase) {
        throw new Error(
            "M-Pesa operation blocked. Connected database '" +
            actualDatabase +
            "' does not match the approved database '" +
            approvedDatabase +
            "'."
        );
    }
}

async function findTransactionWithRetry(
    client,
    checkoutRequestId
) {
    for (
        let attempt = 1;
        attempt <= CALLBACK_LOOKUP_ATTEMPTS;
        attempt++
    ) {
        const result = await client.query(
            `
            SELECT
                id,
                property_tenant_id,
                amount,
                phone_number,
                merchant_request_id,
                checkout_request_id,
                status,
                payment_id
            FROM mpesa_transactions
            WHERE checkout_request_id = $1
            FOR UPDATE
            `,
            [checkoutRequestId]
        );

        if (result.rows.length > 0) {
            return result.rows[0];
        }

        if (attempt < CALLBACK_LOOKUP_ATTEMPTS) {
            await sleep(CALLBACK_LOOKUP_DELAY_MS);
        }
    }

    return null;
}

async function processMpesaCallback(callbackBody) {
    const stkCallback = callbackBody?.Body?.stkCallback;

    if (!stkCallback) {
        throw createError(
            "Invalid Safaricom callback structure."
        );
    }

    const checkoutRequestId =
        stkCallback.CheckoutRequestID;

    const merchantRequestId =
        stkCallback.MerchantRequestID;

    if (
        typeof checkoutRequestId !== "string" ||
        !checkoutRequestId.trim()
    ) {
        throw createError(
            "Safaricom callback is missing CheckoutRequestID."
        );
    }

    if (
        typeof merchantRequestId !== "string" ||
        !merchantRequestId.trim()
    ) {
        throw createError(
            "Safaricom callback is missing MerchantRequestID."
        );
    }

    if (
        !(
            typeof stkCallback.ResultCode === "number" &&
            Number.isSafeInteger(stkCallback.ResultCode) &&
            stkCallback.ResultCode >= 0
        ) &&
        !(
            typeof stkCallback.ResultCode === "string" &&
            /^\d+$/.test(stkCallback.ResultCode)
        )
    ) {
        throw createError(
            "Safaricom callback has an invalid ResultCode."
        );
    }

    const resultCode = String(stkCallback.ResultCode);

    const resultDescription =
        typeof stkCallback.ResultDesc === "string"
            ? stkCallback.ResultDesc
            : "";

    const callbackMetadata = getCallbackMetadata(
        stkCallback.CallbackMetadata
    );

    const client = await pool.connect();

    let transactionStarted = false;

    try {
        // Verify the database on the same connection
        // used for the financial transaction.
        const databaseResult = await client.query(
            "SELECT current_database() AS database_name"
        );

        validateDatabaseName(
            databaseResult.rows[0].database_name
        );

        await client.query("BEGIN");
        transactionStarted = true;

        // Retry briefly in case the callback arrives before
        // the initiation service saves the request identifiers.
        const mpesaTransaction =
            await findTransactionWithRetry(
                client,
                checkoutRequestId
            );

        if (!mpesaTransaction) {
            throw createError(
                "No M-Pesa transaction matches this CheckoutRequestID after the lookup retries.",
                404
            );
        }

        // Verify both Safaricom request identifiers.
        if (
            mpesaTransaction.merchant_request_id !==
            merchantRequestId
        ) {
            throw createError(
                "MerchantRequestID does not match the stored transaction.",
                409
            );
        }

        // Successful and failed transactions have already
        // been processed. Timed-out transactions can still
        // receive a late callback.
        if (
            ["successful", "failed"].includes(
                mpesaTransaction.status
            )
        ) {
            await client.query("COMMIT");
            transactionStarted = false;

            return {
                success: true,
                duplicate: true,
                status: mpesaTransaction.status,
                message: "This callback has already been processed.",
            };
        }

        // Handle unsuccessful STK Push requests.
        if (resultCode !== "0") {
            await client.query(
                `
                UPDATE mpesa_transactions
                SET
                    status = 'failed',
                    result_code = $1,
                    result_description = $2,
                    updated_at = NOW()
                WHERE id = $3
                `,
                [
                    resultCode,
                    resultDescription,
                    mpesaTransaction.id,
                ]
            );

            await client.query("COMMIT");
            transactionStarted = false;

            return {
                success: true,
                duplicate: false,
                status: "failed",
                message: "M-Pesa payment was not completed.",
            };
        }

        // Extract successful payment metadata.
        const callbackAmount = callbackMetadata.Amount;

        const receiptNumber =
            callbackMetadata.MpesaReceiptNumber;

        const callbackPhone =
            callbackMetadata.PhoneNumber;

        if (
            callbackAmount === undefined ||
            typeof receiptNumber !== "string" ||
            !receiptNumber.trim() ||
            callbackPhone === undefined
        ) {
            throw createError(
                "Successful callback is missing required payment metadata."
            );
        }

        const cleanReceiptNumber = receiptNumber.trim();

        // Verify the amount.
        if (
            moneyToCents(callbackAmount) !==
            moneyToCents(mpesaTransaction.amount)
        ) {
            throw createError(
                "Callback amount does not match the requested amount.",
                409
            );
        }

        // Verify the phone number.
        const expectedPhone = normalizePhoneNumber(
            mpesaTransaction.phone_number
        );

        const actualPhone = normalizePhoneNumber(
            String(callbackPhone)
        );

        if (expectedPhone !== actualPhone) {
            throw createError(
                "Callback phone number does not match the requested phone number.",
                409
            );
        }

        // Verify the receipt format.
        if (!/^[A-Za-z0-9]+$/.test(cleanReceiptNumber)) {
            throw createError(
                "Invalid M-Pesa receipt number."
            );
        }

        // Retrieve and lock the tenant-property association.
        const associationResult = await client.query(
            `
            SELECT
                pt.id AS property_tenant_id,
                pt.tenant_id,
                pt.property_id,
                tp.user_id AS tenant_user_id
            FROM property_tenants pt
            JOIN tenant_profiles tp
                ON tp.id = pt.tenant_id
            WHERE pt.id = $1
            FOR UPDATE OF pt
            `,
            [mpesaTransaction.property_tenant_id]
        );

        const association = associationResult.rows[0];

        if (!association) {
            throw createError(
                "Tenant-property association could not be found.",
                404
            );
        }

        // Prevent reuse of an M-Pesa receipt already attached
        // to another payment.
        const existingReceiptResult = await client.query(
            `
            SELECT id
            FROM payments
            WHERE payment_reference = $1
            FOR UPDATE
            `,
            [cleanReceiptNumber]
        );

        if (existingReceiptResult.rows.length > 0) {
            throw createError(
                "This M-Pesa receipt has already been recorded.",
                409
            );
        }

        // Create the payment as pending first.
        const paymentResult = await client.query(
            `
            INSERT INTO payments (
                amount,
                payment_method,
                payment_reference,
                status,
                recorded_by,
                payment_date,
                property_tenant_id,
                tenant_id,
                property_id
            )
            VALUES (
                $1,
                'mpesa',
                $2,
                'pending',
                $3,
                NOW(),
                $4,
                $5,
                $6
            )
            RETURNING *
            `,
            [
                mpesaTransaction.amount,
                cleanReceiptNumber,
                association.tenant_user_id,
                association.property_tenant_id,
                association.tenant_id,
                association.property_id,
            ]
        );

        const payment = paymentResult.rows[0];

        // Confirm payment through the Safaricom callback.
        const confirmedResult = await client.query(
            `
            UPDATE payments
            SET
                status = 'confirmed',
                confirmed_by = NULL,
                confirmed_at = NOW(),
                confirmation_source = 'mpesa_callback'
            WHERE id = $1
            RETURNING *
            `,
            [payment.id]
        );

        const confirmedPayment = confirmedResult.rows[0];

        // Apply any existing tenant credit.
        const creditApplication =
            await applyAvailableTenantCreditInTransaction(
                client,
                association.property_tenant_id,
                null
            );

        // Allocate the newly confirmed payment.
        const allocation =
            await allocateConfirmedPaymentInTransaction(
                client,
                confirmedPayment.id
            );

        // Link the confirmed payment to the M-Pesa transaction.
        await client.query(
            `
            UPDATE mpesa_transactions
            SET
                status = 'successful',
                payment_id = $1,
                mpesa_receipt_number = $2,
                result_code = $3,
                result_description = $4,
                updated_at = NOW()
            WHERE id = $5
            `,
            [
                confirmedPayment.id,
                cleanReceiptNumber,
                resultCode,
                resultDescription,
                mpesaTransaction.id,
            ]
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return {
            success: true,
            duplicate: false,
            status: "successful",
            paymentId: confirmedPayment.id,
            receiptNumber: cleanReceiptNumber,
            creditApplication,
            allocation,
        };

    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "M-Pesa callback rollback error:",
                    rollbackError.message
                );
            }
        }

        // Give a clear response if a unique receipt constraint
        // catches a duplicate receipt during a concurrent callback.
        if (
            error.code === "23505" &&
            (
                error.constraint === "payments_payment_reference_key" ||
                error.constraint === "mpesa_transactions_mpesa_receipt_number_key"
            )
        ) {
            throw createError(
                "This M-Pesa receipt has already been recorded.",
                409
            );
        }

        throw error;

    } finally {
        client.release();
    }
}

module.exports = {
    processMpesaCallback,
};
