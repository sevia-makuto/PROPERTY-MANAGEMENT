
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

// Test amounts.
const PAYMENT_AMOUNT = 10000.00;
const DIRECT_ALLOCATION_AMOUNT = 2000.00;
const CREDIT_APPLICATION_AMOUNT = 5000.00;
const TEMPORARY_RENT_AMOUNT = 7000.00;
const PARTIAL_REVERSAL_AMOUNT = 8000.00;

async function runPartialReversalTest() {
    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        console.log("\nStarting partial payment reversal test...");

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
        // 2. Verify active lease and grace period.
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
        // 3. Ensure the temporary rent period is unused.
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
        // 4. Create a temporary KSh 7,000 rent charge.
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

        console.log("\nTemporary rent charge:");
        console.table([temporaryCharge]);

        // --------------------------------------------------
        // 5. Create a temporary confirmed KSh 10,000 payment.
        // --------------------------------------------------

        const uniqueReference =
            `TEST-PARTIAL-REVERSAL-${randomUUID()}`;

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
        // 6. Directly allocate KSh 2,000 to the rent charge.
        // --------------------------------------------------

        const directAllocationResult = await client.query(
            `
            INSERT INTO payment_allocations (
                payment_id,
                rent_charge_id,
                amount_allocated,
                property_tenant_id
            )
            VALUES ($1, $2, $3, $4)
            RETURNING id, payment_id, rent_charge_id,
                      amount_allocated
            `,
            [
                temporaryPayment.id,
                temporaryCharge.id,
                DIRECT_ALLOCATION_AMOUNT,
                PROPERTY_TENANT_ID
            ]
        );

        const directAllocation =
            directAllocationResult.rows[0];

        console.log("\nDirect payment allocation:");
        console.table([directAllocation]);

        // --------------------------------------------------
        // 7. Create KSh 8,000 overpayment credit.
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
                8000.00,
                'overpayment',
                $2,
                'Temporary partial-reversal test',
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
        // 8. Apply available tenant credit using the REAL
        //    Manageasy credit service.
        //
        // The rent charge is KSh 7,000.
        // Direct allocation already covers KSh 2,000.
        // Therefore, KSh 5,000 credit should be applied.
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
            "Credit was applied to the wrong rent charge."
        );

        assert.equal(
            Number(temporaryApplications[0].amountApplied),
            CREDIT_APPLICATION_AMOUNT,
            "Expected exactly KSh 5,000 credit to be applied."
        );

        // --------------------------------------------------
        // 9. Partially reverse KSh 8,000 of the payment.
        //
        // Expected order:
        // A. Direct allocation reversal: KSh 2,000.
        // B. Unused credit removal: KSh 3,000.
        // C. Applied credit reversal: KSh 3,000.
        // --------------------------------------------------

        const reversal = await reversePayment({
            paymentId: temporaryPayment.id,
            userId: LANDLORD_USER_ID,
            amount: PARTIAL_REVERSAL_AMOUNT,
            reason: "Rollback-only partial payment reversal test",
            externalReference: `TEST-PARTIAL-${randomUUID()}`,
            transactionClient: client
        });

        console.log("\nPayment reversal result:");
        console.log(JSON.stringify(reversal, null, 2));

        assert.equal(
            reversal.success,
            true,
            "Partial payment reversal did not succeed."
        );

        assert.equal(
            reversal.payment_status,
            "partially_reversed",
            "Payment status should be partially_reversed."
        );

        // --------------------------------------------------
        // 10. Verify unused credit removal: KSh 3,000.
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
            Number(unusedRemoval.amount),
            3000,
            "Expected KSh 3,000 unused credit to be removed."
        );

        // --------------------------------------------------
        // 11. Verify applied credit reversal: KSh 3,000.
        // --------------------------------------------------

        assert.equal(
            reversal.reconciliation
                .credit_application_reversals.length,
            1,
            "Expected one credit application reversal."
        );

        assert.equal(
            Number(
                reversal.reconciliation
                    .credit_application_reversals[0]
                    .amount_reversed
            ),
            3000,
            "Expected KSh 3,000 applied credit to be reversed."
        );

        // The restored KSh 3,000 must also be removed.
        const restoredCredit =
            reversal.reconciliation.credit_removals.find(
                item => item.type === "restored_credit"
            );

        assert.ok(
            restoredCredit,
            "Restored credit removal was not recorded."
        );

        assert.equal(
            Number(restoredCredit.amount),
            3000,
            "Expected KSh 3,000 restored credit to be removed."
        );

        // --------------------------------------------------
        // 12. Verify saved payment status and reversal amount.
        // --------------------------------------------------

        const savedPaymentResult = await client.query(
            `
            SELECT
                p.status,
                p.amount,
                COALESCE(SUM(pr.amount), 0) AS total_reversed
            FROM payments p
            LEFT JOIN payment_reversals pr
                ON pr.payment_id = p.id
            WHERE p.id = $1
            GROUP BY p.id
            `,
            [temporaryPayment.id]
        );

        assert.equal(
            savedPaymentResult.rowCount,
            1,
            "Temporary payment could not be found."
        );

        const savedPayment = savedPaymentResult.rows[0];

        assert.equal(
            savedPayment.status,
            "partially_reversed",
            "Saved payment status is incorrect."
        );

        assert.equal(
            Number(savedPayment.total_reversed),
            8000,
            "Expected KSh 8,000 total reversal."
        );

        const remainingPayment =
            Number(savedPayment.amount) -
            Number(savedPayment.total_reversed);

        assert.equal(
            remainingPayment,
            2000,
            "Expected KSh 2,000 of the payment to remain."
        );

        // --------------------------------------------------
        // 13. Verify direct allocation reversal in the database.
        // --------------------------------------------------

        const directReversalResult = await client.query(
            `
            SELECT
                pa.id AS allocation_id,
                pa.amount_allocated,
                COALESCE(
                    SUM(pra.amount_reversed),
                    0
                ) AS amount_reversed
            FROM payment_allocations pa
            LEFT JOIN payment_reversal_allocations pra
                ON pra.payment_allocation_id = pa.id
               AND pra.payment_id = pa.payment_id
            WHERE pa.id = $1
              AND pa.payment_id = $2
            GROUP BY pa.id
            `,
            [
                directAllocation.id,
                temporaryPayment.id
            ]
        );

        assert.equal(
            directReversalResult.rowCount,
            1,
            "Could not find the direct allocation."
        );

        const directReversal =
            directReversalResult.rows[0];

        assert.equal(
            Number(directReversal.amount_allocated),
            2000,
            "Original direct allocation should be KSh 2,000."
        );

        assert.equal(
            Number(directReversal.amount_reversed),
            2000,
            "Expected the entire KSh 2,000 direct allocation to be reversed."
        );

        // --------------------------------------------------
        // 14. Verify saved credit application reversal.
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
            3000,
            "Saved application reversal should total KSh 3,000."
        );

        // --------------------------------------------------
        // 15. Verify the rent charge's final balance.
        //
        // Original rent:       KSh 7,000
        // Direct allocation:  KSh 2,000 (fully reversed)
        // Credit application: KSh 5,000
        // Credit reversed:    KSh 3,000
        //
        // Net credit applied: KSh 2,000
        // Net direct payment: KSh 0
        // Outstanding rent:   KSh 5,000
        // --------------------------------------------------

        const rentBalanceResult = await client.query(
            `
            SELECT
                rc.amount_due,

                COALESCE(
                    (
                        SELECT SUM(pa.amount_allocated)
                        FROM payment_allocations pa
                        WHERE pa.rent_charge_id = rc.id
                    ),
                    0
                ) -
                COALESCE(
                    (
                        SELECT SUM(pra.amount_reversed)
                        FROM payment_allocations pa
                        JOIN payment_reversal_allocations pra
                            ON pra.payment_allocation_id = pa.id
                           AND pra.payment_id = pa.payment_id
                        WHERE pa.rent_charge_id = rc.id
                    ),
                    0
                ) AS net_direct_payment,

                COALESCE(
                    (
                        SELECT SUM(caa.amount_applied)
                        FROM tenant_credit_ledger app
                        JOIN credit_application_allocations caa
                            ON caa.application_entry_id = app.id
                        WHERE app.rent_charge_id = rc.id
                          AND app.transaction_type =
                              'credit_application'
                    ),
                    0
                ) -
                COALESCE(
                    (
                        SELECT SUM(car.amount_reversed)
                        FROM tenant_credit_ledger app
                        JOIN credit_application_allocations caa
                            ON caa.application_entry_id = app.id
                        JOIN credit_application_reversals car
                            ON car.credit_application_allocation_id =
                               caa.id
                        WHERE app.rent_charge_id = rc.id
                          AND app.transaction_type =
                              'credit_application'
                    ),
                    0
                ) AS net_credit_applied

            FROM rent_charges rc
            WHERE rc.id = $1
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
            Number(rentBalance.net_direct_payment) -
            Number(rentBalance.net_credit_applied);

        assert.equal(
            Number(rentBalance.net_direct_payment),
            0,
            "Direct payment allocation should be fully reversed."
        );

        assert.equal(
            Number(rentBalance.net_credit_applied),
            2000,
            "Expected KSh 2,000 net credit to remain applied."
        );

        assert.equal(
            outstandingRent,
            5000,
            "Expected outstanding rent to be KSh 5,000."
        );

        console.log("\nVerified rent balance:");
        console.table([{
            amount_due: rentBalance.amount_due,
            net_direct_payment:
                rentBalance.net_direct_payment,
            net_credit_applied:
                rentBalance.net_credit_applied,
            outstanding_rent: outstandingRent
        }]);

        // --------------------------------------------------
        // 16. Verify remaining credit from the payment.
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
            totalApplied,
            5000,
            "Expected KSh 5,000 total credit application."
        );

        assert.equal(
            totalApplicationReversed,
            3000,
            "Expected KSh 3,000 application reversal."
        );

        assert.equal(
            netApplied,
            2000,
            "Expected KSh 2,000 net applied credit."
        );

        assert.equal(
            totalCreditRemoved,
            6000,
            "Expected KSh 6,000 total credit removal."
        );

        assert.equal(
            availableCredit,
            0,
            "Expected zero available credit."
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
        // 17. Test passed.
        // --------------------------------------------------

        console.log("\nPARTIAL PAYMENT REVERSAL TEST PASSED.");

        console.log("Original payment: KSh 10,000.00");
        console.log("Partial reversal: KSh 8,000.00");
        console.log("Remaining payment: KSh 2,000.00");
        console.log("Direct allocation reversed: KSh 2,000.00");
        console.log("Unused credit removed: KSh 3,000.00");
        console.log("Applied credit reversed: KSh 3,000.00");
        console.log("Restored credit removed: KSh 3,000.00");
        console.log("Net credit still applied: KSh 2,000.00");
        console.log("Outstanding rent: KSh 5,000.00");

    } catch (error) {
        console.error("\nPARTIAL PAYMENT REVERSAL TEST FAILED:");
        console.error(error);

        process.exitCode = 1;

    } finally {
        // This test must NEVER commit.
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

runPartialReversalTest();
