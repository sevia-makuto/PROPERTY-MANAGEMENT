
const pool = require("../config/db");
const { queryStkPush } = require("./mpesaService");

const EXPIRY_MINUTES = 2;
const BATCH_SIZE = 20;

// Increasing delays between unsuccessful reconciliation queries.
const RETRY_DELAYS_MINUTES = [1, 2, 5, 15, 30, 60];

// Prevent two application instances from processing the same batch.
const RECONCILIATION_LOCK_ID = 7826142026;

async function verifyMpesaDatabase(client) {
    const approvedDatabase =
        process.env.MPESA_ALLOWED_DATABASE;

    if (!approvedDatabase) {
        throw new Error(
            "MPESA_ALLOWED_DATABASE is not configured."
        );
    }

    const result = await client.query(
        "SELECT current_database() AS database_name"
    );

    const actualDatabase =
        result.rows[0].database_name;

    if (actualDatabase !== approvedDatabase) {
        throw new Error(
            `M-Pesa reconciliation blocked. Connected database '${actualDatabase}' does not match approved database '${approvedDatabase}'.`
        );
    }
}

function getRetryDelay(attempts) {
    const index = Math.min(
        attempts,
        RETRY_DELAYS_MINUTES.length - 1
    );

    return RETRY_DELAYS_MINUTES[index];
}

/**
 * Move expired requests to timed_out.
 *
 * timed_out means the payment outcome is unknown.
 * It does not mean payment failed.
 */
async function expireOldMpesaTransactions(client) {
    const result = await client.query(
        `
        UPDATE mpesa_transactions
        SET
            status = 'timed_out',
            result_description = CASE
                WHEN checkout_request_id IS NULL
                THEN
                    'STK Push waiting period elapsed, but no CheckoutRequestID was saved. Manual reconciliation is required.'
                ELSE
                    'STK Push waiting period elapsed. Automatic reconciliation is scheduled.'
            END,
            next_reconciliation_at = CASE
                WHEN checkout_request_id IS NULL
                THEN NULL
                ELSE NOW()
            END,
            updated_at = NOW()
        WHERE status IN ('initiated', 'pending')
          AND created_at <=
              NOW() - ($1 * INTERVAL '1 minute')
        RETURNING id
        `,
        [EXPIRY_MINUTES]
    );

    if (result.rowCount > 0) {
        console.log(
            `M-Pesa: ${result.rowCount} transaction(s) expired and scheduled for reconciliation.`
        );
    }
}

/**
 * Find transactions whose next reconciliation attempt is due.
 */
async function getTransactionsToReconcile(client) {
    const result = await client.query(
        `
        SELECT
            id,
            checkout_request_id,
            reconciliation_attempts
        FROM mpesa_transactions
        WHERE status = 'timed_out'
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
 * Record a retryable query outcome.
 *
 * Do not change the transaction to failed here.
 */
async function recordRetryableOutcome(
    transaction,
    description
) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        const delay = getRetryDelay(
            Number(transaction.reconciliation_attempts || 0)
        );

        const result = await client.query(
            `
            UPDATE mpesa_transactions
            SET
                reconciliation_attempts =
                    reconciliation_attempts + 1,
                last_reconciliation_at = NOW(),
                next_reconciliation_at =
                    NOW() + ($1 * INTERVAL '1 minute'),
                result_description = $2,
                updated_at = NOW()
            WHERE id = $3
              AND status = 'timed_out'
            RETURNING id, reconciliation_attempts
            `,
            [
                delay,
                String(description).slice(0, 500),
                transaction.id,
            ]
        );

        if (result.rowCount === 1) {
            console.log(
                `M-Pesa transaction ${transaction.id}: retry ${result.rows[0].reconciliation_attempts} scheduled in ${delay} minute(s).`
            );
        }
    } finally {
        client.release();
    }
}

/**
 * Safaricom has returned a definitive non-zero ResultCode.
 */
async function markTransactionFailed(
    transaction,
    resultCode,
    resultDescription
) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        const result = await client.query(
            `
            UPDATE mpesa_transactions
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
              AND status IN (
                  'initiated',
                  'pending',
                  'timed_out'
              )
            RETURNING id
            `,
            [
                String(resultCode),
                String(
                    resultDescription ||
                    "Safaricom confirmed that the STK Push failed."
                ).slice(0, 500),
                transaction.id,
            ]
        );

        if (result.rowCount === 1) {
            console.log(
                `M-Pesa transaction ${transaction.id} confirmed failed by Safaricom.`
            );
        }

        return result.rowCount === 1;
    } finally {
        client.release();
    }
}

/**
 * Safaricom reports ResultCode 0.
 *
 * Do not create a payment using this query alone.
 * The callback must provide the receipt and payment metadata.
 *
 * Stop automatic querying because the query has returned
 * a definitive successful outcome.
 */
async function markAwaitingCallbackMetadata(transaction) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        const result = await client.query(
            `
            UPDATE mpesa_transactions
            SET
                reconciliation_attempts =
                    reconciliation_attempts + 1,
                last_reconciliation_at = NOW(),
                next_reconciliation_at = NULL,
                result_description =
                    'Safaricom reports a successful STK result. Awaiting verified callback metadata and M-Pesa receipt before recording payment.',
                updated_at = NOW()
            WHERE id = $1
              AND status = 'timed_out'
            RETURNING id
            `,
            [transaction.id]
        );

        if (result.rowCount === 1) {
            console.warn(
                `M-Pesa transaction ${transaction.id} reports success but is awaiting receipt metadata.`
            );
        }
    } finally {
        client.release();
    }
}

/**
 * Reconcile one transaction.
 */
async function reconcileOneTransaction(transaction) {
    try {
        const queryResult = await queryStkPush(
            transaction.checkout_request_id
        );

        const resultCode =
            queryResult.resultCode === null ||
            queryResult.resultCode === undefined
                ? null
                : String(queryResult.resultCode);

        // Definitive failure from Safaricom.
        if (
            resultCode !== null &&
            /^\d+$/.test(resultCode) &&
            resultCode !== "0"
        ) {
            await markTransactionFailed(
                transaction,
                resultCode,
                queryResult.resultDescription ||
                queryResult.responseDescription ||
                "Safaricom confirmed that the STK Push was not completed."
            );

            return;
        }

        // Successful STK result, but payment metadata
        // must still be verified through the callback.
        if (resultCode === "0") {
            await markAwaitingCallbackMetadata(transaction);
            return;
        }

        // No definitive payment result. Retry later.
        await recordRetryableOutcome(
            transaction,
            "Safaricom did not return a definitive payment ResultCode. Automatic reconciliation will retry."
        );

    
    } catch (error) {
        console.error(
            `M-Pesa query failed for ${transaction.id}:`,
            {
                message: error.message,
                httpStatus: error.httpStatus || null,
                darajaResponse: error.darajaResponse || null,
            }
        );

        try {
            await recordRetryableOutcome(
                transaction,
                `Safaricom query unavailable: ${error.message}`
            );
        } catch (updateError) {
            console.error(
                `Could not schedule the next retry for ${transaction.id}:`,
                updateError.message
            );
        }
    }

}

/**
 * Main scheduled reconciliation process.
 */
async function reconcileMpesaTransactions() {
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
                "M-Pesa reconciliation is already running. Skipping this cycle."
            );
            return;
        }

        await expireOldMpesaTransactions(client);

        const transactions =
            await getTransactionsToReconcile(client);

        if (transactions.length === 0) {
            return;
        }

        console.log(
            `M-Pesa reconciliation: processing ${transactions.length} transaction(s).`
        );

        for (const transaction of transactions) {
            await reconcileOneTransaction(transaction);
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
                    "Could not release M-Pesa reconciliation lock:",
                    error.message
                );
            }
        }

        client.release();
    }
}

module.exports = {
    reconcileMpesaTransactions,
};
