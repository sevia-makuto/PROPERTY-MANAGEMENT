
const pool = require("../config/db");
const { queryStkPush } = require("./mpesaService");

const BATCH_SIZE = 20;

const RETRY_DELAYS_MINUTES = [1, 2, 5, 15, 30, 60];

// After six unsuccessful callback-metadata checks,
// continue checking once every 24 hours and request manual review.
const MANUAL_REVIEW_RETRY_MINUTES = 1440;
const MAX_AUTOMATIC_ATTEMPTS = 6;

const RECONCILIATION_LOCK_ID = 7826142027;

async function verifyMpesaDatabase(client) {
    const approvedDatabase = process.env.MPESA_ALLOWED_DATABASE;

    if (!approvedDatabase) {
        throw new Error(
            "MPESA_ALLOWED_DATABASE is not configured."
        );
    }

    const result = await client.query(
        "SELECT current_database() AS database_name"
    );

    const actualDatabase = result.rows[0].database_name;

    if (actualDatabase !== approvedDatabase) {
        throw new Error(
            `Subscription reconciliation blocked. Connected database '${actualDatabase}' does not match approved database '${approvedDatabase}'.`
        );
    }
}

function getRetryDelay(attempts) {
    const index = Math.min(
        Math.max(Number(attempts) || 0, 0),
        RETRY_DELAYS_MINUTES.length - 1
    );

    return RETRY_DELAYS_MINUTES[index];
}

function normalizeResultCode(value) {
    if (value === undefined || value === null) {
        return null;
    }

    const normalized = String(value).trim();

    return /^\d+$/.test(normalized)
        ? normalized
        : null;
}

async function getPaymentsToReconcile(client) {
    const result = await client.query(
        `
        SELECT
            id,
            subscription_id,
            checkout_request_id,
            merchant_request_id,
            reconciliation_attempts
        FROM subscription_payments
        WHERE status = 'pending'
          AND payment_method = 'mpesa'
          AND checkout_request_id IS NOT NULL
          AND next_reconciliation_at IS NOT NULL
          AND next_reconciliation_at <= NOW()
        ORDER BY next_reconciliation_at ASC
        LIMIT $1
        `,
        [BATCH_SIZE]
    );

    return result.rows;
}

/**
 * Schedule another reconciliation attempt.
 *
 * This function never changes the payment status.
 */
async function recordRetryableOutcome(payment, description) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        const delay = getRetryDelay(
            payment.reconciliation_attempts
        );

        const result = await client.query(
            `
            UPDATE subscription_payments
            SET
                reconciliation_attempts =
                    reconciliation_attempts + 1,
                last_reconciliation_at = NOW(),
                next_reconciliation_at =
                    NOW() + ($1 * INTERVAL '1 minute'),
                result_description = $2,
                updated_at = NOW()
            WHERE id = $3
              AND status = 'pending'
              AND checkout_request_id = $4
            RETURNING reconciliation_attempts
            `,
            [
                delay,
                String(description).slice(0, 500),
                payment.id,
                payment.checkout_request_id
            ]
        );

        if (result.rowCount === 1) {
            console.log(
                `Subscription payment ${payment.id}: retry ${result.rows[0].reconciliation_attempts} scheduled in ${delay} minute(s).`
            );
        }
    } finally {
        client.release();
    }
}

/**
 * Mark a payment failed only after a successful Daraja
 * query response containing a definitive non-zero ResultCode.
 */
async function markSubscriptionPaymentFailed(
    payment,
    resultCode,
    resultDescription
) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        await client.query("BEGIN");

        const paymentResult = await client.query(
            `
            SELECT
                id,
                subscription_id,
                status
            FROM subscription_payments
            WHERE id = $1
              AND checkout_request_id = $2
            FOR UPDATE
            `,
            [
                payment.id,
                payment.checkout_request_id
            ]
        );

        if (
            paymentResult.rowCount !== 1 ||
            paymentResult.rows[0].status !== "pending"
        ) {
            await client.query("ROLLBACK");
            return false;
        }

        const currentPayment = paymentResult.rows[0];

        const description = String(
            resultDescription ||
            "Safaricom confirmed that the STK Push was not completed."
        ).slice(0, 500);

        await client.query(
            `
            UPDATE subscription_payments
            SET
                status = 'failed',
                result_code = $1,
                result_description = $2,
                reconciliation_attempts =
                    reconciliation_attempts + 1,
                last_reconciliation_at = NOW(),
                next_reconciliation_at = NULL,
                updated_at = NOW()
            WHERE id = $3
              AND status = 'pending'
            `,
            [
                resultCode,
                description,
                payment.id
            ]
        );

        await client.query(
            `
            UPDATE subscription_invoices
            SET payment_id = NULL
            WHERE payment_id = $1
              AND subscription_id = $2
              AND status = 'unpaid'
            `,
            [
                payment.id,
                currentPayment.subscription_id
            ]
        );

        await client.query(
            `
            INSERT INTO subscription_events (
                subscription_id,
                event_type,
                description,
                metadata
            )
            VALUES ($1, $2, $3, $4::jsonb)
            `,
            [
                currentPayment.subscription_id,
                "subscription_payment_failed",
                "Safaricom reconciliation confirmed that the subscription payment failed.",
                JSON.stringify({
                    payment_id: payment.id,
                    result_code: resultCode,
                    result_description: description
                })
            ]
        );

        await client.query("COMMIT");

        console.log(
            `Subscription payment ${payment.id} confirmed failed by Safaricom.`
        );

        return true;

    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Safaricom reports a successful STK result, but the
 * verified callback containing the receipt has not arrived.
 *
 * Keep the payment pending and schedule another check.
 * After repeated attempts, create one manual-review event.
 */
async function markAwaitingCallbackMetadata(payment) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        await client.query("BEGIN");

        const paymentResult = await client.query(
            `
            SELECT
                id,
                subscription_id,
                status,
                reconciliation_attempts
            FROM subscription_payments
            WHERE id = $1
              AND checkout_request_id = $2
            FOR UPDATE
            `,
            [
                payment.id,
                payment.checkout_request_id
            ]
        );

        if (
            paymentResult.rowCount !== 1 ||
            paymentResult.rows[0].status !== "pending"
        ) {
            await client.query("ROLLBACK");
            return false;
        }

        const currentPayment = paymentResult.rows[0];

        const nextAttempt =
            Number(currentPayment.reconciliation_attempts) + 1;

        const manualReviewRequired =
            nextAttempt >= MAX_AUTOMATIC_ATTEMPTS;

        const delay = manualReviewRequired
            ? MANUAL_REVIEW_RETRY_MINUTES
            : getRetryDelay(
                currentPayment.reconciliation_attempts
            );

        const description = manualReviewRequired
            ? "Safaricom reports a successful STK result, but verified callback metadata is still missing. Manual review is required. Reconciliation will continue every 24 hours."
            : "Safaricom reports a successful STK result. Awaiting verified callback metadata and M-Pesa receipt before recording payment.";

        await client.query(
            `
            UPDATE subscription_payments
            SET
                reconciliation_attempts =
                    reconciliation_attempts + 1,
                last_reconciliation_at = NOW(),
                next_reconciliation_at =
                    NOW() + ($1 * INTERVAL '1 minute'),
                result_description = $2,
                updated_at = NOW()
            WHERE id = $3
              AND status = 'pending'
              AND checkout_request_id = $4
            `,
            [
                delay,
                description,
                payment.id,
                payment.checkout_request_id
            ]
        );

        if (manualReviewRequired) {
            // Create the event only once for this payment.
            await client.query(
                `
                INSERT INTO subscription_events (
                    subscription_id,
                    event_type,
                    description,
                    metadata
                )
                SELECT
                    $1,
                    'subscription_payment_manual_review',
                    $2,
                    $3::jsonb
                WHERE NOT EXISTS (
                    SELECT 1
                    FROM subscription_events
                    WHERE subscription_id = $1
                      AND event_type = 'subscription_payment_manual_review'
                      AND metadata->>'payment_id' = $4
                )
                `,
                [
                    currentPayment.subscription_id,
                    "Subscription payment requires manual review because Safaricom reports success but verified callback metadata has not arrived.",
                    JSON.stringify({
                        payment_id: payment.id,
                        checkout_request_id:
                            payment.checkout_request_id,
                        reconciliation_attempts: nextAttempt
                    }),
                    payment.id
                ]
            );

            console.warn(
                `MANUAL REVIEW REQUIRED: subscription payment ${payment.id}.`
            );
        }

        await client.query("COMMIT");

        console.log(
            `Subscription payment ${payment.id}: callback metadata still pending. Next check in ${delay} minute(s).`
        );

        return true;

    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
}

/**
 * Reconcile one subscription payment.
 *
 * A successful API response is not proof that the
 * customer completed the payment.
 */
async function reconcileOneSubscriptionPayment(payment) {
    try {
        const queryResult = await queryStkPush(
            payment.checkout_request_id
        );

        // STEP 1: Verify the Daraja API request itself succeeded.
        const responseCode = normalizeResultCode(
            queryResult?.responseCode
        );

        if (responseCode !== "0") {
            await recordRetryableOutcome(
                payment,
                queryResult?.responseDescription ||
                    "Daraja did not confirm a successful transaction-query response. Reconciliation will retry."
            );

            return;
        }

        // STEP 2: Verify this is the transaction we queried.
        if (
            typeof queryResult.checkoutRequestId !== "string" ||
            queryResult.checkoutRequestId !==
                payment.checkout_request_id
        ) {
            await recordRetryableOutcome(
                payment,
                "Daraja returned a missing or mismatched CheckoutRequestID. Reconciliation will retry."
            );

            return;
        }

        // STEP 3: Verify the merchant request ID when both
        // our database and Daraja provide one.
        if (
            payment.merchant_request_id &&
            queryResult.merchantRequestId &&
            queryResult.merchantRequestId !==
                payment.merchant_request_id
        ) {
            await recordRetryableOutcome(
                payment,
                "Daraja returned a mismatched MerchantRequestID. Reconciliation will retry."
            );

            return;
        }

        // STEP 4: Read the actual STK transaction result.
        const resultCode = normalizeResultCode(
            queryResult.resultCode
        );

        // No definitive result: retry later.
        if (resultCode === null) {
            await recordRetryableOutcome(
                payment,
                queryResult.resultDescription ||
                    "Daraja did not return a definitive transaction ResultCode. Reconciliation will retry."
            );

            return;
        }

        // STEP 5: Definitive non-zero result means failure.
        if (resultCode !== "0") {
            await markSubscriptionPaymentFailed(
                payment,
                resultCode,
                queryResult.resultDescription ||
                    "Safaricom confirmed that the STK Push was not completed."
            );

            return;
        }

        // STEP 6: ResultCode 0 means the STK transaction
        // succeeded, but we still need the verified callback
        // and receipt before recording payment success.
        await markAwaitingCallbackMetadata(payment);

    } catch (error) {
        console.error(
            `Subscription M-Pesa query failed for ${payment.id}:`,
            {
                message: error.message,
                httpStatus: error.httpStatus || null,
                darajaResponse: error.darajaResponse || null
            }
        );

        try {
            await recordRetryableOutcome(
                payment,
                `Safaricom query unavailable: ${error.message}`
            );
        } catch (updateError) {
            console.error(
                `Could not schedule subscription payment retry for ${payment.id}:`,
                updateError.message
            );
        }
    }
}

/**
 * Main scheduled subscription reconciliation process.
 */
async function reconcileSubscriptionMpesaPayments() {
    const client = await pool.connect();

    let lockAcquired = false;

    try {
        await verifyMpesaDatabase(client);

        const lockResult = await client.query(
            "SELECT pg_try_advisory_lock($1) AS acquired",
            [RECONCILIATION_LOCK_ID]
        );

        lockAcquired = lockResult.rows[0].acquired;

        if (!lockAcquired) {
            console.log(
                "Subscription M-Pesa reconciliation is already running. Skipping this cycle."
            );

            return;
        }

        const payments = await getPaymentsToReconcile(client);

        if (payments.length === 0) {
            return;
        }

        console.log(
            `Subscription M-Pesa reconciliation: processing ${payments.length} payment(s).`
        );

        for (const payment of payments) {
            await reconcileOneSubscriptionPayment(payment);
        }

    } finally {
        if (lockAcquired) {
            try {
                await client.query(
                    "SELECT pg_advisory_unlock($1)",
                    [RECONCILIATION_LOCK_ID]
                );
            } catch (error) {
                console.error(
                    "Could not release subscription reconciliation lock:",
                    error.message
                );
            }
        }

        client.release();
    }
}

module.exports = {
    reconcileSubscriptionMpesaPayments
};
