
const { Pool } = require("pg");
const crypto = require("crypto");
require("dotenv").config();

// This test is restricted to the isolated database.
const TEST_DB = "manageasy_concurrency_test_full";
process.env.DB_NAME = TEST_DB;

const testPool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: TEST_DB,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

const { reversePayment } = require("./src/services/paymentReversalService");
const servicePool = require("./src/config/db");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntilRequestIsBlocked(client, applicationName) {
    const timeout = Date.now() + 10000;

    while (Date.now() < timeout) {
        const result = await client.query(
            `SELECT wait_event_type, wait_event
             FROM pg_stat_activity
             WHERE application_name = $1`,
            [applicationName]
        );

        if (
            result.rows.length > 0 &&
            result.rows[0].wait_event_type === "Lock"
        ) {
            return true;
        }

        await delay(100);
    }

    return false;
}

async function createTestRecords() {
    const client = await testPool.connect();

    try {
        await client.query("BEGIN");

        const suffix = crypto.randomUUID();
        const landlordEmail = `concurrency-landlord-${suffix}@example.test`;
        const tenantEmail = `concurrency-tenant-${suffix}@example.test`;

        // 1. Create landlord user.
        const landlordResult = await client.query(
            `INSERT INTO users (full_name, email, password_hash, role)
             VALUES ($1, $2, $3, 'landlord')
             RETURNING id`,
            [
                "Concurrency Test Landlord",
                landlordEmail,
                "TEST_ONLY_NOT_A_REAL_PASSWORD",
            ]
        );

        const landlordUserId = landlordResult.rows[0].id;

        // 2. Create landlord profile.
        const landlordProfileResult = await client.query(
            `INSERT INTO landlord_profiles (user_id)
             VALUES ($1)
             RETURNING id`,
            [landlordUserId]
        );

        const landlordProfileId = landlordProfileResult.rows[0].id;

        // 3. Create property.
        const propertyResult = await client.query(
            `INSERT INTO properties (
                landlord_id,
                property_name,
                address,
                county,
                town
             )
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id`,
            [
                landlordProfileId,
                `Concurrency Test Property ${suffix}`,
                "Test Address",
                "Kakamega",
                "Kakamega Town",
            ]
        );

        const propertyId = propertyResult.rows[0].id;

        // 4. Create tenant user.
        const tenantUserResult = await client.query(
            `INSERT INTO users (full_name, email, password_hash, role)
             VALUES ($1, $2, $3, 'tenant')
             RETURNING id`,
            [
                "Concurrency Test Tenant",
                tenantEmail,
                "TEST_ONLY_NOT_A_REAL_PASSWORD",
            ]
        );

        const tenantUserId = tenantUserResult.rows[0].id;

        // 5. Create tenant profile.
        const tenantProfileResult = await client.query(
            `INSERT INTO tenant_profiles (user_id)
             VALUES ($1)
             RETURNING id`,
            [tenantUserId]
        );

        const tenantId = tenantProfileResult.rows[0].id;

        // 6. Associate tenant with property.
        const propertyTenantResult = await client.query(
            `INSERT INTO property_tenants (
                property_id,
                tenant_id,
                added_by,
                status
             )
             VALUES ($1, $2, $3, 'active')
             RETURNING id`,
            [propertyId, tenantId, landlordUserId]
        );

        const propertyTenantId = propertyTenantResult.rows[0].id;

        // 7. Create unit.
        const unitResult = await client.query(
            `INSERT INTO units (
                property_id,
                unit_number,
                monthly_rent,
                status
             )
             VALUES ($1, $2, $3, 'active')
             RETURNING id`,
            [propertyId, `TEST-${suffix.slice(0, 8)}`, 10000]
        );

        const unitId = unitResult.rows[0].id;

        // 8. Create an active lease.
        const leaseResult = await client.query(
            `INSERT INTO leases (
                tenant_id,
                unit_id,
                start_date,
                end_date,
                monthly_rent,
                deposit_amount,
                status,
                property_id,
                property_tenant_id
             )
             VALUES (
                $1, $2,
                date_trunc('month', CURRENT_DATE)::date,
                (date_trunc('month', CURRENT_DATE) + interval '1 month')::date,
                10000,
                0,
                'active',
                $3,
                $4
             )
             RETURNING id`,
            [tenantId, unitId, propertyId, propertyTenantId]
        );

        const leaseId = leaseResult.rows[0].id;

        // 9. Create a KSh 10,000 rent charge.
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
                date_trunc('month', CURRENT_DATE)::date,
                (date_trunc('month', CURRENT_DATE) + interval '1 month')::date,
                10000,
                CURRENT_DATE,
                $2,
                5
             )
             RETURNING id`,
            [leaseId, propertyTenantId]
        );

        const rentChargeId = chargeResult.rows[0].id;

        // 10. Create a confirmed KSh 10,000 cash payment.
        const paymentResult = await client.query(
            `INSERT INTO payments (
                amount,
                payment_method,
                status,
                recorded_by,
                property_tenant_id,
                confirmed_by,
                confirmed_at,
                confirmation_source,
                property_id,
                tenant_id
             )
             VALUES (
                10000,
                'cash',
                'confirmed',
                $1,
                $2,
                $1,
                NOW(),
                'manual_verification',
                $3,
                $4
             )
             RETURNING id`,
            [
                landlordUserId,
                propertyTenantId,
                propertyId,
                tenantId,
            ]
        );

        const paymentId = paymentResult.rows[0].id;

        // 11. Allocate the entire payment to the rent charge.
        await client.query(
            `INSERT INTO payment_allocations (
                payment_id,
                rent_charge_id,
                amount_allocated,
                property_tenant_id
             )
             VALUES ($1, $2, 10000, $3)`,
            [paymentId, rentChargeId, propertyTenantId]
        );

        await client.query("COMMIT");

        console.log("\nTEST RECORDS CREATED");
        console.log("--------------------");
        console.log("Database:", TEST_DB);
        console.log("Payment ID:", paymentId);
        console.log("Original payment: KSh 10,000.00");

        return { paymentId, landlordUserId };
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

async function runConcurrencyTest() {
    let clientA;
    let clientB;
    let transactionAOpen = false;
    let transactionBOpen = false;

    try {
        const { paymentId, landlordUserId } =
            await createTestRecords();

        clientA = await testPool.connect();
        clientB = await testPool.connect();

        const applicationName =
            `manageasy_concurrency_b_${crypto.randomUUID().slice(0, 8)}`;

        await clientB.query(
            "SELECT set_config('application_name', $1, false)",
            [applicationName]
        );

        // Start transaction A.
        await clientA.query("BEGIN");
        transactionAOpen = true;

        console.log("\nREQUEST A: Reversing KSh 7,000...");

        const resultA = await reversePayment({
            paymentId,
            userId: landlordUserId,
            amount: 7000,
            reason: "Concurrency test - request A",
            transactionClient: clientA,
        });

        console.log("REQUEST A RESULT:", resultA.success);
        console.log(
            "Request A reversal:",
            resultA.reversal.amount
        );

        // Transaction A is deliberately still uncommitted.
        // Its payment row lock is still held.

        // Start transaction B while A still holds the lock.
        await clientB.query("BEGIN");
        transactionBOpen = true;

        console.log("\nREQUEST B: Attempting KSh 7,000...");
        console.log("Waiting to confirm that request B is blocked...");

        const promiseB = reversePayment({
            paymentId,
            userId: landlordUserId,
            amount: 7000,
            reason: "Concurrency test - request B",
            transactionClient: clientB,
        }).then(
            (result) => ({ success: true, result }),
            (error) => ({ success: false, error })
        );

        const wasBlocked = await waitUntilRequestIsBlocked(
            clientA,
            applicationName
        );

        if (!wasBlocked) {
            await clientA.query("ROLLBACK");
            transactionAOpen = false;

            const outcome = await promiseB;

            if (outcome.success) {
                await clientB.query("ROLLBACK");
                transactionBOpen = false;
            }

            throw new Error(
                "Could not confirm that request B waited for the payment lock. " +
                "The concurrency test is inconclusive."
            );
        }

        console.log("CONFIRMED: Request B is waiting for a database lock.");

        // Commit A. This releases its payment row lock.
        await clientA.query("COMMIT");
        transactionAOpen = false;

        console.log("REQUEST A COMMITTED.");

        // B can now continue and should see only KSh 3,000 remaining.
        const outcomeB = await promiseB;

        if (outcomeB.success) {
            await clientB.query("ROLLBACK");
            transactionBOpen = false;

            throw new Error(
                "TEST FAILED: Request B unexpectedly succeeded."
            );
        }

        const errorMessage = outcomeB.error.message;

        console.log("\nREQUEST B REJECTED:");
        console.log(errorMessage);

        if (!errorMessage.includes("3000.00")) {
            throw new Error(
                "Request B was rejected, but not with the expected " +
                "remaining reversible amount of KSh 3,000.00."
            );
        }

        await clientB.query("ROLLBACK");
        transactionBOpen = false;

        // Verify the committed database state.
        const verification = await testPool.query(
            `SELECT
                p.amount,
                p.status,
                COALESCE(SUM(pr.amount), 0) AS total_reversed,
                p.amount - COALESCE(SUM(pr.amount), 0) AS remaining
             FROM payments p
             LEFT JOIN payment_reversals pr
                ON pr.payment_id = p.id
             WHERE p.id = $1
             GROUP BY p.id`,
            [paymentId]
        );

        const finalState = verification.rows[0];

        console.log("\nFINAL DATABASE VERIFICATION");
        console.log("----------------------------");
        console.log("Original payment:", finalState.amount);
        console.log("Payment status:", finalState.status);
        console.log("Total reversed:", finalState.total_reversed);
        console.log("Remaining:", finalState.remaining);

        const reversalCount = await testPool.query(
            `SELECT COUNT(*)::int AS count
             FROM payment_reversals
             WHERE payment_id = $1`,
            [paymentId]
        );

        console.log("Number of reversal records:", reversalCount.rows[0].count);

        const passed =
            finalState.status === "partially_reversed" &&
            Number(finalState.total_reversed) === 7000 &&
            Number(finalState.remaining) === 3000 &&
            reversalCount.rows[0].count === 1;

        if (!passed) {
            throw new Error("TEST FAILED: Final database values are incorrect.");
        }

        console.log("\nSUCCESS: CONCURRENCY TEST PASSED.");
        console.log(
            "Only KSh 7,000 was reversed. The second KSh 7,000 request was rejected."
        );
        console.log(
            "The test records remain in the isolated test database for inspection."
        );
    } catch (error) {
        console.error("\nCONCURRENCY TEST ERROR:");
        console.error(error.message);
        process.exitCode = 1;
    } finally {
        if (transactionAOpen && clientA) {
            await clientA.query("ROLLBACK").catch(() => {});
        }

        if (transactionBOpen && clientB) {
            await clientB.query("ROLLBACK").catch(() => {});
        }

        if (clientA) clientA.release();
        if (clientB) clientB.release();

        await testPool.end();
        await servicePool.end();
    }
}

runConcurrencyTest();
