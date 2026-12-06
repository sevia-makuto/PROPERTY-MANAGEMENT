
const { Pool } = require("pg");
const crypto = require("crypto");
require("dotenv").config();

// Always use the isolated test database.
const TEST_DB = "manageasy_concurrency_test_full";
process.env.DB_NAME = TEST_DB;

const testPool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: TEST_DB,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

// Load the service only after selecting the test database.
const servicePool = require("./src/config/db");

const { recordPayment } = require("./src/services/paymentService");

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
            VALUES
                ($1, $2, $3, 'landlord')
            RETURNING id
            `,
            [
                "Duplicate Reference Test Landlord",
                `duplicate_landlord_${suffix}@manageasy.test`,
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
            VALUES
                ($1, $2, $3, $4, $5)
            RETURNING id
            `,
            [
                landlordProfileId,
                `Duplicate Reference Property ${suffix}`,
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
            VALUES
                ($1, $2, $3, 'tenant')
            RETURNING id
            `,
            [
                "Duplicate Reference Test Tenant",
                `duplicate_tenant_${suffix}@manageasy.test`,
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
            VALUES
                ($1, $2, $3, 'active')
            RETURNING id
            `,
            [propertyId, tenantProfileId, landlordId]
        );

        const propertyTenantId = associationResult.rows[0].id;

        await client.query("COMMIT");

        console.log("\nTEST RECORDS CREATED");
        console.log("--------------------");
        console.log("Database:", TEST_DB);
        console.log("Tenant user ID:", tenantUserId);
        console.log("Tenant profile ID:", tenantProfileId);
        console.log("Property ID:", propertyId);
        console.log("Property-tenant association:", propertyTenantId);

        return {
            tenantUserId,
            propertyTenantId,
        };

    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;

    } finally {
        client.release();
    }
}

async function runDuplicateReferenceTest() {
    try {
        console.log("\nCreating isolated test records...");

        const records = await createTestRecords();

        // A unique reference for this test execution.
        const paymentReference =
            `DUP-MPESA-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

        const paymentData = {
            property_tenant_id: records.propertyTenantId,
            amount: 6000,
            payment_method: "mpesa",
            payment_reference: paymentReference,
        };

        console.log("\nPAYMENT DETAILS");
        console.log("---------------");
        console.log("Amount: KSh 6,000");
        console.log("Method: M-Pesa");
        console.log("Reference:", paymentReference);

        // Both requests attempt to record the same payment reference.
        console.log("\nStarting two simultaneous payment requests...");

        const [resultA, resultB] = await Promise.allSettled([
            recordPayment(paymentData, records.tenantUserId),
            recordPayment(paymentData, records.tenantUserId),
        ]);

        console.log("\nREQUEST RESULTS");
        console.log("---------------");

        console.log(
            "Request A:",
            resultA.status === "fulfilled" ? "SUCCESS" : "REJECTED"
        );

        console.log(
            "Request B:",
            resultB.status === "fulfilled" ? "SUCCESS" : "REJECTED"
        );

        const results = [resultA, resultB];

        const successfulRequests = results.filter(
            (result) => result.status === "fulfilled"
        );

        const rejectedRequests = results.filter(
            (result) => result.status === "rejected"
        );

        if (successfulRequests.length !== 1) {
            throw new Error(
                `Expected exactly one successful request. Found ${successfulRequests.length}.`
            );
        }

        if (rejectedRequests.length !== 1) {
            throw new Error(
                `Expected exactly one rejected request. Found ${rejectedRequests.length}.`
            );
        }

        const duplicateError = rejectedRequests[0].reason;

        if (
            duplicateError.code !== "23505" ||
            duplicateError.constraint !== "payments_payment_reference_key"
        ) {
            throw new Error(
                `Expected PostgreSQL duplicate-reference error 23505. Got: ${duplicateError.message}`
            );
        }

        console.log("\nDUPLICATE REQUEST REJECTION");
        console.log("---------------------------");
        console.log("Error code:", duplicateError.code);
        console.log("Constraint:", duplicateError.constraint);
        console.log("Duplicate reference correctly rejected.");

        // Verify the actual database records.
        const verification = await testPool.query(
            `
            SELECT
                COUNT(*)::int AS payment_count,
                COALESCE(SUM(amount), 0)::numeric AS total_amount
            FROM payments
            WHERE payment_reference = $1
            `,
            [paymentReference]
        );

        const paymentCount = verification.rows[0].payment_count;
        const totalAmount = Number(verification.rows[0].total_amount);

        if (paymentCount !== 1) {
            throw new Error(
                `Expected exactly one payment. Found ${paymentCount}.`
            );
        }

        if (totalAmount !== 6000) {
            throw new Error(
                `Expected KSh 6,000 recorded once. Found KSh ${totalAmount}.`
            );
        }

        const savedPayment = successfulRequests[0].value;

        if (savedPayment.status !== "pending") {
            throw new Error(
                `Expected payment status pending. Found ${savedPayment.status}.`
            );
        }

        console.log("\nFINAL DATABASE VERIFICATION");
        console.log("----------------------------");
        console.log("Payment ID:", savedPayment.id);
        console.log("Payment reference:", paymentReference);
        console.log("Payment count:", paymentCount);
        console.log("Total amount: KSh", totalAmount);
        console.log("Payment status:", savedPayment.status);

        console.log("\nSUCCESS: DUPLICATE REFERENCE TEST PASSED.");
        console.log("Two requests attempted the same payment reference.");
        console.log("Only one payment was recorded.");
        console.log("The duplicate request received PostgreSQL error 23505.");
        console.log("No duplicate payment was created.");
        console.log("Test records remain in the isolated database.");

    } finally {
        await testPool.end();
        await servicePool.end();
    }
}

runDuplicateReferenceTest().catch((error) => {
    console.error("\nDUPLICATE REFERENCE TEST FAILED:");
    console.error(error);
    process.exitCode = 1;
});
