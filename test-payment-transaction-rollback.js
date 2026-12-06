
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

const servicePool = require("./src/config/db");
const { confirmPayment } = require("./src/services/paymentService");

async function createTestRecords() {
    const client = await testPool.connect();

    try {
        await client.query("BEGIN");

        const suffix = crypto.randomUUID()
            .replace(/-/g, "")
            .slice(0, 12);

        // 1. Create landlord user.
        const landlordResult = await client.query(
            `
            INSERT INTO users
                (full_name, email, password_hash, role)
            VALUES ($1, $2, $3, 'landlord')
            RETURNING id
            `,
            [
                "Rollback Test Landlord",
                `rollback_landlord_${suffix}@manageasy.test`,
                "TEST_ONLY_NOT_A_REAL_PASSWORD",
            ]
        );

        const landlordId = landlordResult.rows[0].id;

        // 2. Create landlord profile.
        const landlordProfileResult = await client.query(
            `
            INSERT INTO landlord_profiles (user_id)
            VALUES ($1)
            RETURNING id
            `,
            [landlordId]
        );

        const landlordProfileId = landlordProfileResult.rows[0].id;

        // 3. Create property.
        const propertyResult = await client.query(
            `
            INSERT INTO properties
                (landlord_id, property_name, address, county, town)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id
            `,
            [
                landlordProfileId,
                `Rollback Test Property ${suffix}`,
                "Test Address",
                "Kakamega",
                "Kakamega Town",
            ]
        );

        const propertyId = propertyResult.rows[0].id;

        // 4. Create tenant user.
        const tenantUserResult = await client.query(
            `
            INSERT INTO users
                (full_name, email, password_hash, role)
            VALUES ($1, $2, $3, 'tenant')
            RETURNING id
            `,
            [
                "Rollback Test Tenant",
                `rollback_tenant_${suffix}@manageasy.test`,
                "TEST_ONLY_NOT_A_REAL_PASSWORD",
            ]
        );

        const tenantUserId = tenantUserResult.rows[0].id;

        // 5. Create tenant profile.
        const tenantProfileResult = await client.query(
            `
            INSERT INTO tenant_profiles (user_id)
            VALUES ($1)
            RETURNING id
            `,
            [tenantUserId]
        );

        const tenantProfileId = tenantProfileResult.rows[0].id;

        // 6. Associate tenant profile with property.
        const associationResult = await client.query(
            `
            INSERT INTO property_tenants
                (property_id, tenant_id, added_by, status)
            VALUES ($1, $2, $3, 'active')
            RETURNING id
            `,
            [propertyId, tenantProfileId, landlordId]
        );

        const propertyTenantId = associationResult.rows[0].id;

        // 7. Create active unit.
        const unitResult = await client.query(
            `
            INSERT INTO units
                (property_id, unit_number, monthly_rent, status)
            VALUES ($1, $2, 6000, 'active')
            RETURNING id
            `,
            [propertyId, `ROLL-${suffix}`]
        );

        const unitId = unitResult.rows[0].id;

        // 8. Create active lease.
        const leaseResult = await client.query(
            `
            INSERT INTO leases
                (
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
                CURRENT_DATE,
                CURRENT_DATE + INTERVAL '2 months',
                6000,
                0,
                'active',
                $3,
                $4
            )
            RETURNING id
            `,
            [tenantProfileId, unitId, propertyId, propertyTenantId]
        );

        const leaseId = leaseResult.rows[0].id;

        // 9. Create a due KSh 6,000 rent charge.
        const chargeResult = await client.query(
            `
            INSERT INTO rent_charges
                (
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
                    + INTERVAL '1 month')::date,
                6000,
                CURRENT_DATE,
                $2,
                5
            )
            RETURNING id
            `,
            [leaseId, propertyTenantId]
        );

        const rentChargeId = chargeResult.rows[0].id;

        // 10. Create an already-confirmed source payment.
        // This payment provides the tenant's existing credit.
        const sourcePaymentResult = await client.query(
            `
            INSERT INTO payments
                (
                    amount,
                    payment_method,
                    status,
                    recorded_by,
                    property_tenant_id,
                    property_id,
                    tenant_id,
                    confirmed_by,
                    confirmed_at,
                    confirmation_source
                )
            VALUES (
                1000,
                'cash',
                'confirmed',
                $1,
                $2,
                $3,
                $4,
                $5,
                NOW(),
                'manual_verification'
            )
            RETURNING id
            `,
            [
                tenantUserId,
                propertyTenantId,
                propertyId,
                tenantProfileId,
                landlordId,
            ]
        );

        const sourcePaymentId = sourcePaymentResult.rows[0].id;

        // 11. Give the tenant KSh 1,000 in overpayment credit.
        const creditResult = await client.query(
            `
            INSERT INTO tenant_credit_ledger
                (
                    property_tenant_id,
                    amount,
                    transaction_type,
                    payment_id,
                    description,
                    created_by
                )
            VALUES (
                $1,
                1000,
                'overpayment',
                $2,
                'Rollback test original credit.',
                $3
            )
            RETURNING id
            `,
            [propertyTenantId, sourcePaymentId, landlordId]
        );

        const originalCreditId = creditResult.rows[0].id;

        // 12. Create the pending payment to be confirmed.
        const targetPaymentResult = await client.query(
            `
            INSERT INTO payments
                (
                    amount,
                    payment_method,
                    status,
                    recorded_by,
                    property_tenant_id,
                    property_id,
                    tenant_id
                )
            VALUES (
                6000,
                'cash',
                'pending',
                $1,
                $2,
                $3,
                $4
            )
            RETURNING id
            `,
            [
                tenantUserId,
                propertyTenantId,
                propertyId,
                tenantProfileId,
            ]
        );

        const targetPaymentId = targetPaymentResult.rows[0].id;

        // 13. Deliberately seed an allocation for the pending payment.
        // This makes the allocation service reject processing.
        // The record is intentional fault injection for this test.
        const seededAllocationResult = await client.query(
            `
            INSERT INTO payment_allocations
                (
                    payment_id,
                    rent_charge_id,
                    amount_allocated,
                    property_tenant_id
                )
            VALUES ($1, $2, 1.00, $3)
            RETURNING id
            `,
            [targetPaymentId, rentChargeId, propertyTenantId]
        );

        const seededAllocationId = seededAllocationResult.rows[0].id;

        await client.query("COMMIT");

        console.log("\nTEST RECORDS CREATED");
        console.log("--------------------");
        console.log("Database:", TEST_DB);
        console.log("Landlord user:", landlordId);
        console.log("Tenant user:", tenantUserId);
        console.log("Property:", propertyId);
        console.log("Tenant-property association:", propertyTenantId);
        console.log("Rent charge:", rentChargeId);
        console.log("Original credit:", originalCreditId);
        console.log("Source payment:", sourcePaymentId);
        console.log("Target payment:", targetPaymentId);
        console.log("Seeded allocation:", seededAllocationId);

        return {
            landlordId,
            propertyTenantId,
            rentChargeId,
            sourcePaymentId,
            originalCreditId,
            targetPaymentId,
            seededAllocationId,
        };

    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;

    } finally {
        client.release();
    }
}

async function runRollbackTest() {
    try {
        console.log("\nCreating isolated test records...");

        const records = await createTestRecords();

        // Verify the initial state before invoking the service.
        const before = await testPool.query(
            `
            SELECT
                (SELECT status
                 FROM payments
                 WHERE id = $1) AS payment_status,

                (SELECT COUNT(*)::int
                 FROM payment_allocations
                 WHERE payment_id = $1) AS allocation_count,

                (SELECT COUNT(*)::int
                 FROM tenant_credit_ledger
                 WHERE payment_id = $2
                   AND transaction_type = 'credit_application'
                ) AS credit_application_count
            `,
            [
                records.targetPaymentId,
                records.sourcePaymentId,
            ]
        );

        if (before.rows[0].payment_status !== "pending") {
            throw new Error("Target payment was not initially pending.");
        }

        if (before.rows[0].allocation_count !== 1) {
            throw new Error("Expected exactly one seeded allocation.");
        }

        if (before.rows[0].credit_application_count !== 0) {
            throw new Error("Unexpected initial credit application.");
        }

        console.log("\nINITIAL DATABASE STATE");
        console.log("----------------------");
        console.log("Payment status: pending");
        console.log("Existing allocation count: 1");
        console.log("Credit applications: 0");
        console.log("Original tenant credit: KSh 1,000");

        // Invoke the real payment confirmation service.
        console.log("\nAttempting payment confirmation...");

        let confirmationError = null;

        try {
            await confirmPayment(
                records.targetPaymentId,
                records.landlordId
            );
        } catch (error) {
            confirmationError = error;
        }

        if (!confirmationError) {
            throw new Error(
                "Expected confirmation to fail, but it succeeded."
            );
        }

        console.log("\nEXPECTED FAILURE RECEIVED");
        console.log("-------------------------");
        console.log("Error:", confirmationError.message);
        console.log("Status:", confirmationError.statusCode);

        if (
            confirmationError.statusCode !== 409 ||
            confirmationError.message !==
                "This payment has already been processed."
        ) {
            throw new Error(
                "The service failed for an unexpected reason."
            );
        }

        // Verify payment status after rollback.
        const paymentCheck = await testPool.query(
            `
            SELECT
                id,
                status,
                confirmed_by,
                confirmed_at,
                confirmation_source
            FROM payments
            WHERE id = $1
            `,
            [records.targetPaymentId]
        );

        const payment = paymentCheck.rows[0];

        if (!payment || payment.status !== "pending") {
            throw new Error(
                "ROLLBACK FAILED: payment is not pending."
            );
        }

        if (
            payment.confirmed_by !== null ||
            payment.confirmed_at !== null ||
            payment.confirmation_source !== null
        ) {
            throw new Error(
                "ROLLBACK FAILED: confirmation details were not reverted."
            );
        }

        // The seeded allocation must remain, but no new allocation
        // should have been committed.
        const allocationCheck = await testPool.query(
            `
            SELECT
                COUNT(*)::int AS allocation_count,
                COALESCE(SUM(amount_allocated), 0)::numeric AS total_allocated
            FROM payment_allocations
            WHERE payment_id = $1
            `,
            [records.targetPaymentId]
        );

        const allocationCount =
            allocationCheck.rows[0].allocation_count;

        const totalAllocated =
            Number(allocationCheck.rows[0].total_allocated);

        if (allocationCount !== 1 || totalAllocated !== 1) {
            throw new Error(
                "ROLLBACK FAILED: allocation records changed unexpectedly."
            );
        }

        // Credit application must have been rolled back.
        const creditApplicationCheck = await testPool.query(
            `
            SELECT
                COUNT(*)::int AS application_count,
                COALESCE(SUM(-amount), 0)::numeric AS applied_amount
            FROM tenant_credit_ledger
            WHERE payment_id = $1
              AND transaction_type = 'credit_application'
            `,
            [records.sourcePaymentId]
        );

        const applicationCount =
            creditApplicationCheck.rows[0].application_count;

        const appliedAmount =
            Number(creditApplicationCheck.rows[0].applied_amount);

        if (applicationCount !== 0 || appliedAmount !== 0) {
            throw new Error(
                "ROLLBACK FAILED: credit application was not reverted."
            );
        }

        // Original credit must still exist in full.
        const originalCreditCheck = await testPool.query(
            `
            SELECT amount
            FROM tenant_credit_ledger
            WHERE id = $1
              AND transaction_type = 'overpayment'
            `,
            [records.originalCreditId]
        );

        if (
            originalCreditCheck.rowCount !== 1 ||
            Number(originalCreditCheck.rows[0].amount) !== 1000
        ) {
            throw new Error(
                "ROLLBACK FAILED: original tenant credit changed."
            );
        }

        // Verify no credit application allocation survived.
        const creditAllocationCheck = await testPool.query(
            `
            SELECT COUNT(*)::int AS allocation_count
            FROM credit_application_allocations
            WHERE source_payment_id = $1
            `,
            [records.sourcePaymentId]
        );

        const creditAllocationCount =
            creditAllocationCheck.rows[0].allocation_count;

        if (creditAllocationCount !== 0) {
            throw new Error(
                "ROLLBACK FAILED: credit allocation records remain."
            );
        }

        console.log("\nFINAL DATABASE VERIFICATION");
        console.log("----------------------------");
        console.log("Payment status:", payment.status);
        console.log("Confirmed by:", payment.confirmed_by);
        console.log("Confirmation timestamp:", payment.confirmed_at);
        console.log("Confirmation source:", payment.confirmation_source);
        console.log("Existing allocation count:", allocationCount);
        console.log("Existing allocated amount: KSh", totalAllocated);
        console.log("Credit applications:", applicationCount);
        console.log("Credit applied: KSh", appliedAmount);
        console.log("Credit allocation records:", creditAllocationCount);
        console.log("Original tenant credit: KSh 1,000");

        console.log("\nSUCCESS: TRANSACTION ROLLBACK TEST PASSED.");
        console.log("Payment confirmation was rolled back.");
        console.log("The original allocation was preserved.");
        console.log("No new allocation was committed.");
        console.log("Credit application was rolled back.");
        console.log("Original tenant credit remained intact.");
        console.log("Test records remain in the isolated database.");

    } finally {
        await testPool.end();
        await servicePool.end();
    }
}

runRollbackTest().catch((error) => {
    console.error("\nTRANSACTION ROLLBACK TEST FAILED:");
    console.error(error);
    process.exitCode = 1;
});
