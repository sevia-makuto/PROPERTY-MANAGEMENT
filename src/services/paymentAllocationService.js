
const pool = require("../config/db");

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

function createError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

/**
 * Performs allocation using an existing transaction.
 * This function does not BEGIN, COMMIT or ROLLBACK.
 */
async function allocateConfirmedPaymentInTransaction(
    client,
    paymentId,
    selectedRentChargeIds = []
) {
    if (
        !Array.isArray(selectedRentChargeIds) ||
        selectedRentChargeIds.some(id => typeof id !== "string")
    ) {
        throw createError("Selected rent charge IDs must be an array of strings.");
    }

    const selectedIds = [...new Set(selectedRentChargeIds)];

    const paymentResult = await client.query(
        `
        SELECT
            id,
            amount,
            status,
            property_tenant_id,
            confirmed_by
        FROM payments
        WHERE id = $1
        FOR UPDATE
        `,
        [paymentId]
    );

    if (paymentResult.rowCount === 0) {
        throw createError("Payment not found.", 404);
    }

    const payment = paymentResult.rows[0];

    if (payment.status !== "confirmed") {
        throw createError("Only confirmed payments can be allocated.");
    }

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
        throw createError("Tenant-property association not found.", 404);
    }

    // Prevent duplicate processing.
    const previousProcessing = await client.query(
        `
        SELECT
            EXISTS (
                SELECT 1
                FROM payment_allocations
                WHERE payment_id = $1
            ) AS has_allocations,

            EXISTS (
                SELECT 1
                FROM tenant_credit_ledger
                WHERE payment_id = $1
                  AND transaction_type = 'overpayment'
            ) AS has_overpayment_credit
        `,
        [paymentId]
    );

    if (
        previousProcessing.rows[0].has_allocations ||
        previousProcessing.rows[0].has_overpayment_credit
    ) {
        throw createError("This payment has already been processed.", 409);
    }

    const paymentAmount = toCents(payment.amount);

    if (!Number.isSafeInteger(paymentAmount) || paymentAmount <= 0) {
        throw createError("Invalid payment amount.");
    }

    // Lock eligible rent charges and calculate their outstanding balances.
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
          AND (
              rc.due_date <= CURRENT_DATE
              OR rc.id = ANY($2::uuid[])
          )
        ORDER BY
            rc.due_date ASC,
            rc.period_start ASC,
            rc.created_at ASC
        FOR UPDATE OF rc
        `,
        [payment.property_tenant_id, selectedIds]
    );

    const returnedIds = new Set(
        chargesResult.rows.map(charge => charge.id)
    );

    for (const selectedId of selectedIds) {
        if (!returnedIds.has(selectedId)) {
            throw createError(
                `Selected rent charge ${selectedId} does not belong to this tenant-property association.`,
                404
            );
        }
    }

    let remainingPayment = paymentAmount;
    let totalAllocated = 0;

    const allocations = [];

    for (const charge of chargesResult.rows) {
        if (remainingPayment <= 0) break;

        const amountDue = toCents(charge.amount_due);

        const alreadyCovered =
            toCents(charge.net_payment_allocated) +
            toCents(charge.net_credit_applied);

        const outstanding = Math.max(0, amountDue - alreadyCovered);

        if (outstanding <= 0) continue;

        const allocationAmount = Math.min(
            remainingPayment,
            outstanding
        );

        const insertResult = await client.query(
            `
            INSERT INTO payment_allocations (
                payment_id,
                rent_charge_id,
                amount_allocated,
                property_tenant_id
            )
            VALUES ($1, $2, $3, $4)
            RETURNING *
            `,
            [
                paymentId,
                charge.id,
                fromCents(allocationAmount),
                payment.property_tenant_id
            ]
        );

        allocations.push(insertResult.rows[0]);

        remainingPayment -= allocationAmount;
        totalAllocated += allocationAmount;
    }

    let creditEntry = null;

    if (remainingPayment > 0) {
        const creditResult = await client.query(
            `
            INSERT INTO tenant_credit_ledger (
                property_tenant_id,
                amount,
                transaction_type,
                payment_id,
                description,
                created_by
            )
            VALUES ($1, $2, 'overpayment', $3, $4, $5)
            RETURNING *
            `,
            [
                payment.property_tenant_id,
                fromCents(remainingPayment),
                paymentId,
                "Unused portion of confirmed payment recorded as tenant credit.",
                payment.confirmed_by
            ]
        );

        creditEntry = creditResult.rows[0];
    }

    return {
        success: true,
        paymentId,
        paymentAmount: fromCents(paymentAmount),
        totalAllocated: fromCents(totalAllocated),
        remainingCredit: fromCents(remainingPayment),
        allocations,
        creditEntry
    };
}

/**
 * Standalone entry point for allocation in its own transaction.
 */
async function allocateConfirmedPayment(
    paymentId,
    selectedRentChargeIds = []
) {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const result = await allocateConfirmedPaymentInTransaction(
            client,
            paymentId,
            selectedRentChargeIds
        );

        await client.query("COMMIT");

        return result;

    } catch (error) {
        await client.query("ROLLBACK");
        throw error;

    } finally {
        client.release();
    }
}

module.exports = {
    allocateConfirmedPayment,
    allocateConfirmedPaymentInTransaction
};
