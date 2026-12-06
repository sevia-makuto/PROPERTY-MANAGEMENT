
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForActivity(description, condition, timeoutMs = 15000) {
    const start = Date.now();

    while (Date.now() - start < timeoutMs) {
        const result = await testPool.query(`
            SELECT pid, wait_event_type, wait_event, query
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
        `);

        if (condition(result.rows)) {
            console.log(`LOCK OBSERVED: ${description}`);
            return result.rows;
        }

        await delay(100);
    }

    const result = await testPool.query(`
        SELECT pid, wait_event_type, wait_event, query
        FROM pg_stat_activity
        WHERE datname = current_database()
    `);

    console.log("Current database activity:");
    console.table(result.rows);

    throw new Error(`Timed out waiting for: ${description}`);
}

async function createTestRecords() {
    const client = await testPool.connect();

    try {
        await client.query("BEGIN");

        const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);

        // 1. Create landlord user.
        const landlordResult = await client.query(
            `
            INSERT INTO users
                (full_name, email, password_hash, role)
            VALUES
                ($1, $2, $3, 'landlord')
            RETURNING id
            `,
            [
                "Concurrency Test Landlord",
                `landlord_${suffix}@manageasy.test`,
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

        // 3. Create property using landlord profile ID.
        const propertyResult = await client.query(
            `
            INSERT INTO properties
                (landlord_id, property_name, address, county, town)
            VALUES
                ($1, $2, $3, $4, $5)
            RETURNING id
            `,
            [
                landlordProfileId,
                `Confirmation Test Property ${suffix}`,
                "Test Address",
                "Kakamega",
                "Kakamega Town",
            ]
        );

        const propertyId = propertyResult.rows[0].id;

        // 4. Create property manager.
        const managerResult = await client.query(
            `
            INSERT INTO users
                (full_name, email, password_hash, role)
            VALUES
                ($1, $2, $3, 'property_manager')
            RETURNING id
            `,
            [
                "Concurrency Test Manager",
                `manager_${suffix}@manageasy.test`,
                "TEST_ONLY_NOT_A_REAL_PASSWORD",
            ]
        );

        const managerId = managerResult.rows[0].id;

        // Assign manager to property.
        await client.query(
            `
            INSERT INTO property_managers
                (manager_user_id, property_id, assigned_by)
            VALUES ($1, $2, $3)
            `,
            [managerId, propertyId, landlordId]
        );

        // 5. Create tenant user.
        const tenantUserResult = await client.query(
            `
            INSERT INTO users
                (full_name, email, password_hash, role)
            VALUES
                ($1, $2, $3, 'tenant')
            RETURNING id
            `,
            [
                "Concurrency Test Tenant",
                `tenant_${suffix}@manageasy.test`,
                "TEST_ONLY_NOT_A_REAL_PASSWORD",
            ]
        );

        const tenantUserId = tenantUserResult.rows[0].id;

        // 6. Create tenant profile and retrieve its ID.
        const tenantProfileResult = await client.query(
            `
            INSERT INTO tenant_profiles (user_id)
            VALUES ($1)
            RETURNING id
            `,
            [tenantUserId]
        );

        const tenantProfileId = tenantProfileResult.rows[0].id;

        // 7. Associate tenant PROFILE with property.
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

        // 8. Create active unit.
        const unitResult = await client.query(
            `
            INSERT INTO units
                (property_id, unit_number, monthly_rent, status)
            VALUES ($1, $2, $3, 'active')
            RETURNING id
            `,
            [propertyId, `CONF-${suffix}`, 6000]
        );

        const unitId = unitResult.rows[0].id;

        // 9. Create active lease using tenant PROFILE ID.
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
            VALUES
                (
                    $1, $2,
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

        // 10. Create KSh 6,000 rent charge.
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
            VALUES
                (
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

        // 11. Create pending cash payment.
        // recorded_by is a user ID; tenant_id is a tenant profile ID.
        const paymentResult = await client.query(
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
            VALUES
                (6000, 'cash', 'pending', $1, $2, $3, $4)
            RETURNING id
            `,
            [
                tenantUserId,
                propertyTenantId,
                propertyId,
                tenantProfileId,
            ]
        );

        const paymentId = paymentResult.rows[0].id;

        await client.query("COMMIT");

        console.log("\nTEST RECORDS CREATED");
        console.log("--------------------");
        console.log("Database:", TEST_DB);
        console.log("Landlord user ID:", landlordId);
        console.log("Landlord profile ID:", landlordProfileId);
        console.log("Manager ID:", managerId);
        console.log("Tenant user ID:", tenantUserId);
        console.log("Tenant profile ID:", tenantProfileId);
        console.log("Property ID:", propertyId);
        console.log("Rent charge ID:", rentChargeId);
        console.log("Payment ID:", paymentId);
        console.log("Payment amount: KSh 6,000");
        console.log("Initial status: pending");

        return {
            landlordId,
            managerId,
            propertyId,
            paymentId,
            rentChargeId,
        };
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

async function runConcurrencyTest() {
    let paymentLockClient;
    let propertyLockClient;

    let paymentLockOpen = false;
    let propertyLockOpen = false;

    try {
        console.log("\nCreating isolated test records...");

        const records = await createTestRecords();

        paymentLockClient = await testPool.connect();
        propertyLockClient = await testPool.connect();

        // Hold payment row.
        await paymentLockClient.query("BEGIN");
        paymentLockOpen = true;

        await paymentLockClient.query(
            `SELECT id FROM payments WHERE id = $1 FOR UPDATE`,
            [records.paymentId]
        );

        // Hold property row separately.
        await propertyLockClient.query("BEGIN");
        propertyLockOpen = true;

        await propertyLockClient.query(
            `SELECT id FROM properties WHERE id = $1 FOR UPDATE`,
            [records.propertyId]
        );

        console.log("\nBoth test locks acquired.");

        // Request A: landlord confirmation.
        console.log("\nStarting Request A: landlord confirmation...");

        const requestA = confirmPayment(
            records.paymentId,
            records.landlordId
        ).then(
            (value) => ({ success: true, value }),
            (error) => ({ success: false, error })
        );

        await waitForActivity(
            "Request A waiting for payment row",
            (rows) =>
                rows.filter(
                    (row) =>
                        row.query.includes("FROM payments") &&
                        row.query.includes("FOR UPDATE")
                ).length >= 1
        );

        // Request B: manager confirmation.
        console.log("\nStarting Request B: manager confirmation...");

        const requestB = confirmPayment(
            records.paymentId,
            records.managerId
        ).then(
            (value) => ({ success: true, value }),
            (error) => ({ success: false, error })
        );

        await waitForActivity(
            "Both requests waiting for payment row",
            (rows) =>
                rows.filter(
                    (row) =>
                        row.query.includes("FROM payments") &&
                        row.query.includes("FOR UPDATE")
                ).length >= 2
        );

        // Release payment lock.
        console.log("\nReleasing payment lock.");

        await paymentLockClient.query("COMMIT");
        paymentLockOpen = false;
        paymentLockClient.release();
        paymentLockClient = null;

        // One request should wait on property, the other on payment.
        await waitForActivity(
            "One request waiting on property and the other on payment",
            (rows) => {
                const waitingForPayment = rows.some(
                    (row) =>
                        row.query.includes("FROM payments") &&
                        row.query.includes("FOR UPDATE")
                );

                const waitingForProperty = rows.some(
                    (row) =>
                        row.query.includes("FROM properties") &&
                        row.query.includes("FOR SHARE")
                );

                return waitingForPayment && waitingForProperty;
            }
        );

        // Release property lock.
        console.log("\nReleasing property lock.");

        await propertyLockClient.query("COMMIT");
        propertyLockOpen = false;
        propertyLockClient.release();
        propertyLockClient = null;

        const [resultA, resultB] = await Promise.all([
            requestA,
            requestB,
        ]);

        console.log("\nREQUEST RESULTS");
        console.log("---------------");

        console.log(
            "Landlord request:",
            resultA.success ? "SUCCESS" : "REJECTED"
        );

        console.log(
            "Manager request:",
            resultB.success ? "SUCCESS" : "REJECTED"
        );

        if (!resultA.success) {
            console.log(
                "Landlord error:",
                resultA.error.message,
                "Status:",
                resultA.error.statusCode
            );
        }

        if (!resultB.success) {
            console.log(
                "Manager error:",
                resultB.error.message,
                "Status:",
                resultB.error.statusCode
            );
        }

        const successCount =
            Number(resultA.success) + Number(resultB.success);

        const failureCount =
            Number(!resultA.success) + Number(!resultB.success);

        if (successCount !== 1 || failureCount !== 1) {
            throw new Error(
                `Expected one success and one rejection. Got ${successCount} successes and ${failureCount} failures.`
            );
        }

        const rejectedResult = resultA.success ? resultB : resultA;

        if (rejectedResult.error.statusCode !== 409) {
            throw new Error(
                `Expected HTTP 409. Got ${rejectedResult.error.statusCode}.`
            );
        }

        // Verify final payment.
        const paymentCheck = await testPool.query(
            `
            SELECT
                id,
                amount,
                status,
                confirmed_by,
                confirmed_at,
                confirmation_source
            FROM payments
            WHERE id = $1
            `,
            [records.paymentId]
        );

        const payment = paymentCheck.rows[0];

        if (!payment || payment.status !== "confirmed") {
            throw new Error("Payment was not confirmed correctly.");
        }

        if (!payment.confirmed_by || !payment.confirmed_at) {
            throw new Error("Payment confirmation details are missing.");
        }

        // Verify exactly one allocation.
        const allocationCheck = await testPool.query(
            `
            SELECT
                COUNT(*)::int AS allocation_count,
                COALESCE(SUM(amount_allocated), 0)::numeric AS total_allocated
            FROM payment_allocations
            WHERE payment_id = $1
            `,
            [records.paymentId]
        );

        const allocationCount =
            allocationCheck.rows[0].allocation_count;

        const totalAllocated =
            Number(allocationCheck.rows[0].total_allocated);

        if (allocationCount !== 1) {
            throw new Error(
                `Expected one allocation. Found ${allocationCount}.`
            );
        }

        if (totalAllocated !== 6000) {
            throw new Error(
                `Expected KSh 6,000 allocated. Found KSh ${totalAllocated}.`
            );
        }

        // Verify no overpayment credit.
        const creditCheck = await testPool.query(
            `
            SELECT COUNT(*)::int AS credit_count
            FROM tenant_credit_ledger
            WHERE payment_id = $1
              AND transaction_type = 'overpayment'
            `,
            [records.paymentId]
        );

        const creditCount = creditCheck.rows[0].credit_count;

        if (creditCount !== 0) {
            throw new Error(
                `Expected no overpayment credit. Found ${creditCount}.`
            );
        }

        console.log("\nFINAL DATABASE VERIFICATION");
        console.log("----------------------------");
        console.log("Payment status:", payment.status);
        console.log("Confirmed by:", payment.confirmed_by);
        console.log("Confirmation source:", payment.confirmation_source);
        console.log("Allocation count:", allocationCount);
        console.log("Total allocated: KSh", totalAllocated);
        console.log("Overpayment credits:", creditCount);

        console.log("\nSUCCESS: CONCURRENCY TEST PASSED.");
        console.log("Only one administrator confirmed the payment.");
        console.log("The second request received HTTP 409.");
        console.log("The payment was allocated exactly once.");
        console.log("No duplicate overpayment credit was created.");
        console.log("Test records remain in the isolated database.");

    } finally {
        if (paymentLockClient) {
            if (paymentLockOpen) {
                await paymentLockClient.query("ROLLBACK").catch(() => {});
            }
            paymentLockClient.release();
        }

        if (propertyLockClient) {
            if (propertyLockOpen) {
                await propertyLockClient.query("ROLLBACK").catch(() => {});
            }
            propertyLockClient.release();
        }

        await testPool.end();
        await servicePool.end();
    }
}

runConcurrencyTest().catch((error) => {
    console.error("\nCONCURRENCY TEST FAILED:");
    console.error(error);
    process.exitCode = 1;
});
