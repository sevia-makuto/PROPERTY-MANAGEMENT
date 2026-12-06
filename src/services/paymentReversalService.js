
const pool = require("../config/db");

// Convert a database monetary value into integer cents.
function toCents(value) {
    return Math.round(Number(value) * 100);
}

// Convert integer cents into a database-safe decimal string.
function fromCents(cents) {
    return (cents / 100).toFixed(2);
}

function createError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

/**
 * Reverse a confirmed payment.
 *
 * Reversal order:
 * 1. Reverse direct payment allocations.
 * 2. Remove unused overpayment credit.
 * 3. Reverse previously applied credit when necessary.
 * 4. Remove the credit restored by step 3.
 *
 * Transaction behavior:
 * - Without a supplied client, this function manages its transaction.
 * - With a supplied client, the caller manages its transaction.
 */
async function reversePayment({
    paymentId,
    userId,
    amount,
    reason,
    externalReference = null,
    transactionClient = null,
}) {
    if (!paymentId || !userId) {
        throw createError("Payment ID and user ID are required.");
    }

    if (!Number.isFinite(amount) || amount <= 0) {
        throw createError("Reversal amount must be greater than zero.");
    }

    if (typeof reason !== "string" || !reason.trim()) {
        throw createError("A reversal reason is required.");
    }

    if (reason.trim().length > 1000) {
        throw createError("Reversal reason cannot exceed 1000 characters.");
    }

    if (
        externalReference !== null &&
        (typeof externalReference !== "string" ||
            externalReference.trim().length > 150)
    ) {
        throw createError(
            "External reference cannot exceed 150 characters."
        );
    }

    const requestedCents = toCents(amount);

    if (requestedCents <= 0) {
        throw createError("Reversal amount must be at least KSh 0.01.");
    }

    // Use the supplied transaction client when available.
    const client = transactionClient || await pool.connect();

    // Only manage the transaction when this service owns the client.
    const ownsTransaction = !transactionClient;

    try {
        if (ownsTransaction) {
            await client.query("BEGIN");
        }

        // 1. Confirm that the requesting user is a landlord.
        const landlordResult = await client.query(
            `
            SELECT id
            FROM landlord_profiles
            WHERE user_id = $1
            FOR SHARE
            `,
            [userId]
        );

        if (landlordResult.rowCount === 0) {
            throw createError(
                "Only a landlord can reverse a payment.",
                403
            );
        }

        const landlordId = landlordResult.rows[0].id;

        // 2. Lock the payment and verify property ownership.
        const paymentResult = await client.query(
            `
            SELECT
                p.id,
                p.amount,
                p.status,
                p.property_id,
                p.property_tenant_id,
                pr.landlord_id
            FROM payments p
            JOIN properties pr
                ON pr.id = p.property_id
            WHERE p.id = $1
            FOR UPDATE OF p
            `,
            [paymentId]
        );

        if (paymentResult.rowCount === 0) {
            throw createError("Payment not found.", 404);
        }

        const payment = paymentResult.rows[0];

        if (payment.landlord_id !== landlordId) {
            throw createError(
                "You are not authorized to reverse this payment.",
                403
            );
        }

        // 2.1 Lock the tenant-property association.
        const associationResult = await client.query(
            `
            SELECT id
            FROM property_tenants
            WHERE id = $1
            FOR UPDATE
            `,
            [payment.property_tenant_id]
        );

        if (associationResult.rowCount === 0) {
            throw createError(
                "Tenant-property association not found.",
                404
            );
        }

        // 3. Prevent reuse of an external reference.
        if (externalReference && externalReference.trim()) {
            const duplicateReferenceResult = await client.query(
                `
                SELECT id
                FROM payment_reversals
                WHERE payment_id = $1
                  AND external_reference = $2
                LIMIT 1
                `,
                [paymentId, externalReference.trim()]
            );

            if (duplicateReferenceResult.rowCount > 0) {
                throw createError(
                    "This external reference has already been used for a reversal on this payment.",
                    409
                );
            }
        }

        if (
            !["confirmed", "partially_reversed"].includes(
                payment.status
            )
        ) {
            throw createError(
                "Only confirmed or partially reversed payments can be reversed.",
                409
            );
        }

        const paymentCents = toCents(payment.amount);

        // 4. Calculate how much has already been reversed.
        const previousReversalsResult = await client.query(
            `
            SELECT COALESCE(SUM(amount), 0) AS total_reversed
            FROM payment_reversals
            WHERE payment_id = $1
            `,
            [paymentId]
        );

        const previouslyReversedCents = toCents(
            previousReversalsResult.rows[0].total_reversed
        );

        const remainingReversibleCents =
            paymentCents - previouslyReversedCents;

        if (remainingReversibleCents <= 0) {
            throw createError(
                "This payment has already been fully reversed.",
                409
            );
        }

        if (requestedCents > remainingReversibleCents) {
            throw createError(
                `Reversal exceeds the remaining reversible amount of KSh ${fromCents(remainingReversibleCents)}.`,
                409
            );
        }

        // 5. Lock direct payment allocations and calculate
        //    the amount that has not already been reversed.
        const allocationsResult = await client.query(
            `
            SELECT
                pa.id AS allocation_id,
                pa.amount_allocated,
                rc.due_date,
                COALESCE(
                    (
                        SELECT SUM(pra.amount_reversed)
                        FROM payment_reversal_allocations pra
                        WHERE pra.payment_allocation_id = pa.id
                    ),
                    0
                ) AS previously_reversed
            FROM payment_allocations pa
            JOIN rent_charges rc
                ON rc.id = pa.rent_charge_id
            WHERE pa.payment_id = $1
            ORDER BY rc.due_date ASC, pa.created_at ASC
            FOR UPDATE OF pa
            `,
            [paymentId]
        );

        const allocations = allocationsResult.rows.map((row) => ({
            allocationId: row.allocation_id,
            remainingCents:
                toCents(row.amount_allocated) -
                toCents(row.previously_reversed),
        }));

        // 6. Lock the original overpayment credit entries.
        const creditEntriesResult = await client.query(
            `
            SELECT id, amount
            FROM tenant_credit_ledger
            WHERE payment_id = $1
              AND property_tenant_id = $2
              AND transaction_type = 'overpayment'
              AND amount > 0
            ORDER BY created_at ASC
            FOR UPDATE
            `,
            [paymentId, payment.property_tenant_id]
        );

        const creditEntries = creditEntriesResult.rows;

        const sourceCreditIds = creditEntries.map((entry) => entry.id);

        let applications = [];
        let totalSourceCreditCents = 0;
        let totalNetAppliedCents = 0;
        let totalCreditRemovedCents = 0;

        for (const entry of creditEntries) {
            totalSourceCreditCents += toCents(entry.amount);
        }

        if (sourceCreditIds.length > 0) {
            // 7. Lock credit applications and calculate their
            //    remaining amounts after previous reversals.
            const applicationsResult = await client.query(
                `
                SELECT
                    ca.id,
                    ca.source_credit_entry_id,
                    ca.amount_applied,
                    app.rent_charge_id,
                    COALESCE(
                        (
                            SELECT SUM(car.amount_reversed)
                            FROM credit_application_reversals car
                            WHERE car.credit_application_allocation_id = ca.id
                              AND car.property_tenant_id = ca.property_tenant_id
                        ),
                        0
                    ) AS previously_reversed
                FROM credit_application_allocations ca
                JOIN tenant_credit_ledger app
                    ON app.id = ca.application_entry_id
                WHERE ca.source_credit_entry_id = ANY($1::uuid[])
                  AND ca.property_tenant_id = $2
                  AND ca.source_payment_id = $3
                ORDER BY ca.created_at ASC
                FOR UPDATE OF ca
                `,
                [
                    sourceCreditIds,
                    payment.property_tenant_id,
                    paymentId,
                ]
            );

            applications = applicationsResult.rows.map((row) => {
                const remainingCents =
                    toCents(row.amount_applied) -
                    toCents(row.previously_reversed);

                totalNetAppliedCents += remainingCents;

                return {
                    id: row.id,
                    sourceCreditEntryId: row.source_credit_entry_id,
                    rentChargeId: row.rent_charge_id,
                    remainingCents,
                };
            });

            // 8. Calculate credit already removed by previous
            //    payment reversals.
            const removedCreditResult = await client.query(
                `
                SELECT COALESCE(SUM(-amount), 0) AS total_removed
                FROM tenant_credit_ledger
                WHERE payment_id = $1
                  AND property_tenant_id = $2
                  AND transaction_type = 'reversal'
                  AND reversal_id IS NOT NULL
                  AND amount < 0
                `,
                [paymentId, payment.property_tenant_id]
            );

            totalCreditRemovedCents = toCents(
                removedCreditResult.rows[0].total_removed
            );
        }

        // Credit still available from this payment.
        const availableCreditCents = Math.max(
            totalSourceCreditCents -
                totalNetAppliedCents -
                totalCreditRemovedCents,
            0
        );

        // 9. Insert the main reversal record.
        const reversalResult = await client.query(
            `
            INSERT INTO payment_reversals (
                payment_id,
                amount,
                reason,
                reversed_by,
                external_reference
            )
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id, payment_id, amount, reason,
                      reversed_by, external_reference, created_at
            `,
            [
                paymentId,
                fromCents(requestedCents),
                reason.trim(),
                userId,
                externalReference
                    ? externalReference.trim()
                    : null,
            ]
        );

        const reversal = reversalResult.rows[0];
        const reversalId = reversal.id;

        let remainingToReverse = requestedCents;

        const directAllocationReversals = [];
        const creditRemovals = [];
        const creditApplicationReversals = [];

        // 10. Reverse direct payment allocations first.
        for (const allocation of allocations) {
            if (remainingToReverse <= 0) {
                break;
            }

            if (allocation.remainingCents <= 0) {
                continue;
            }

            const amountToReverse = Math.min(
                remainingToReverse,
                allocation.remainingCents
            );

            await client.query(
                `
                INSERT INTO payment_reversal_allocations (
                    reversal_id,
                    payment_allocation_id,
                    amount_reversed,
                    payment_id
                )
                VALUES ($1, $2, $3, $4)
                `,
                [
                    reversalId,
                    allocation.allocationId,
                    fromCents(amountToReverse),
                    paymentId,
                ]
            );

            directAllocationReversals.push({
                payment_allocation_id: allocation.allocationId,
                amount_reversed: fromCents(amountToReverse),
            });

            remainingToReverse -= amountToReverse;
        }

        // 11. Remove unused credit before reversing credit
        //     that has already been applied to rent.
        const unusedCreditToRemove = Math.min(
            remainingToReverse,
            availableCreditCents
        );

        if (unusedCreditToRemove > 0) {
            await client.query(
                `
                INSERT INTO tenant_credit_ledger (
                    property_tenant_id,
                    amount,
                    transaction_type,
                    payment_id,
                    description,
                    created_by,
                    reversal_id
                )
                VALUES ($1, $2, 'reversal', $3, $4, $5, $6)
                `,
                [
                    payment.property_tenant_id,
                    fromCents(-unusedCreditToRemove),
                    paymentId,
                    `Unused tenant credit removed for payment reversal ${reversalId}`,
                    userId,
                    reversalId,
                ]
            );

            creditRemovals.push({
                type: "unused_credit",
                amount: fromCents(unusedCreditToRemove),
            });

            remainingToReverse -= unusedCreditToRemove;
        }

        // 12. Reverse previously applied credit if necessary.
        for (const application of applications) {
            if (remainingToReverse <= 0) {
                break;
            }

            if (application.remainingCents <= 0) {
                continue;
            }

            const amountToReverse = Math.min(
                remainingToReverse,
                application.remainingCents
            );

            // Restore the credit application.
            const restorationResult = await client.query(
                `
                INSERT INTO tenant_credit_ledger (
                    property_tenant_id,
                    amount,
                    transaction_type,
                    payment_id,
                    rent_charge_id,
                    description,
                    created_by,
                    reversal_id
                )
                VALUES ($1, $2, 'reversal', $3, $4, $5, $6, $7)
                RETURNING id
                `,
                [
                    payment.property_tenant_id,
                    fromCents(amountToReverse),
                    paymentId,
                    application.rentChargeId,
                    `Credit application restored for payment reversal ${reversalId}`,
                    userId,
                    reversalId,
                ]
            );

            const restorationEntryId =
                restorationResult.rows[0].id;

            // Record the reversal against the original application.
            await client.query(
                `
                INSERT INTO credit_application_reversals (
                    property_tenant_id,
                    credit_application_allocation_id,
                    payment_reversal_id,
                    payment_id,
                    amount_reversed,
                    source_credit_entry_id,
                    reversal_entry_id
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                `,
                [
                    payment.property_tenant_id,
                    application.id,
                    reversalId,
                    paymentId,
                    fromCents(amountToReverse),
                    application.sourceCreditEntryId,
                    restorationEntryId,
                ]
            );

            // Remove the restored credit so it cannot be spent again.
            await client.query(
                `
                INSERT INTO tenant_credit_ledger (
                    property_tenant_id,
                    amount,
                    transaction_type,
                    payment_id,
                    description,
                    created_by,
                    reversal_id
                )
                VALUES ($1, $2, 'reversal', $3, $4, $5, $6)
                `,
                [
                    payment.property_tenant_id,
                    fromCents(-amountToReverse),
                    paymentId,
                    `Restored credit removed for payment reversal ${reversalId}`,
                    userId,
                    reversalId,
                ]
            );

            creditApplicationReversals.push({
                credit_application_allocation_id: application.id,
                amount_reversed: fromCents(amountToReverse),
            });

            creditRemovals.push({
                type: "restored_credit",
                amount: fromCents(amountToReverse),
            });

            remainingToReverse -= amountToReverse;
        }

        // 13. Every shilling in the requested reversal must
        //     be accounted for.
        if (remainingToReverse !== 0) {
            throw createError(
                "The reversal could not be fully reconciled against the payment's allocations and credit.",
                409
            );
        }

        // 14. Update payment status based on cumulative reversals.
        const totalReversedAfterThis =
            previouslyReversedCents + requestedCents;

        const newPaymentStatus =
            totalReversedAfterThis >= paymentCents
                ? "reversed"
                : "partially_reversed";

        await client.query(
            `
            UPDATE payments
            SET status = $1
            WHERE id = $2
            `,
            [newPaymentStatus, paymentId]
        );

        if (ownsTransaction) {
            await client.query("COMMIT");
        }

        return {
            success: true,
            message: "Payment reversal completed successfully.",
            reversal,
            payment_status: newPaymentStatus,
            reconciliation: {
                requested_amount: fromCents(requestedCents),
                direct_allocation_reversals:
                    directAllocationReversals,
                credit_removals: creditRemovals,
                credit_application_reversals:
                    creditApplicationReversals,
                total_reversed: fromCents(requestedCents),
            },
        };
    } catch (error) {
        if (ownsTransaction) {
            await client.query("ROLLBACK");
        }

        throw error;
    } finally {
        if (ownsTransaction) {
            client.release();
        }
    }
}

module.exports = {
    reversePayment,
};
