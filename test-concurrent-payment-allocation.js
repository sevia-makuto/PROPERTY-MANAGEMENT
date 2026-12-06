
const { Pool } = require("pg");
const crypto = require("crypto");
require("dotenv").config();

// This test must use the isolated database only.
const TEST_DB = "manageasy_concurrency_test_full";
process.env.DB_NAME = TEST_DB;

const testPool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: TEST_DB,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

const {
    allocateConfirmedPaymentInTransaction
} = require("./src/services/paymentAllocationService");

const servicePool = require("./src/config/db");

const delay = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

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

        const landlordEmail =
            `allocation-landlord-${suffix}@example.test`;

        const tenantEmail =
            `allocation-tenant-${suffix}@example.test`;

        // 1. Create landlord user.
        const landlordResult = await client.query(
            `INSERT INTO users (
                full_name,
                email,
                password_hash,
                role
            )
            VALUES ($1, $2, $3, 'landlord')
            RETURNING id`,
            [
                "Allocation Test Landlord",
                landlordEmail,
                "TEST_ONLY_NOT_A_REAL_PASSWORD"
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

        const landlordProfileId =
            landlordProfileResult.rows[0].id;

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
                `Allocation Test Property ${suffix}`,
                "Test Address",
                "Kakamega",
                "Kakamega Town"
            ]
        );

        const propertyId = propertyResult.rows[0].id;

        // 4. Create tenant user.
        const tenantUserResult = await client.query(
            `INSERT INTO users (
                full_name,
                email,
                password_hash,
                role
            )
            VALUES ($1, $2, $3, 'tenant')
            RETURNING id`,
            [
                "Allocation Test Tenant",
                tenantEmail,
                "TEST_ONLY_NOT_A_REAL_PASSWORD"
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

        const propertyTenantId =
            propertyTenantResult.rows[0].id;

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
            [
                propertyId,
                `ALLOC-${suffix.slice(0, 8)}`,
                10000
            ]
        );

        const unitId = unitResult.rows[0].id;

        // 8. Create active lease.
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
                $1,
                $2,
                date_trunc('month', CURRENT_DATE)::date,
                (date_trunc('month', CURRENT_DATE)
                    + interval '1 month')::date,
                10000,
                0,
                'active',
                $3,
                $4
            )
            RETURNING id`,
            [
                tenantId,
                unitId,
                propertyId,
                propertyTenantId
            ]
        );

        const leaseId = leaseResult.rows[0].id;

        // 9. Create one KSh 10,000 rent charge.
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
                (date_trunc('month', CURRENT_DATE)
                    + interval '1 month')::date,
                10000,
                CURRENT_DATE,
                $2,
                5
            )
            RETURNING id`,
            [leaseId, propertyTenantId]
        );

        const rentChargeId = chargeResult.rows[0].id;

        // 10. Create two separate confirmed KSh 7,000 payments.
        const paymentIds = [];

        for (let i = 1; i <= 2; i++) {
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
                    7000,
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
                    tenantId
                ]
            );

            paymentIds.push(paymentResult.rows[0].id);
        }

        await client.query("COMMIT");

        console.log("\nTEST RECORDS CREATED");
        console.log("--------------------");
        console.log("Database:", TEST_DB);
        console.log("Rent charge ID:", rentChargeId);
        console.log("Rent charge amount: KSh 10,000.00");
        console.log("Payment A ID:", paymentIds[0]);
        console.log("Payment B ID:", paymentIds[1]);
        console.log("Payment A amount: KSh 7,000.00");
        console.log("Payment B amount: KSh 7,000.00");

        return {
            paymentAId: paymentIds[0],
            paymentBId: paymentIds[1],
            rentChargeId,
            landlordUserId
        };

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
        const {
            paymentAId,
            paymentBId,
            rentChargeId
        } = await createTestRecords();

        clientA = await testPool.connect();
        clientB = await testPool.connect();

        const applicationName =
            `manageasy_allocation_b_${crypto.randomUUID().slice(0, 8)}`;

        await clientB.query(
            "SELECT set_config('application_name', $1, false)",
            [applicationName]
        );

        // REQUEST A: Start transaction and allocate KSh 7,000.
        await clientA.query("BEGIN");
        transactionAOpen = true;

        console.log("\nREQUEST A: Allocating KSh 7,000...");

        const resultA =
            await allocateConfirmedPaymentInTransaction(
                clientA,
                paymentAId,
                [rentChargeId]
            );

        console.log("REQUEST A RESULT:", resultA.success);
        console.log("Payment A allocated:", resultA.totalAllocated);
        console.log("Payment A remaining credit:", resultA.remainingCredit);

        // Keep A uncommitted so it continues holding the association lock.

        // REQUEST B: Start a separate transaction.
        await clientB.query("BEGIN");
        transactionBOpen = true;

        console.log("\nREQUEST B: Allocating KSh 7,000...");
        console.log("Waiting to confirm that request B is blocked...");

        const promiseB =
            allocateConfirmedPaymentInTransaction(
                clientB,
                paymentBId,
                [rentChargeId]
            ).then(
                (result) => ({ success: true, result }),
                (error) => ({ success: false, error })
            );

        // Confirm B is waiting for the association row lock.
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
                "Could not confirm that request B waited for the " +
                "shared tenant-property association lock. " +
                "The concurrency test is inconclusive."
            );
        }

        console.log(
            "CONFIRMED: Request B is waiting for a database lock."
        );

        // Commit A and release its locks.
        await clientA.query("COMMIT");
        transactionAOpen = false;

        console.log("REQUEST A COMMITTED.");

        // B resumes and should see only KSh 3,000 outstanding.
        const outcomeB = await promiseB;

        if (!outcomeB.success) {
            throw outcomeB.error;
        }

        const resultB = outcomeB.result;

        console.log("\nREQUEST B RESULT:", resultB.success);
        console.log("Payment B allocated:", resultB.totalAllocated);
        console.log("Payment B remaining credit:", resultB.remainingCredit);

        // Commit B.
        await clientB.query("COMMIT");
        transactionBOpen = false;

        // Verify total rent allocation.
        const allocationVerification = await testPool.query(
            `SELECT
                COALESCE(SUM(amount_allocated), 0) AS total_allocated,
                COUNT(*)::int AS allocation_count
             FROM payment_allocations
             WHERE rent_charge_id = $1`,
            [rentChargeId]
        );

        const allocationState = allocationVerification.rows[0];

        // Verify each payment's allocation.
        const individualAllocations = await testPool.query(
            `SELECT
                payment_id,
                SUM(amount_allocated) AS allocated
             FROM payment_allocations
             WHERE payment_id = ANY($1::uuid[])
             GROUP BY payment_id`,
            [[paymentAId, paymentBId]]
        );

        // Verify the overpayment credit created for payment B.
        const creditVerification = await testPool.query(
            `SELECT
                COALESCE(SUM(amount), 0) AS total_credit,
                COUNT(*)::int AS credit_count
             FROM tenant_credit_ledger
             WHERE payment_id = $1
               AND transaction_type = 'overpayment'`,
            [paymentBId]
        );

        const creditState = creditVerification.rows[0];

        console.log("\nFINAL DATABASE VERIFICATION");
        console.log("----------------------------");
        console.log(
            "Total allocated to rent charge:",
            allocationState.total_allocated
        );
        console.log(
            "Number of allocation records:",
            allocationState.allocation_count
        );

        console.log("\nIndividual payment allocations:");

        for (const allocation of individualAllocations.rows) {
            console.log(
                allocation.payment_id,
                "=> KSh",
                allocation.allocated
            );
        }

        console.log("\nPayment B overpayment credit:");
        console.log("Credit amount:", creditState.total_credit);
        console.log("Credit records:", creditState.credit_count);

        // Check that the allocation never exceeded the rent charge.
        const passed =
            Number(resultA.totalAllocated) === 7000 &&
            Number(resultA.remainingCredit) === 0 &&
            Number(resultB.totalAllocated) === 3000 &&
            Number(resultB.remainingCredit) === 4000 &&
            Number(allocationState.total_allocated) === 10000 &&
            allocationState.allocation_count === 2 &&
            Number(creditState.total_credit) === 4000 &&
            creditState.credit_count === 1;

        if (!passed) {
            throw new Error(
                "TEST FAILED: One or more allocation or credit values " +
                "were incorrect."
            );
        }

        console.log("\nSUCCESS: CONCURRENCY TEST PASSED.");
        console.log(
            "Payment A allocated KSh 7,000 to rent."
        );
        console.log(
            "Payment B allocated KSh 3,000 to rent."
        );
        console.log(
            "Payment B received KSh 4,000 as tenant credit."
        );
        console.log(
            "Total rent allocation is exactly KSh 10,000."
        );
        console.log(
            "The test records remain in the isolated test database."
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
