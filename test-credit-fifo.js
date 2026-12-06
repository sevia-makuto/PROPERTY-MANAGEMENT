
const assert = require("node:assert/strict");

const pool = require("./src/config/db");

const {
    applyAvailableTenantCreditInTransaction
} = require("./src/services/tenantCreditService");

const PROPERTY_TENANT_ID =
    "543b875b-5113-49b7-8f92-40d15e4d4d45";

const ACTIVE_LEASE_ID =
    "4ebf4e72-d553-4427-92b5-a3d976d59d18";

const EXISTING_CHARGE_ID =
    "d9d86182-bdb4-4509-b508-b4d4ecab4dca";

const EXPECTED_APPLICATIONS = [
    {
        sourceCreditEntryId:
            "21a9c1c6-e7c3-4cc4-a4b0-aba1c26ff8bc",
        amountApplied: "1800.00"
    },
    {
        sourceCreditEntryId:
            "fa38afd1-e9d1-4338-ad09-9f5080d613d8",
        amountApplied: "3000.00"
    }
];

async function runFifoTest() {
    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        console.log("\nStarting FIFO test transaction...");

        await client.query("BEGIN");
        transactionStarted = true;

        // 1. Lock the tenant association.
        await client.query(
            `
            SELECT id
            FROM property_tenants
            WHERE id = $1
            FOR UPDATE
            `,
            [PROPERTY_TENANT_ID]
        );

        // 2. Verify the existing lease and obtain its grace period.
        const leaseResult = await client.query(
            `
            SELECT
                l.id,
                l.property_tenant_id,
                rc.grace_period_days
            FROM leases l
            JOIN rent_charges rc
                ON rc.lease_id = l.id
            WHERE l.id = $1
              AND l.property_tenant_id = $2
              AND rc.id = $3
            LIMIT 1
            `,
            [
                ACTIVE_LEASE_ID,
                PROPERTY_TENANT_ID,
                EXISTING_CHARGE_ID
            ]
        );

        assert.equal(
            leaseResult.rowCount,
            1,
            "Could not verify the test lease."
        );

        const gracePeriodDays =
            leaseResult.rows[0].grace_period_days;

        // 3. Ensure the temporary period does not already exist.
        const duplicatePeriod = await client.query(
            `
            SELECT id
            FROM rent_charges
            WHERE lease_id = $1
              AND period_start = CURRENT_DATE
              AND period_end = CURRENT_DATE + 1
            `,
            [ACTIVE_LEASE_ID]
        );

        assert.equal(
            duplicatePeriod.rowCount,
            0,
            "The temporary rent-charge period already exists."
        );

        // 4. Create a temporary KSh 4,800 rent charge.
        const temporaryChargeResult = await client.query(
            `
            INSERT INTO rent_charges (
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
                CURRENT_DATE,
                CURRENT_DATE + 1,
                4800.00,
                CURRENT_DATE,
                $2,
                $3
            )
            RETURNING id, amount_due
            `,
            [
                ACTIVE_LEASE_ID,
                PROPERTY_TENANT_ID,
                gracePeriodDays
            ]
        );

        const temporaryCharge =
            temporaryChargeResult.rows[0];

        console.log(
            "\nTemporary rent charge:",
            temporaryCharge.id
        );

        // 5. Run the actual Manageasy credit service.
        const result =
            await applyAvailableTenantCreditInTransaction(
                client,
                PROPERTY_TENANT_ID,
                null
            );

        console.log("\nService result:");
        console.log(JSON.stringify(result, null, 2));

        // 6. Verify that exactly the expected credits were applied.
        assert.equal(
            result.totalCreditApplied,
            "4800.00",
            "Unexpected total credit applied."
        );

        assert.equal(
            result.remainingAvailableCredit,
            "0.00",
            "Unexpected remaining available credit."
        );

        assert.equal(
            result.applications.length,
            2,
            "Expected exactly two credit applications."
        );

        for (let i = 0; i < EXPECTED_APPLICATIONS.length; i++) {
            const actual = result.applications[i];
            const expected = EXPECTED_APPLICATIONS[i];

            assert.equal(
                actual.rentChargeId,
                temporaryCharge.id,
                `Application ${i + 1} went to an unexpected rent charge.`
            );

            assert.equal(
                actual.sourceCreditEntryId,
                expected.sourceCreditEntryId,
                `Application ${i + 1} used the wrong credit source.`
            );

            assert.equal(
                actual.amountApplied,
                expected.amountApplied,
                `Application ${i + 1} used the wrong amount.`
            );
        }

        // 7. Verify the actual allocation records in PostgreSQL.
        const allocationIds = result.applications.map(
            application => application.allocationId
        );

        const savedAllocations = await client.query(
            `
            SELECT
                caa.id,
                caa.source_credit_entry_id,
                caa.amount_applied,
                application_entry.rent_charge_id
            FROM credit_application_allocations caa
            JOIN tenant_credit_ledger application_entry
                ON application_entry.id = caa.application_entry_id
            WHERE caa.id = ANY($1::uuid[])
            ORDER BY caa.created_at ASC, caa.id ASC
            `,
            [allocationIds]
        );

        assert.equal(
            savedAllocations.rowCount,
            2,
            "Could not verify both saved allocation records."
        );

        console.log("\nVerified allocation records:");
        console.table(savedAllocations.rows);

        console.log("\nFIFO TEST PASSED.");
        console.log("Older credit applied first: KSh 1,800.00");
        console.log("Newer credit applied second: KSh 3,000.00");
        console.log("Total applied: KSh 4,800.00");

    } catch (error) {
        console.error("\nFIFO TEST FAILED:");
        console.error(error.message);

        process.exitCode = 1;

    } finally {
        // Never commit this test.
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");

                console.log(
                    "\nROLLBACK completed. Test changes were discarded."
                );
            } catch (rollbackError) {
                console.error(
                    "CRITICAL: ROLLBACK failed:",
                    rollbackError.message
                );

                process.exitCode = 1;
            }
        }

        if (client) {
            client.release();
        }

        await pool.end();
    }
}

runFifoTest();
