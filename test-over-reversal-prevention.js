
const pool = require("./src/config/db");
const { reversePayment } = require("./src/services/paymentReversalService");

const PROPERTY_TENANT_ID = "543b875b-5113-49b7-8f92-40d15e4d4d45";
const PROPERTY_ID = "4ee07852-63ae-45ee-a4b1-bb3afaca9c73";
const TENANT_ID = "5c6cd064-a32a-4fde-b5b4-69ae2303dc6d";
const LANDLORD_USER_ID = "66f5a35f-d533-4379-8cca-fc4dcd622fa5";
const LEASE_ID = "4ebf4e72-d553-4427-92b5-a3d976d59d18";

function assert(condition, message) {
    if (!condition) {
        throw new Error(`ASSERTION FAILED: ${message}`);
    }
}

async function getPaymentState(client, paymentId) {
    const result = await client.query(
        `SELECT
            p.status,
            p.amount,
            COALESCE(SUM(pr.amount), 0) AS total_reversed,
            COUNT(pr.id)::int AS reversal_count
         FROM payments p
         LEFT JOIN payment_reversals pr
            ON pr.payment_id = p.id
         WHERE p.id = $1
         GROUP BY p.id`,
        [paymentId]
    );

    assert(result.rowCount === 1, "Payment was not found.");

    return result.rows[0];
}

async function runTest() {
    const client = await pool.connect();
    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        console.log("\n--- OVER-REVERSAL PREVENTION TEST ---\n");

        // 1. Create a temporary rent charge.
        const chargeResult = await client.query(
            `INSERT INTO rent_charges (
                lease_id,
                period_start,
                period_end,
                amount_due,
                due_date,
                property_tenant_id,
                grace_period_days
            )
            VALUES (
                $1,
                '2027-01-01',
                '2027-01-31',
                10000,
                '2027-01-05',
                $2,
                5
            )
            RETURNING id, amount_due`,
            [LEASE_ID, PROPERTY_TENANT_ID]
        );

        const charge = chargeResult.rows[0];

        console.log("Temporary rent charge:", charge.id);
        console.log("Charge amount: KSh", charge.amount_due);

        // 2. Create a fully confirmed payment.
        const paymentResult = await client.query(
            `INSERT INTO payments (
                amount,
                payment_method,
                status,
                recorded_by,
                confirmed_by,
                confirmed_at,
                confirmation_source,
                property_tenant_id,
                property_id,
                tenant_id
            )
            VALUES (
                10000,
                'cash',
                'confirmed',
                $1,
                $1,
                NOW(),
                'manual_verification',
                $2,
                $3,
                $4
            )
            RETURNING id, amount, status`,
            [
                LANDLORD_USER_ID,
                PROPERTY_TENANT_ID,
                PROPERTY_ID,
                TENANT_ID
            ]
        );

        const payment = paymentResult.rows[0];

        console.log("\nTemporary payment:", payment.id);

        // 3. Allocate the entire payment to the temporary charge.
        await client.query(
            `INSERT INTO payment_allocations (
                payment_id,
                rent_charge_id,
                amount_allocated,
                property_tenant_id
            )
            VALUES ($1, $2, 10000, $3)`,
            [
                payment.id,
                charge.id,
                PROPERTY_TENANT_ID
            ]
        );

        console.log("Direct allocation: KSh 10,000");

        // 4. Reverse KSh 7,000.
        console.log("\nStep 1: Reversing KSh 7,000...");

        await reversePayment({
            paymentId: payment.id,
            userId: LANDLORD_USER_ID,
            amount: 7000,
            reason: "Testing first partial reversal",
            transactionClient: client
        });

        let state = await getPaymentState(client, payment.id);

        assert(
            state.status === "partially_reversed",
            "Payment should be partially_reversed."
        );

        assert(
            Number(state.total_reversed) === 7000,
            "Exactly KSh 7,000 should be reversed."
        );

        console.log("First reversal successful.");
        console.log("Remaining reversible: KSh 3,000");

        // 5. Attempt to reverse KSh 4,000.
        console.log("\nStep 2: Attempting KSh 4,000...");

        let rejected = false;
        let rejectionReason = "";

        try {
            const result = await reversePayment({
                paymentId: payment.id,
                userId: LANDLORD_USER_ID,
                amount: 4000,
                reason: "Testing over-reversal prevention",
                transactionClient: client
            });

            if (result && result.success === false) {
                rejected = true;
                rejectionReason = result.message || result.error || "";
            }
        } catch (error) {
            rejected = true;
            rejectionReason = error.message;
        }

        assert(
            rejected,
            "KSh 4,000 reversal should have been rejected."
        );

        assert(
            rejectionReason.includes("remaining reversible amount"),
            "The rejection should be caused by the remaining amount validation."
        );

        console.log("Over-reversal correctly rejected.");
        console.log("Reason:", rejectionReason);

        // 6. Verify that rejection created no additional records.
        state = await getPaymentState(client, payment.id);

        assert(
            Number(state.total_reversed) === 7000,
            "Rejected reversal must not change total reversed."
        );

        assert(
            state.reversal_count === 1,
            "Rejected reversal must not create another reversal record."
        );

        assert(
            state.status === "partially_reversed",
            "Payment status must remain partially_reversed."
        );

        const allocationResult = await client.query(
            `SELECT
                pa.amount_allocated,
                COALESCE(SUM(pra.amount_reversed), 0) AS total_reversed
             FROM payment_allocations pa
             LEFT JOIN payment_reversal_allocations pra
                ON pra.payment_allocation_id = pa.id
             WHERE pa.payment_id = $1
             GROUP BY pa.id`,
            [payment.id]
        );

        assert(
            Number(allocationResult.rows[0].total_reversed) === 7000,
            "Rejected request must not change allocation reversal records."
        );

        console.log("Database state unchanged after rejection.");

        // 7. Reverse exactly the remaining KSh 3,000.
        console.log("\nStep 3: Reversing KSh 3,000...");

        await reversePayment({
            paymentId: payment.id,
            userId: LANDLORD_USER_ID,
            amount: 3000,
            reason: "Testing exact remaining reversal",
            transactionClient: client
        });

        state = await getPaymentState(client, payment.id);

        assert(
            state.status === "reversed",
            "Payment should now be fully reversed."
        );

        assert(
            Number(state.total_reversed) === 10000,
            "Total reversed should equal KSh 10,000."
        );

        assert(
            state.reversal_count === 2,
            "There should be exactly two successful reversal records."
        );

        console.log("Final reversal successful.");
        console.log("\nFinal payment status:", state.status);
        console.log("Total reversed: KSh", state.total_reversed);
        console.log("Successful reversal records:", state.reversal_count);

        console.log("\nOVER-REVERSAL PREVENTION TEST PASSED.");

    } catch (error) {
        console.error("\nOVER-REVERSAL PREVENTION TEST FAILED.");
        console.error(error.message);
        throw error;

    } finally {
        if (transactionStarted) {
            await client.query("ROLLBACK");
            console.log("\nROLLBACK completed. All test changes were discarded.");
        }

        client.release();
        await pool.end();
    }
}

runTest().catch(() => {
    console.error("\nTest execution stopped.");
    process.exitCode = 1;
});
