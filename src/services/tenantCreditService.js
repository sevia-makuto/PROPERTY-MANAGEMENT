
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

    // 3. Find positive overpayment credit entries.
    // Lock them to prevent simultaneous consumption.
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
            ) AS net_applied

        FROM tenant_credit_ledger tc

        WHERE tc.property_tenant_id = $1
          AND tc.transaction_type = 'overpayment'
          AND tc.amount > 0
          AND tc.payment_id IS NOT NULL

        ORDER BY tc.created_at ASC, tc.id ASC

        FOR UPDATE OF tc
        `,
        [propertyTenantId]
    );

    // Track the remaining balance of each source credit entry.
    const credits = creditsResult.rows.map(credit => {
        const originalAmount = toCents(credit.amount);
        const alreadyApplied = toCents(credit.net_applied);

        return {
            id: credit.id,
            paymentId: credit.payment_id,
            remaining: Math.max(
                0,
                originalAmount - alreadyApplied
            )
        };
    });

    let totalCreditApplied = 0;
    const applications = [];

    // 4. Apply the oldest available credit to the oldest outstanding rent.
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

            // 5. Record the negative credit application in the ledger.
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

            // 6. Link the original credit entry to its application.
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
