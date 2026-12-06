
const { Pool } = require("pg");
const crypto = require("crypto");
require("dotenv").config();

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
    applyAvailableTenantCreditInTransaction
} = require("./src/services/tenantCreditService");

const servicePool = require("./src/config/db");

const delay = (ms) =>
    new Promise(resolve => setTimeout(resolve, ms));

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

        // 1. Create landlord.
        const landlordResult = await client.query(
            `INSERT INTO users (
                full_name, email, password_hash, role
            )
            VALUES ($1, $2, $3, 'landlord')
            RETURNING id`,
            [
                "Credit Test Landlord",
                `credit-landlord-${suffix}@example.test`,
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

        const landlordProfileId = landlordProfileResult.rows[0].id;

        // 3. Create property.
        const propertyResult = await client.query(
            `INSERT INTO properties (
                landlord_id, property_name, address, county, town
            )
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id`,
            [
                landlordProfileId,
                `Credit Test Property ${suffix}`,
                "Test Address",
                "Kakamega",
                "Kakamega Town"
            ]
        );

        const propertyId = propertyResult.rows[0].id;

        // 4. Create tenant.
        const tenantUserResult = await client.query(
            `INSERT INTO users (
                full_name, email, password_hash, role
            )
            VALUES ($1, $2, $3, 'tenant')
            RETURNING id`,
            [
                "Credit Test Tenant",
                `credit-tenant-${suffix}@example.test`,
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

        // 6. Create tenant-property association.
        const associationResult = await client.query(
            `INSERT INTO property_tenants (
                property_id, tenant_id, added_by, status
            )
            VALUES ($1, $2, $3, 'active')
            RETURNING id`,
            [propertyId, tenantId, landlordUserId]
        );

        const propertyTenantId = associationResult.rows[0].id;

        // 7. Create unit.
        const unitResult = await client.query(
            `INSERT INTO units (
                property_id, unit_number, monthly_rent, status
            )
            VALUES ($1, $2, 6000, 'active')
            RETURNING id`,
            [
                propertyId,
                `CREDIT-${suffix.slice(0, 8)}`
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
                    + interval '2 months')::date,
                6000,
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

        // 9. Create two outstanding rent charges of KSh 6,000.
        const rentChargeIds = [];

        for (let i = 0; i < 2; i++) {
            const periodStart = i === 0
                ? "date_trunc('month', CURRENT_DATE)::date"
                : "(date_trunc('month', CURRENT_DATE) + interval '1 month')::date";

            const periodEnd = i === 0
                ? "(date_trunc('month', CURRENT_DATE) + interval '1 month')::date"
                : "(date_trunc('month', CURRENT_DATE) + interval '2 months')::date";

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
                    ${periodStart},
                    ${periodEnd},
                    6000,
                    CURRENT_DATE,
                    $2,
                    5
                )
                RETURNING id`,
                [leaseId, propertyTenantId]
            );

            rentChargeIds.push(chargeResult.rows[0].id);
        }

        // 10. Create one confirmed KSh 8,000 payment.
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
                8000,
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

        const paymentId = paymentResult.rows[0].id;

        // 11. Create original KSh 8,000 overpayment credit.
        const creditResult = await client.query(
            `INSERT INTO tenant_credit_ledger (
                property_tenant_id,
                amount,
                transaction_type,
                payment_id,
                description,
                created_by
            )
            VALUES (
                $1,
                8000,
                'overpayment',
                $2,
                'Concurrency test original overpayment credit.',
                $3
            )
            RETURNING id`,
            [
                propertyTenantId,
                paymentId,
                landlordUserId
            ]
        );

        const creditEntryId = creditResult.rows[0].id;

        await client.query("COMMIT");

        console.log("\nTEST RECORDS CREATED");
        console.log("--------------------");
        console.log("Database:", TEST_DB);
        console.log("Tenant-property association:", propertyTenantId);
        console.log("Original payment:", paymentId);
        console.log("Original credit entry:", creditEntryId);
        console.log("Available credit: KSh 8,000");
        console.log("Rent charge A:", rentChargeIds[0]);
        console.log("Rent charge B:", rentChargeIds[1]);
        console.log("Each rent charge: KSh 6,000");

        return {
            propertyTenantId,
            landlordUserId,
            paymentId,
            creditEntryId,
            rentChargeIds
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
            propertyTenantId,
            landlordUserId,
            paymentId,
            creditEntryId,
            rentChargeIds
        } = await createTestRecords();

        clientA = await testPool.connect();
        clientB = await testPool.connect();

        const applicationName =
            `manageasy_credit_b_${crypto.randomUUID().slice(0, 8)}`;

        await clientB.query(
            "SELECT set_config('application_name', $1, false)",
            [applicationName]
        );

        // REQUEST A.
        await clientA.query("BEGIN");
        transactionAOpen = true;

        console.log("\nREQUEST A: Applying available tenant credit...");

        const resultA =
            await applyAvailableTenantCreditInTransaction(
                clientA,
                propertyTenantId,
                landlordUserId
            );

        console.log("REQUEST A RESULT:", resultA.success);
        console.log("Credit applied:", resultA.totalCreditApplied);
        console.log(
            "Remaining credit:",
            resultA.remainingAvailableCredit
        );

        // Keep A uncommitted to hold the association lock.

        // REQUEST B.
        await clientB.query("BEGIN");
        transactionBOpen = true;

        console.log("\nREQUEST B: Applying available tenant credit...");
        console.log("Waiting to confirm that request B is blocked...");

        const promiseB =
            applyAvailableTenantCreditInTransaction(
                clientB,
                propertyTenantId,
                landlordUserId
            ).then(
                result => ({ success: true, result }),
                error => ({ success: false, error })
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
                "Could not confirm that request B waited for the " +
                "tenant-property association lock. Test is inconclusive."
            );
        }

        console.log(
            "CONFIRMED: Request B is waiting for a database lock."
        );

        // Release A's lock.
        await clientA.query("COMMIT");
        transactionAOpen = false;

        console.log("REQUEST A COMMITTED.");

        // B now recalculates available credit.
        const outcomeB = await promiseB;

        if (!outcomeB.success) {
            throw outcomeB.error;
        }

        const resultB = outcomeB.result;

        console.log("\nREQUEST B RESULT:", resultB.success);
        console.log("Credit applied:", resultB.totalCreditApplied);
        console.log(
            "Remaining credit:",
            resultB.remainingAvailableCredit
        );

        await clientB.query("COMMIT");
        transactionBOpen = false;

        // Verify original credit applications.
        const allocationVerification = await testPool.query(
            `SELECT
                COALESCE(SUM(amount_applied), 0) AS total_applied,
                COUNT(*)::int AS allocation_count
             FROM credit_application_allocations
             WHERE source_credit_entry_id = $1`,
            [creditEntryId]
        );

        // Verify credit ledger entries.
        const ledgerVerification = await testPool.query(
            `SELECT
                COALESCE(
                    SUM(amount) FILTER (
                        WHERE transaction_type = 'overpayment'
                    ),
                    0
                ) AS original_credit,

                COALESCE(
                    SUM(-amount) FILTER (
                        WHERE transaction_type = 'credit_application'
                    ),
                    0
                ) AS credit_applied

             FROM tenant_credit_ledger
             WHERE payment_id = $1`,
            [paymentId]
        );

        // Verify each rent charge's credit application.
        const chargeVerification = await testPool.query(
            `SELECT
                rc.id,
                rc.amount_due,
                COALESCE(SUM(caa.amount_applied), 0) AS credit_applied
             FROM rent_charges rc
             LEFT JOIN tenant_credit_ledger application_entry
                ON application_entry.rent_charge_id = rc.id
               AND application_entry.transaction_type = 'credit_application'
             LEFT JOIN credit_application_allocations caa
                ON caa.application_entry_id = application_entry.id
             WHERE rc.id = ANY($1::uuid[])
             GROUP BY rc.id, rc.amount_due
             ORDER BY rc.id`,
            [rentChargeIds]
        );

        const allocationState = allocationVerification.rows[0];
        const ledgerState = ledgerVerification.rows[0];

        console.log("\nFINAL DATABASE VERIFICATION");
        console.log("----------------------------");
        console.log("Original credit:", ledgerState.original_credit);
        console.log("Total credit applied:", ledgerState.credit_applied);
        console.log("Allocation total:", allocationState.total_applied);
        console.log("Allocation records:", allocationState.allocation_count);

        console.log("\nRENT CHARGE APPLICATIONS");

        for (const charge of chargeVerification.rows) {
            console.log(
                "Charge:",
                charge.id,
                "| Due:",
                charge.amount_due,
                "| Credit applied:",
                charge.credit_applied
            );
        }

        const passed =
            Number(resultA.totalCreditApplied) === 8000 &&
            Number(resultA.remainingAvailableCredit) === 0 &&
            Number(resultB.totalCreditApplied) === 0 &&
            Number(resultB.remainingAvailableCredit) === 0 &&
            Number(allocationState.total_applied) === 8000 &&
            Number(ledgerState.original_credit) === 8000 &&
            Number(ledgerState.credit_applied) === 8000 &&
            allocationState.allocation_count === 2 &&
            chargeVerification.rows.length === 2 &&
            chargeVerification.rows.every(
                charge => Number(charge.credit_applied) <= 6000
            );

        if (!passed) {
            throw new Error(
                "TEST FAILED: Credit application totals were incorrect."
            );
        }

        console.log("\nSUCCESS: CONCURRENCY TEST PASSED.");
        console.log("Only KSh 8,000 was applied.");
        console.log("The available credit was not spent twice.");
        console.log("Request B correctly found no remaining credit.");
        console.log("The test records remain in the isolated database.");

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
