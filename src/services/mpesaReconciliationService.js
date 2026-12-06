
const pool = require("../config/db");

const { queryStkPush } = require("./mpesaService");

const EXPIRY_MINUTES = 2;
const QUERY_INTERVAL_MINUTES = 1;
const BATCH_SIZE = 20;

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

/**
 * Changes old unresolved transactions to timed_out.
 *
 * IMPORTANT:
 * timed_out does NOT mean payment failed.
 * It means the expected waiting period has passed
 * and the outcome still needs reconciliation.
 */
async function expireOldMpesaTransactions(client) {
    const result = await client.query(
        `
        UPDATE mpesa_transactions
        SET
            status = 'timed_out',
            result_description =
                'The expected STK Push waiting period elapsed. Payment outcome requires reconciliation.',
            updated_at = NOW()
        WHERE status IN ('initiated', 'pending')
          AND created_at <=
              NOW() - ($1 * INTERVAL '1 minute')
        RETURNING
            id,
            checkout_request_id,
            status
        `,
        [EXPIRY_MINUTES]
    );

    if (result.rowCount > 0) {
        console.log(
            `M-Pesa reconciliation: ${result.rowCount} transaction(s) moved to timed_out for investigation.`
        );
    }

    return result.rows;
}

/**
 * Finds timed-out transactions that are ready
 * for another Safaricom status query.
 *
 * Transactions without a CheckoutRequestID cannot
 * be queried and remain unresolved.
 */
async function getTransactionsToReconcile(client) {
    const result = await client.query(
        `
        SELECT
            id,
            checkout_request_id,
            status
        FROM mpesa_transactions
        WHERE status = 'timed_out'
          AND checkout_request_id IS NOT NULL
          AND updated_at <=
              NOW() - ($1 * INTERVAL '1 minute')
        ORDER BY created_at ASC
        LIMIT $2
        `,
        [
            QUERY_INTERVAL_MINUTES,
            BATCH_SIZE,
        ]
    );

    return result.rows;
}

/**
 * Saves a definitive failed result from Safaricom.
 *
 * The status condition protects transactions that
 * have already been processed by a callback.
 */
async function markTransactionFailed(
    transactionId,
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
                    "Safaricom reported that the STK Push failed."
                ).slice(0, 500),
                transactionId,
            ]
        );

        return result.rowCount === 1;

    } finally {
        client.release();
    }
}

/**
 * Records the latest reconciliation attempt without
 * treating an uncertain result as a failed payment.
 */
async function recordUnresolvedAttempt(
    transactionId,
    description
) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        await client.query(
            `
            UPDATE mpesa_transactions
            SET
                result_description = $1,
                updated_at = NOW()
            WHERE id = $2
              AND status = 'timed_out'
            `,
            [
                String(description).slice(0, 500),
                transactionId,
            ]
        );

    } finally {
        client.release();
    }
}

/**
 * Queries Safaricom for one transaction.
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

        // A numeric non-zero ResultCode is a definitive
        // failed STK transaction result.
        if (
            resultCode !== null &&
            /^\d+$/.test(resultCode) &&
            resultCode !== "0"
        ) {
            const updated = await markTransactionFailed(
                transaction.id,
                resultCode,
                queryResult.resultDescription ||
                queryResult.responseDescription ||
                "Safaricom reported that the STK Push was not completed."
            );

            if (updated) {
                console.log(
                    `M-Pesa transaction ${transaction.id} confirmed failed.`
                );
            }

            return;
        }

        // ResultCode 0 indicates a successful STK result.
        // We still need callback metadata, including the
        // M-Pesa receipt, before recording the payment.
        if (resultCode === "0") {
            await recordUnresolvedAttempt(
                transaction.id,
                "Safaricom reports a successful STK result, but callback payment metadata is missing. Manual reconciliation is required."
            );

            console.warn(
                `M-Pesa transaction ${transaction.id} has a successful Safaricom result but is awaiting payment metadata.`
            );

            return;
        }

        // No definitive result yet.
        await recordUnresolvedAttempt(
            transaction.id,
            "Safaricom has not returned a definitive STK payment result. Transaction remains unresolved."
        );

        console.log(
            `M-Pesa transaction ${transaction.id} remains unresolved.`
        );

    } catch (error) {
        console.error(
            `M-Pesa query failed for transaction ${transaction.id}:`,
            error.message
        );

        try {
            await recordUnresolvedAttempt(
                transaction.id,
                `Reconciliation query could not be completed: ${error.message}`
            );
        } catch (updateError) {
            console.error(
                "Could not save M-Pesa reconciliation attempt:",
                updateError.message
            );
        }
    }
}

/**
 * Main scheduled reconciliation function.
 */
async function reconcileMpesaTransactions() {
    const client = await pool.connect();

    let transactions = [];

    try {
        await verifyMpesaDatabase(client);

        await expireOldMpesaTransactions(client);

        transactions =
            await getTransactionsToReconcile(client);

    } finally {
        client.release();
    }

    if (transactions.length === 0) {
        return;
    }

    console.log(
        `M-Pesa reconciliation: checking ${transactions.length} transaction(s).`
    );

    for (const transaction of transactions) {
        await reconcileOneTransaction(transaction);
    }
}

module.exports = {
    reconcileMpesaTransactions,
};
