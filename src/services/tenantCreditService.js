
function toCents(value) {
    const [wholePart, decimalPart = ""] = String(value).split(".");

    return (
        Number(wholePart) * 100 +
        Number((decimalPart + "00").slice(0, 2))
    );
}

function fromCents(cents) {
    return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/**
 * Apply available overpayment credit to the oldest outstanding
 * rent charges for one tenant-property association.
 *
 * The caller must provide an active PostgreSQL transaction.
 */
async function applyAvailableTenantCreditInTransaction(
    client,
    propertyTenantId,
    createdBy = null
) {
    // 1. Lock the tenant-property association.
    const associationResult = await client.query(
        `
        SELECT id
        FROM property_tenants
        WHERE id = $1
        FOR UPDATE
        `,
        [propertyTenantId]
    );

    if (associationResult.rowCount === 0) {
        const error = new Error(
            "Tenant-property association not found."
        );
        error.statusCode = 404;
        throw error;
    }

    // 2. Find due rent charges and calculate their outstanding balances.
    const chargesResult = await client.query(
        `
        SELECT
            rc.id,
            rc.amount_due,
            rc.due_date,
            rc.period_start,

            (
                SELECT COALESCE(
                    SUM(
                        pa.amount_allocated -
                        COALESCE(
                            (
                                SELECT SUM(pra.amount_reversed)
                                FROM payment_reversal_allocations pra
                                WHERE pra.payment_allocation_id = pa.id
                            ),
                            0
                        )
                    ),
                    0
                )
                FROM payment_allocations pa
                WHERE pa.rent_charge_id = rc.id
                  AND pa.property_tenant_id = rc.property_tenant_id
            ) AS net_payment_allocated,

            (
                SELECT COALESCE(
                    SUM(
                        caa.amount_applied -
                        COALESCE(
                            (
                                SELECT SUM(car.amount_reversed)
                                FROM credit_application_reversals car
                                WHERE car.credit_application_allocation_id = caa.id
                            ),
                            0
                        )
                    ),
                    0
                )
                FROM credit_application_allocations caa
                JOIN tenant_credit_ledger application_entry
                    ON application_entry.id = caa.application_entry_id
                WHERE application_entry.rent_charge_id = rc.id
                  AND caa.property_tenant_id = rc.property_tenant_id
            ) AS net_credit_applied

        FROM rent_charges rc
        WHERE rc.property_tenant_id = $1
          AND rc.due_date <= CURRENT_DATE

        ORDER BY
            rc.due_date ASC,
            rc.period_start ASC,
            rc.created_at ASC

        FOR UPDATE OF rc
        `,
        [propertyTenantId]
    );

    // 3. Find eligible original overpayment credits.
    //
    // Only confirmed and partially reversed payments are eligible.
    // Fully reversed payments must never contribute available credit.
    //
    // Credit removals are recorded against a payment, not an individual
    // source credit entry. We therefore retrieve the total removal for
    // each payment and distribute it across that payment's source
    // credits in FIFO order in step 4.
    const creditsResult = await client.query(
        `
        SELECT
            tc.id,
            tc.amount,
            tc.payment_id,

            (
                SELECT COALESCE(
                    SUM(
                        caa.amount_applied -
                        COALESCE(
                            (
                                SELECT SUM(car.amount_reversed)
                                FROM credit_application_reversals car
                                WHERE car.credit_application_allocation_id = caa.id
                            ),
                            0
                        )
                    ),
                    0
                )
                FROM credit_application_allocations caa
                WHERE caa.source_credit_entry_id = tc.id
            ) AS net_applied,

            (
                SELECT COALESCE(
                    SUM(-reversal_entry.amount),
                    0
                )
                FROM tenant_credit_ledger reversal_entry
                WHERE reversal_entry.property_tenant_id = tc.property_tenant_id
                  AND reversal_entry.payment_id = tc.payment_id
                  AND reversal_entry.transaction_type = 'reversal'
                  AND reversal_entry.amount < 0
                  AND reversal_entry.reversal_id IS NOT NULL
            ) AS payment_credit_removed

        FROM tenant_credit_ledger tc

        JOIN payments p
            ON p.id = tc.payment_id
           AND p.property_tenant_id = tc.property_tenant_id

        WHERE tc.property_tenant_id = $1
          AND tc.transaction_type = 'overpayment'
          AND tc.amount > 0
          AND tc.payment_id IS NOT NULL
          AND p.status IN ('confirmed', 'partially_reversed')

        ORDER BY tc.created_at ASC, tc.id ASC

        FOR UPDATE OF tc
        `,
        [propertyTenantId]
    );

    // 4. Calculate available credit.
    //
    // A payment can have more than one source credit entry.
    // Its total credit removals must only be deducted once.
    // We distribute those removals across its source credits in FIFO order.
    const remainingRemovalByPayment = new Map();

    const credits = creditsResult.rows.map(credit => {
        const originalAmount = toCents(credit.amount);
        const alreadyApplied = toCents(credit.net_applied);

        const creditBeforeRemovals = Math.max(
            0,
            originalAmount - alreadyApplied
        );

        if (!remainingRemovalByPayment.has(credit.payment_id)) {
            remainingRemovalByPayment.set(
                credit.payment_id,
                toCents(credit.payment_credit_removed)
            );
        }

        const remainingPaymentRemoval =
            remainingRemovalByPayment.get(credit.payment_id);

        const creditRemoved = Math.min(
            creditBeforeRemovals,
            remainingPaymentRemoval
        );

        remainingRemovalByPayment.set(
            credit.payment_id,
            Math.max(0, remainingPaymentRemoval - creditRemoved)
        );

        return {
            id: credit.id,
            paymentId: credit.payment_id,
            remaining: Math.max(
                0,
                creditBeforeRemovals - creditRemoved
            )
        };
    });

    let totalCreditApplied = 0;
    const applications = [];

    // 5. Apply the oldest available credit to the oldest outstanding rent.
    for (const charge of chargesResult.rows) {
        const amountDue = toCents(charge.amount_due);

        const alreadyCovered =
            toCents(charge.net_payment_allocated) +
            toCents(charge.net_credit_applied);

        let outstanding = Math.max(
            0,
            amountDue - alreadyCovered
        );

        if (outstanding <= 0) {
            continue;
        }

        for (const credit of credits) {
            if (outstanding <= 0) {
                break;
            }

            if (credit.remaining <= 0) {
                continue;
            }

            const amountToApply = Math.min(
                outstanding,
                credit.remaining
            );

            // 6. Record the negative credit application in the ledger.
            const applicationEntryResult = await client.query(
                `
                INSERT INTO tenant_credit_ledger (
                    property_tenant_id,
                    amount,
                    transaction_type,
                    payment_id,
                    rent_charge_id,
                    description,
                    created_by
                )
                VALUES (
                    $1,
                    $2,
                    'credit_application',
                    $3,
                    $4,
                    $5,
                    $6
                )
                RETURNING *
                `,
                [
                    propertyTenantId,
                    `-${fromCents(amountToApply)}`,
                    credit.paymentId,
                    charge.id,
                    "Available tenant credit automatically applied to outstanding rent.",
                    createdBy
                ]
            );

            const applicationEntry = applicationEntryResult.rows[0];

            // 7. Link the original credit entry to its application.
            const allocationResult = await client.query(
                `
                INSERT INTO credit_application_allocations (
                    property_tenant_id,
                    source_credit_entry_id,
                    application_entry_id,
                    amount_applied,
                    source_payment_id
                )
                VALUES ($1, $2, $3, $4, $5)
                RETURNING *
                `,
                [
                    propertyTenantId,
                    credit.id,
                    applicationEntry.id,
                    fromCents(amountToApply),
                    credit.paymentId
                ]
            );

            applications.push({
                rentChargeId: charge.id,
                sourceCreditEntryId: credit.id,
                applicationEntryId: applicationEntry.id,
                amountApplied: fromCents(amountToApply),
                allocationId: allocationResult.rows[0].id
            });

            // Update the balances in memory.
            credit.remaining -= amountToApply;
            outstanding -= amountToApply;
            totalCreditApplied += amountToApply;
        }
    }

    const totalAvailableCredit = credits.reduce(
        (total, credit) => total + credit.remaining,
        0
    );

    return {
        success: true,
        propertyTenantId,
        totalCreditApplied: fromCents(totalCreditApplied),
        remainingAvailableCredit: fromCents(totalAvailableCredit),
        applications
    };
}

module.exports = {
    applyAvailableTenantCreditInTransaction
};
