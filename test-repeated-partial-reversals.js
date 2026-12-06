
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

// Original payment and allocation amounts.
const PAYMENT_AMOUNT = 10000.00;
const DIRECT_ALLOCATION_AMOUNT = 2000.00;
const ORIGINAL_CREDIT_AMOUNT = 8000.00;
const CREDIT_APPLICATION_AMOUNT = 5000.00;
const TEMPORARY_RENT_AMOUNT = 7000.00;

// Three separate reversals.
const REVERSALS = [
    {
        amount: 3000.00,
        expectedStatus: "partially_reversed",
        expectedTotalReversed: 3000.00,
        expectedDirectReversed: 2000.00,
        expectedUnusedCreditRemoved: 1000.00,
        expectedApplicationReversed: 0.00,
        expectedRestoredCreditRemoved: 0.00,
        expectedRemainingPayment: 7000.00,
        expectedNetAppliedCredit: 5000.00,
        expectedOutstandingRent: 2000.00
    },
    {
        amount: 2000.00,
        expectedStatus: "partially_reversed",
        expectedTotalReversed: 5000.00,
        expectedDirectReversed: 0.00,
        expectedUnusedCreditRemoved: 2000.00,
        expectedApplicationReversed: 0.00,
        expectedRestoredCreditRemoved: 0.00,
        expectedRemainingPayment: 5000.00,
        expectedNetAppliedCredit: 5000.00,
        expectedOutstandingRent: 2000.00
    },
    {
        amount: 5000.00,
        expectedStatus: "reversed",
        expectedTotalReversed: 10000.00,
        expectedDirectReversed: 0.00,
        expectedUnusedCreditRemoved: 0.00,
        expectedApplicationReversed: 5000.00,
        expectedRestoredCreditRemoved: 5000.00,
        expectedRemainingPayment: 0.00,
        expectedNetAppliedCredit: 0.00,
        expectedOutstandingRent: 7000.00
    }
];

function amountOf(items, type) {
    return items
        .filter(item => item.type === type)
        .reduce(
            (total, item) => total + Number(item.amount),
            0
        );
}

async function verifyPayment(client, paymentId, expected) {
    const result = await client.query(
        `
        SELECT
            p.amount,
            p.status,
            COALESCE(SUM(pr.amount), 0) AS total_reversed
        FROM payments p
        LEFT JOIN payment_reversals pr
            ON pr.payment_id = p.id
        WHERE p.id = $1
        GROUP BY p.id
        `,
        [paymentId]
    );

    assert.equal(result.rowCount, 1);

    const payment = result.rows[0];

    assert.equal(
        payment.status,
        expected.expectedStatus,
        "Payment status is incorrect."
    );

    assert.equal(
        Number(payment.total_reversed),
        expected.expectedTotalReversed,
        "Cumulative reversal amount is incorrect."
    );

    const remaining =
        Number(payment.amount) -
        Number(payment.total_reversed);

    assert.equal(
        remaining,
        expected.expectedRemainingPayment,
        "Remaining payment amount is incorrect."
    );

    return {
        status: payment.status,
        totalReversed: Number(payment.total_reversed),
        remaining
    };
}

async function verifyDirectAllocation(
    client,
    allocationId,
    paymentId,
    expectedAmount
) {
    const result = await client.query(
        `
        SELECT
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
        [allocationId, paymentId]
    );

    assert.equal(
        result.rowCount,
        1,
        "Direct allocation was not found."
    );

    assert.equal(
        Number(result.rows[0].amount_reversed),
        expectedAmount,
        "Direct allocation reversal amount is incorrect."
    );
}

async function verifyRentBalance(
    client,
    chargeId,
    expectedNetCredit,
    expectedOutstanding
) {
    const result = await client.query(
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
        [chargeId]
    );

    assert.equal(
        result.rowCount,
        1,
        "Rent charge was not found."
    );

    const rent = result.rows[0];

    const outstanding =
        Number(rent.amount_due) -
        Number(rent.net_direct_payment) -
        Number(rent.net_credit_applied);

    assert.equal(
        Number(rent.net_direct_payment),
        0,
        "Direct allocation should be fully reversed."
    );

    assert.equal(
        Number(rent.net_credit_applied),
        expectedNetCredit,
        "Net credit applied to rent is incorrect."
    );

    assert.equal(
        outstanding,
        expectedOutstanding,
        "Outstanding rent is incorrect."
    );

    return {
        amountDue: Number(rent.amount_due),
        netDirectPayment: Number(rent.net_direct_payment),
        netCreditApplied: Number(rent.net_credit_applied),
        outstanding
    };
}

async function runRepeatedReversalTest() {
    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        console.log("\nStarting repeated partial reversal test...");

        await client.query("BEGIN");
        transactionStarted = true;

        // --------------------------------------------------
        // 1. Verify ownership and tenant association.
        // --------------------------------------------------

        const ownershipResult = await client.query(
            `
            SELECT
                pt.id,
                pt.property_id,
                pt.tenant_id,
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

        assert.equal(association.property_id, PROPERTY_ID);
        assert.equal(association.user_id, LANDLORD_USER_ID);

        // --------------------------------------------------
        // 2. Verify the active lease.
        // --------------------------------------------------

        const leaseResult = await client.query(
            `
            SELECT
                l.id,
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
            "Could not verify active lease."
        );

        assert.equal(
            leaseResult.rows[0].status,
            "active"
        );

        const gracePeriodDays =
            leaseResult.rows[0].grace_period_days;

        // --------------------------------------------------
        // 3. Ensure temporary rent period is unused.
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
        // 4. Create temporary KSh 7,000 rent charge.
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
        // 5. Create confirmed KSh 10,000 payment.
        // --------------------------------------------------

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
                `TEST-REPEATED-${randomUUID()}`,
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
        // 6. Create KSh 2,000 direct allocation.
        // --------------------------------------------------

        const allocationResult = await client.query(
            `
            INSERT INTO payment_allocations (
                payment_id,
                rent_charge_id,
                amount_allocated,
                property_tenant_id
            )
            VALUES ($1, $2, $3, $4)
            RETURNING id, amount_allocated
            `,
            [
                temporaryPayment.id,
                temporaryCharge.id,
                DIRECT_ALLOCATION_AMOUNT,
                PROPERTY_TENANT_ID
            ]
        );

        const directAllocation = allocationResult.rows[0];

        console.log("\nDirect allocation:");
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
                $2,
                'overpayment',
                $3,
                'Temporary repeated partial reversal test',
                $4,
                TIMESTAMPTZ '2000-01-01 00:00:00+00'
            )
            RETURNING id, amount
            `,
            [
                PROPERTY_TENANT_ID,
                ORIGINAL_CREDIT_AMOUNT,
                temporaryPayment.id,
                LANDLORD_USER_ID
            ]
        );

        const sourceCredit = creditResult.rows[0];

        console.log("\nTemporary source credit:");
        console.table([sourceCredit]);

        // --------------------------------------------------
        // 8. Apply KSh 5,000 credit using the real service.
        // --------------------------------------------------

        const application =
            await applyAvailableTenantCreditInTransaction(
                client,
                PROPERTY_TENANT_ID,
                LANDLORD_USER_ID
            );

        console.log("\nCredit application result:");
        console.log(JSON.stringify(application, null, 2));

        const temporaryApplications =
            application.applications.filter(
                item =>
                    item.sourceCreditEntryId === sourceCredit.id
            );

        assert.equal(
            temporaryApplications.length,
            1,
            "Expected one application from temporary credit."
        );

        assert.equal(
            temporaryApplications[0].rentChargeId,
            temporaryCharge.id
        );

        assert.equal(
            Number(temporaryApplications[0].amountApplied),
            CREDIT_APPLICATION_AMOUNT
        );

        // --------------------------------------------------
        // 9. Perform three separate reversals.
        // --------------------------------------------------

        const reversalResults = [];

        for (let index = 0; index < REVERSALS.length; index++) {
            const expected = REVERSALS[index];

            console.log(
                `\n========== REVERSAL ${index + 1} ==========`
            );

            console.log(
                `Requested reversal: KSh ${expected.amount.toFixed(2)}`
            );

            const reversal = await reversePayment({
                paymentId: temporaryPayment.id,
                userId: LANDLORD_USER_ID,
                amount: expected.amount,
                reason:
                    `Rollback-only repeated reversal test ${index + 1}`,
                externalReference:
                    `TEST-REPEATED-${index + 1}-${randomUUID()}`,
                transactionClient: client
            });

            assert.equal(
                reversal.success,
                true,
                `Reversal ${index + 1} failed.`
            );

            assert.equal(
                reversal.payment_status,
                expected.expectedStatus,
                `Incorrect payment status after reversal ${index + 1}.`
            );

            const reconciliation = reversal.reconciliation;

            assert.equal(
                Number(reconciliation.total_reversed),
                expected.amount,
                "Individual reversal amount is incorrect."
            );

            // Direct allocation reversal for this call.
            const directReversed =
                reconciliation.direct_allocation_reversals.reduce(
                    (total, item) =>
                        total + Number(item.amount_reversed),
                    0
                );

            assert.equal(
                directReversed,
                expected.expectedDirectReversed,
                "Direct allocation reversal is incorrect."
            );

            // Unused credit removed during this call.
            const unusedCreditRemoved =
                amountOf(
                    reconciliation.credit_removals,
                    "unused_credit"
                );

            assert.equal(
                unusedCreditRemoved,
                expected.expectedUnusedCreditRemoved,
                "Unused credit removal is incorrect."
            );

            // Applied credit reversed during this call.
            const applicationReversed =
                reconciliation.credit_application_reversals.reduce(
                    (total, item) =>
                        total + Number(item.amount_reversed),
                    0
                );

            assert.equal(
                applicationReversed,
                expected.expectedApplicationReversed,
                "Applied credit reversal is incorrect."
            );

            // Restored credit removed during this call.
            const restoredCreditRemoved =
                amountOf(
                    reconciliation.credit_removals,
                    "restored_credit"
                );

            assert.equal(
                restoredCreditRemoved,
                expected.expectedRestoredCreditRemoved,
                "Restored credit removal is incorrect."
            );

            // Verify cumulative payment position.
            const paymentState = await verifyPayment(
                client,
                temporaryPayment.id,
                expected
            );

            // Verify direct allocation history.
            await verifyDirectAllocation(
                client,
                directAllocation.id,
                temporaryPayment.id,
                DIRECT_ALLOCATION_AMOUNT
            );

            // Verify rent balance.
            const rentState = await verifyRentBalance(
                client,
                temporaryCharge.id,
                expected.expectedNetAppliedCredit,
                expected.expectedOutstandingRent
            );

            const currentResult = {
                reversalNumber: index + 1,
                reversedThisTime: expected.amount,
                cumulativeReversed: paymentState.totalReversed,
                remainingPayment: paymentState.remaining,
                status: paymentState.status,
                directReversed,
                unusedCreditRemoved,
                applicationReversed,
                restoredCreditRemoved,
                netCreditApplied: rentState.netCreditApplied,
                outstandingRent: rentState.outstanding
            };

            reversalResults.push(currentResult);

            console.log("\nReversal verification:");
            console.table([currentResult]);

            console.log(
                `REVERSAL ${index + 1} PASSED.`
            );
        }

        // --------------------------------------------------
        // 10. Verify cumulative reversal records.
        // --------------------------------------------------

        const cumulativeResult = await client.query(
            `
            SELECT
                COUNT(*) AS reversal_count,
                COALESCE(SUM(amount), 0) AS total_reversed,
                MIN(amount) AS smallest_reversal,
                MAX(amount) AS largest_reversal
            FROM payment_reversals
            WHERE payment_id = $1
            `,
            [temporaryPayment.id]
        );

        assert.equal(
            Number(cumulativeResult.rows[0].reversal_count),
            3,
            "Expected exactly three reversal records."
        );

        assert.equal(
            Number(cumulativeResult.rows[0].total_reversed),
            PAYMENT_AMOUNT,
            "Cumulative reversal records do not equal original payment."
        );

        // --------------------------------------------------
        // 11. Verify final payment status.
        // --------------------------------------------------

        const finalPayment = await verifyPayment(
            client,
            temporaryPayment.id,
            REVERSALS[2]
        );

        assert.equal(
            finalPayment.remaining,
            0,
            "Payment should have no remaining value."
        );

        assert.equal(
            finalPayment.status,
            "reversed",
            "Final payment status should be reversed."
        );

        // --------------------------------------------------
        // 12. Verify final credit accounting.
        // --------------------------------------------------

        const finalCreditResult = await client.query(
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
            finalCreditResult.rowCount,
            1,
            "Temporary source credit was not found."
        );

        const finalCredit = finalCreditResult.rows[0];

        const originalCredit =
            Number(finalCredit.original_credit);

        const totalApplied =
            Number(finalCredit.total_applied);

        const totalApplicationReversed =
            Number(finalCredit.total_application_reversed);

        const totalCreditRemoved =
            Number(finalCredit.total_credit_removed);

        const netApplied =
            totalApplied - totalApplicationReversed;

        const availableCredit =
            originalCredit - netApplied - totalCreditRemoved;

        assert.equal(originalCredit, 8000);
        assert.equal(totalApplied, 5000);
        assert.equal(totalApplicationReversed, 5000);
        assert.equal(netApplied, 0);
        assert.equal(totalCreditRemoved, 8000);
        assert.equal(availableCredit, 0);

        console.log("\nFinal credit verification:");
        console.table([{
            originalCredit,
            totalApplied,
            totalApplicationReversed,
            netApplied,
            totalCreditRemoved,
            availableCredit
        }]);

        // --------------------------------------------------
        // 13. Final rent balance verification.
        // --------------------------------------------------

        const finalRent = await verifyRentBalance(
            client,
            temporaryCharge.id,
            0,
            7000
        );

        console.log("\nFinal rent verification:");
        console.table([finalRent]);

        // --------------------------------------------------
        // 14. All tests passed.
        // --------------------------------------------------

        console.log("\n======================================");
        console.log("REPEATED PARTIAL REVERSAL TEST PASSED");
        console.log("======================================");

        console.log("Original payment: KSh 10,000.00");
        console.log("Number of reversals: 3");
        console.log("Total reversed: KSh 10,000.00");
        console.log("Remaining payment: KSh 0.00");
        console.log("Final payment status: reversed");
        console.log("Final available credit: KSh 0.00");
        console.log("Final outstanding rent: KSh 7,000.00");

    } catch (error) {
        console.error(
            "\nREPEATED PARTIAL REVERSAL TEST FAILED:"
        );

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

runRepeatedReversalTest();
