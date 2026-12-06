
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const pool = require("./src/config/db");

const {
    applyAvailableTenantCreditInTransaction
} = require("./src/services/tenantCreditService");

const {
    reversePayment
} = require("./src/services/paymentReversalService");

// Existing database identifiers.
const PROPERTY_ID =
    "4ee07852-63ae-45ee-a4b1-bb3afaca9c73";

const PROPERTY_TENANT_ID =
    "543b875b-5113-49b7-8f92-40d15e4d4d45";

const LANDLORD_USER_ID =
    "66f5a35f-d533-4379-8cca-fc4dcd622fa5";

const ACTIVE_LEASE_ID =
    "4ebf4e72-d553-4427-92b5-a3d976d59d18";

const EXISTING_CHARGE_ID =
    "d9d86182-bdb4-4509-b508-b4d4ecab4dca";

const PAYMENT_AMOUNT = 5000.00;
const TEMPORARY_RENT_AMOUNT = 2000.00;

async function runReversalTest() {
    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        console.log("\nStarting applied-credit reversal test...");

        await client.query("BEGIN");
        transactionStarted = true;

        // --------------------------------------------------
        // 1. Verify property ownership and tenant association.
        // --------------------------------------------------

        const ownershipResult = await client.query(
            `
            SELECT
                pt.id,
                pt.property_id,
                pt.tenant_id,
                pr.landlord_id,
                lp.user_id
            FROM property_tenants pt
            JOIN properties pr
                ON pr.id = pt.property_id
            JOIN landlord_profiles lp
                ON lp.id = pr.landlord_id
            WHERE pt.id = $1
            FOR UPDATE OF pt
            `,
            [PROPERTY_TENANT_ID]
        );

        assert.equal(
            ownershipResult.rowCount,
            1,
            "Tenant association was not found."
        );

        const association = ownershipResult.rows[0];

        assert.equal(
            association.property_id,
            PROPERTY_ID,
            "Unexpected property."
        );

        assert.equal(
            association.user_id,
            LANDLORD_USER_ID,
            "Unexpected landlord."
        );

        // --------------------------------------------------
        // 2. Verify the active lease and grace period.
        // --------------------------------------------------

        const leaseResult = await client.query(
            `
            SELECT
                l.id,
                l.property_tenant_id,
                l.status,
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
            "Could not verify the active lease."
        );

        assert.equal(
            leaseResult.rows[0].status,
            "active",
            "The selected lease is not active."
        );

        const gracePeriodDays =
            leaseResult.rows[0].grace_period_days;

        // --------------------------------------------------
        // 3. Make sure the temporary rent period is unused.
        // --------------------------------------------------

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
            "Temporary rent period already exists."
        );

        // --------------------------------------------------
        // 4. Create a temporary rent charge of KSh 2,000.
        // --------------------------------------------------

        const chargeResult = await client.query(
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
                $2,
                CURRENT_DATE,
                $3,
                $4
            )
            RETURNING id, amount_due
            `,
            [
                ACTIVE_LEASE_ID,
                TEMPORARY_RENT_AMOUNT,
                PROPERTY_TENANT_ID,
                gracePeriodDays
            ]
        );

        const temporaryCharge = chargeResult.rows[0];

        console.log(
            "\nTemporary rent charge:",
            temporaryCharge.id
        );

        // --------------------------------------------------
        // 5. Create a temporary confirmed KSh 5,000 payment.
        // --------------------------------------------------

        const uniqueReference =
            `TEST-APPLIED-CREDIT-${randomUUID()}`;

        const paymentResult = await client.query(
            `
            INSERT INTO payments (
                amount,
                payment_method,
                payment_reference,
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
                $1,
                'cash',
                $2,
                'confirmed',
                $3,
                $4,
                $3,
                NOW(),
                'manual_verification',
                $5,
                $6
            )
            RETURNING id, amount, status
            `,
            [
                PAYMENT_AMOUNT,
                uniqueReference,
                LANDLORD_USER_ID,
                PROPERTY_TENANT_ID,
                PROPERTY_ID,
                association.tenant_id
            ]
        );

        const temporaryPayment = paymentResult.rows[0];

        console.log("\nTemporary payment:");
        console.table([temporaryPayment]);

        // --------------------------------------------------
        // 6. Create KSh 5,000 overpayment credit.
        // --------------------------------------------------

        const creditResult = await client.query(
            `
            INSERT INTO tenant_credit_ledger (
                property_tenant_id,
                amount,
                transaction_type,
                payment_id,
                description,
                created_by,
                created_at
            )
            VALUES (
                $1,
                5000.00,
                'overpayment',
                $2,
                'Temporary applied-credit reversal test',
                $3,
                TIMESTAMPTZ '2000-01-01 00:00:00+00'
            )
            RETURNING id, amount
            `,
            [
                PROPERTY_TENANT_ID,
                temporaryPayment.id,
                LANDLORD_USER_ID
            ]
        );

        const sourceCredit = creditResult.rows[0];

        console.log("\nTemporary source credit:");
        console.table([sourceCredit]);

        // --------------------------------------------------
        // 7. Apply available tenant credit using the REAL
        //    Manageasy credit service.
        // --------------------------------------------------

        const creditApplication =
            await applyAvailableTenantCreditInTransaction(
                client,
                PROPERTY_TENANT_ID,
                LANDLORD_USER_ID
            );

        console.log("\nCredit application result:");
        console.log(
            JSON.stringify(creditApplication, null, 2)
        );

        const temporaryApplications =
            creditApplication.applications.filter(
                application =>
                    application.sourceCreditEntryId ===
                    sourceCredit.id
            );

        assert.equal(
            temporaryApplications.length,
            1,
            "Expected one application from the temporary credit."
        );

        assert.equal(
            temporaryApplications[0].rentChargeId,
            temporaryCharge.id,
            "Temporary credit was applied to the wrong rent charge."
        );

        assert.equal(
            temporaryApplications[0].amountApplied,
            "2000.00",
            "Expected exactly KSh 2,000 to be applied."
        );

        // --------------------------------------------------
        // 8. Reverse the full temporary payment using the
        //    REAL Manageasy payment reversal service.
        // --------------------------------------------------

        const reversal = await reversePayment({
            paymentId: temporaryPayment.id,
            userId: LANDLORD_USER_ID,
            amount: PAYMENT_AMOUNT,
            reason: "Rollback-only applied-credit reversal test",
            externalReference: `TEST-REVERSAL-${randomUUID()}`,
            transactionClient: client
        });

        console.log("\nPayment reversal result:");
        console.log(JSON.stringify(reversal, null, 2));

        assert.equal(
            reversal.success,
            true,
            "Payment reversal did not succeed."
        );

        assert.equal(
            reversal.payment_status,
            "reversed",
            "Payment was not fully reversed."
        );

        // --------------------------------------------------
        // 9. Verify unused credit removal.
        // --------------------------------------------------

        const unusedRemoval =
            reversal.reconciliation.credit_removals.find(
                item => item.type === "unused_credit"
            );

        assert.ok(
            unusedRemoval,
            "Unused credit removal was not recorded."
        );

        assert.equal(
            unusedRemoval.amount,
            "3000.00",
            "Expected KSh 3,000 unused credit to be removed."
        );

        // --------------------------------------------------
        // 10. Verify applied credit reversal.
        // --------------------------------------------------

        assert.equal(
            reversal.reconciliation
                .credit_application_reversals.length,
            1,
            "Expected one credit application reversal."
        );

        assert.equal(
            reversal.reconciliation
                .credit_application_reversals[0]
                .amount_reversed,
            "2000.00",
            "Expected KSh 2,000 applied credit to be reversed."
        );

        const restoredCredit =
            reversal.reconciliation.credit_removals.find(
                item => item.type === "restored_credit"
            );

        assert.ok(
            restoredCredit,
            "Restored credit removal was not recorded."
        );

        assert.equal(
            restoredCredit.amount,
            "2000.00",
            "Expected KSh 2,000 restored credit to be removed."
        );

        assert.equal(
            reversal.reconciliation
                .direct_allocation_reversals.length,
            0,
            "Unexpected direct payment allocation reversal."
        );

        // --------------------------------------------------
        // 11. Verify the saved payment status.
        // --------------------------------------------------

        const savedPayment = await client.query(
            `
            SELECT status
            FROM payments
            WHERE id = $1
            `,
            [temporaryPayment.id]
        );

        assert.equal(
            savedPayment.rows[0].status,
            "reversed",
            "Database payment status was not updated."
        );

        // --------------------------------------------------
        // 12. Verify the saved credit application reversal.
        //     The reversal is linked through its allocation.
        // --------------------------------------------------

        const savedApplicationReversal =
            await client.query(
                `
                SELECT
                    COUNT(car.*) AS reversal_count,
                    COALESCE(
                        SUM(car.amount_reversed),
                        0
                    ) AS total_reversed
                FROM credit_application_allocations caa
                JOIN credit_application_reversals car
                    ON car.credit_application_allocation_id =
                       caa.id
                WHERE caa.source_credit_entry_id = $1
                  AND caa.source_payment_id = $2
                `,
                [
                    sourceCredit.id,
                    temporaryPayment.id
                ]
            );

        assert.equal(
            Number(
                savedApplicationReversal.rows[0].reversal_count
            ),
            1,
            "Expected one saved credit application reversal."
        );

        assert.equal(
            Number(
                savedApplicationReversal.rows[0].total_reversed
            ),
            2000,
            "Saved application reversal amount is incorrect."
        );

        // --------------------------------------------------
        // 13. Verify the temporary rent charge's net credit.
        // --------------------------------------------------

        const rentBalanceResult = await client.query(
            `
            SELECT
                rc.amount_due,
                COALESCE(
                    SUM(
                        caa.amount_applied -
                        COALESCE(car.total_reversed, 0)
                    ),
                    0
                ) AS net_credit_applied
            FROM rent_charges rc
            LEFT JOIN tenant_credit_ledger app
                ON app.rent_charge_id = rc.id
               AND app.transaction_type = 'credit_application'
            LEFT JOIN credit_application_allocations caa
                ON caa.application_entry_id = app.id
            LEFT JOIN LATERAL (
                SELECT SUM(amount_reversed) AS total_reversed
                FROM credit_application_reversals
                WHERE credit_application_allocation_id = caa.id
            ) car ON TRUE
            WHERE rc.id = $1
            GROUP BY rc.id
            `,
            [temporaryCharge.id]
        );

        assert.equal(
            rentBalanceResult.rowCount,
            1,
            "Temporary rent charge could not be verified."
        );

        const rentBalance = rentBalanceResult.rows[0];

        const outstandingRent =
            Number(rentBalance.amount_due) -
            Number(rentBalance.net_credit_applied);

        assert.equal(
            Number(rentBalance.net_credit_applied),
            0,
            "Temporary rent charge still has net applied credit."
        );

        assert.equal(
            outstandingRent,
            2000,
            "Rent balance was not restored to KSh 2,000."
        );

        console.log("\nVerified rent balance:");

        console.table([{
            amount_due: rentBalance.amount_due,
            net_credit_applied:
                rentBalance.net_credit_applied,
            outstanding_rent: outstandingRent
        }]);

        // --------------------------------------------------
        // 14. Verify the temporary payment's available credit.
        // --------------------------------------------------

        const creditBalanceResult = await client.query(
            `
            SELECT
                source.amount AS original_credit,

                COALESCE(
                    (
                        SELECT SUM(caa.amount_applied)
                        FROM credit_application_allocations caa
                        WHERE caa.source_credit_entry_id = source.id
                    ),
                    0
                ) AS total_applied,

                COALESCE(
                    (
                        SELECT SUM(car.amount_reversed)
                        FROM credit_application_allocations caa
                        JOIN credit_application_reversals car
                            ON car.credit_application_allocation_id =
                               caa.id
                        WHERE caa.source_credit_entry_id = source.id
                    ),
                    0
                ) AS total_application_reversed,

                COALESCE(
                    (
                        SELECT SUM(-ledger.amount)
                        FROM tenant_credit_ledger ledger
                        WHERE ledger.payment_id = source.payment_id
                          AND ledger.property_tenant_id =
                              source.property_tenant_id
                          AND ledger.transaction_type = 'reversal'
                          AND ledger.amount < 0
                    ),
                    0
                ) AS total_credit_removed

            FROM tenant_credit_ledger source
            WHERE source.id = $1
              AND source.payment_id = $2
              AND source.transaction_type = 'overpayment'
            `,
            [
                sourceCredit.id,
                temporaryPayment.id
            ]
        );

        assert.equal(
            creditBalanceResult.rowCount,
            1,
            "Could not find the temporary source credit."
        );

        const creditBalance = creditBalanceResult.rows[0];

        const originalCredit =
            Number(creditBalance.original_credit);

        const totalApplied =
            Number(creditBalance.total_applied);

        const totalApplicationReversed =
            Number(creditBalance.total_application_reversed);

        const totalCreditRemoved =
            Number(creditBalance.total_credit_removed);

        const netApplied =
            totalApplied - totalApplicationReversed;

        const availableCredit =
            originalCredit - netApplied - totalCreditRemoved;

        assert.equal(
            availableCredit,
            0,
            "Temporary payment still has available credit."
        );

        assert.equal(
            totalCreditRemoved,
            5000,
            "Expected all KSh 5,000 of credit to be removed."
        );

        console.log("\nVerified temporary credit balance:");

        console.table([{
            original_credit: originalCredit.toFixed(2),
            total_applied: totalApplied.toFixed(2),
            application_reversed:
                totalApplicationReversed.toFixed(2),
            net_applied: netApplied.toFixed(2),
            credit_removed: totalCreditRemoved.toFixed(2),
            available_credit: availableCredit.toFixed(2)
        }]);

        // --------------------------------------------------
        // 15. Test passed.
        // --------------------------------------------------

        console.log("\nAPPLIED-CREDIT REVERSAL TEST PASSED.");

        console.log("Payment reversed: KSh 5,000.00");
        console.log("Unused credit removed: KSh 3,000.00");
        console.log("Applied credit reversed: KSh 2,000.00");
        console.log("Restored credit removed: KSh 2,000.00");
        console.log("Rent balance restored: KSh 2,000.00");
        console.log("Available credit from test payment: KSh 0.00");

    } catch (error) {
        console.error("\nAPPLIED-CREDIT REVERSAL TEST FAILED:");
        console.error(error);

        process.exitCode = 1;

    } finally {
        // Never commit this test.
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");

                console.log(
                    "\nROLLBACK completed. All test changes were discarded."
                );
            } catch (rollbackError) {
                console.error(
                    "\nCRITICAL: ROLLBACK failed:",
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

runReversalTest();
