

const pool = require("./src/config/db");

const {
    applyAvailableTenantCreditInTransaction,
} = require("./src/services/tenantCreditService");

const {
    allocateConfirmedPaymentInTransaction,
} = require("./src/services/paymentAllocationService");

const PAYMENT_ID = "58505447-d575-47d8-8f40-fe33cdfa68fd";

async function processPayment() {
    const client = await pool.connect();
    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const paymentResult = await client.query(
            `SELECT id, status, property_tenant_id, confirmed_by
             FROM payments
             WHERE id = $1
             FOR UPDATE`,
            [PAYMENT_ID]
        );

        if (paymentResult.rowCount === 0) {
            throw new Error("Payment not found.");
        }

        const payment = paymentResult.rows[0];

        if (payment.status !== "confirmed") {
            throw new Error("Payment is not confirmed.");
        }

        console.log("Processing payment:", payment.id);

        const creditApplication =
            await applyAvailableTenantCreditInTransaction(
                client,
                payment.property_tenant_id,
                payment.confirmed_by
            );

        const allocation =
            await allocateConfirmedPaymentInTransaction(
                client,
                payment.id
            );

        await client.query("COMMIT");
        transactionStarted = false;

        console.log("\nPayment processed successfully.");
        console.log(
            JSON.stringify(
                { creditApplication, allocation },
                null,
                2
            )
        );
    } catch (error) {
        if (transactionStarted) {
            await client.query("ROLLBACK");
        }

        console.error("\nPayment processing failed:");
        console.error(error);
        process.exitCode = 1;
    } finally {
        client.release();
        await pool.end();
    }
}

processPayment();
