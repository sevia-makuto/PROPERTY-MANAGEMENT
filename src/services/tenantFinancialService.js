const pool = require("../config/db");

function moneyToCents(value) {
    return Math.round(Number(value || 0) * 100);
}

function centsToMoney(value) {
    return (value / 100).toFixed(2);
}

async function getTenantFinancialSummary(userId) {
    if (!userId) {
        const error = new Error("User ID is required.");
        error.statusCode = 400;
        throw error;
    }

    const tenantResult = await pool.query(
        `SELECT id
         FROM tenant_profiles
         WHERE user_id = $1`,
        [userId]
    );

    if (tenantResult.rowCount === 0) {
        const error = new Error("Tenant profile not found.");
        error.statusCode = 404;
        throw error;
    }

    const tenantProfileId = tenantResult.rows[0].id;

    const result = await pool.query(
        `
        WITH payment_reversals AS (
            SELECT
                payment_allocation_id,
                SUM(amount_reversed) AS amount_reversed
            FROM payment_reversal_allocations
            GROUP BY payment_allocation_id
        ),

        payment_totals AS (
            SELECT
                pa.property_tenant_id,
                SUM(
                    pa.amount_allocated
                    - COALESCE(pr.amount_reversed, 0)
                ) AS total_allocated
            FROM payment_allocations pa
            LEFT JOIN payment_reversals pr
                ON pr.payment_allocation_id = pa.id
            GROUP BY pa.property_tenant_id
        ),

        credit_reversals AS (
            SELECT
                credit_application_allocation_id,
                SUM(amount_reversed) AS amount_reversed
            FROM credit_application_reversals
            GROUP BY credit_application_allocation_id
        ),

        credit_application_totals AS (
            SELECT
                caa.property_tenant_id,
                SUM(
                    caa.amount_applied
                    - COALESCE(cr.amount_reversed, 0)
                ) AS total_credit_applied
            FROM credit_application_allocations caa
            LEFT JOIN credit_reversals cr
                ON cr.credit_application_allocation_id = caa.id
            GROUP BY caa.property_tenant_id
        ),

        charge_totals AS (
            SELECT
                property_tenant_id,
                SUM(amount_due) AS total_rent_charged
            FROM rent_charges
            GROUP BY property_tenant_id
        ),

        credit_balances AS (
            SELECT
                property_tenant_id,
                SUM(amount) AS available_credit
            FROM tenant_credit_ledger
            GROUP BY property_tenant_id
        )

        SELECT
            pt.id AS property_tenant_id,
            pt.status AS tenant_association_status,
            p.id AS property_id,
            p.property_name,
            p.town,
            p.county,

            COALESCE(ct.total_rent_charged, 0)
                AS total_rent_charged,

            COALESCE(pay.total_allocated, 0)
                AS total_payments_allocated,

            COALESCE(cat.total_credit_applied, 0)
                AS total_credit_applied,

            GREATEST(
                COALESCE(ct.total_rent_charged, 0)
                - COALESCE(pay.total_allocated, 0)
                - COALESCE(cat.total_credit_applied, 0),
                0
            ) AS outstanding_rent,

            GREATEST(
                COALESCE(cb.available_credit, 0),
                0
            ) AS available_credit

        FROM property_tenants pt

        JOIN properties p
            ON p.id = pt.property_id

        LEFT JOIN charge_totals ct
            ON ct.property_tenant_id = pt.id

        LEFT JOIN payment_totals pay
            ON pay.property_tenant_id = pt.id

        LEFT JOIN credit_application_totals cat
            ON cat.property_tenant_id = pt.id

        LEFT JOIN credit_balances cb
            ON cb.property_tenant_id = pt.id

        WHERE pt.tenant_id = $1

        ORDER BY p.property_name;
        `,
        [tenantProfileId]
    );

    const properties = result.rows.map((row) => {
        const rentCharged = moneyToCents(row.total_rent_charged);
        const paymentsAllocated = moneyToCents(
            row.total_payments_allocated
        );
        const creditApplied = moneyToCents(
            row.total_credit_applied
        );
        const outstanding = moneyToCents(row.outstanding_rent);
        const availableCredit = moneyToCents(row.available_credit);

        return {
            property_tenant_id: row.property_tenant_id,
            property_id: row.property_id,
            property_name: row.property_name,
            town: row.town,
            county: row.county,
            tenant_association_status: row.tenant_association_status,

            total_rent_charged: centsToMoney(rentCharged),
            total_payments_allocated: centsToMoney(paymentsAllocated),
            total_credit_applied: centsToMoney(creditApplied),

            total_settled: centsToMoney(
                paymentsAllocated + creditApplied
            ),

            outstanding_rent: centsToMoney(outstanding),
            available_credit: centsToMoney(availableCredit),

            net_amount_payable: centsToMoney(
                Math.max(outstanding - availableCredit, 0)
            ),
        };
    });

    const totals = properties.reduce(
        (summary, property) => {
            summary.totalRentCharged += moneyToCents(
                property.total_rent_charged
            );

            summary.totalPaymentsAllocated += moneyToCents(
                property.total_payments_allocated
            );

            summary.totalCreditApplied += moneyToCents(
                property.total_credit_applied
            );

            summary.outstandingRent += moneyToCents(
                property.outstanding_rent
            );

            summary.availableCredit += moneyToCents(
                property.available_credit
            );

            return summary;
        },
        {
            totalRentCharged: 0,
            totalPaymentsAllocated: 0,
            totalCreditApplied: 0,
            outstandingRent: 0,
            availableCredit: 0,
        }
    );

    return {
        success: true,

        totals: {
            total_rent_charged: centsToMoney(
                totals.totalRentCharged
            ),

            total_payments_allocated: centsToMoney(
                totals.totalPaymentsAllocated
            ),

            total_credit_applied: centsToMoney(
                totals.totalCreditApplied
            ),

            total_settled: centsToMoney(
                totals.totalPaymentsAllocated
                + totals.totalCreditApplied
            ),

            outstanding_rent: centsToMoney(
                totals.outstandingRent
            ),

            available_credit: centsToMoney(
                totals.availableCredit
            ),

            net_amount_payable: centsToMoney(
                Math.max(
                    totals.outstandingRent
                    - totals.availableCredit,
                    0
                )
            ),
        },

        properties,
    };
}

async function getTenantRentCharges(userId) {
    if (!userId) {
        const error = new Error("User ID is required.");
        error.statusCode = 400;
        throw error;
    }

    const tenantResult = await pool.query(
        `SELECT id
         FROM tenant_profiles
         WHERE user_id = $1`,
        [userId]
    );

    if (tenantResult.rowCount === 0) {
        const error = new Error("Tenant profile not found.");
        error.statusCode = 404;
        throw error;
    }

    const tenantProfileId = tenantResult.rows[0].id;

    const result = await pool.query(
        `
        WITH payment_reversals AS (
            SELECT
                payment_allocation_id,
                SUM(amount_reversed) AS amount_reversed
            FROM payment_reversal_allocations
            GROUP BY payment_allocation_id
        ),

        payment_settlements AS (
            SELECT
                pa.rent_charge_id,
                SUM(
                    GREATEST(
                        pa.amount_allocated
                        - COALESCE(pr.amount_reversed, 0),
                        0
                    )
                ) AS amount_paid
            FROM payment_allocations pa
            JOIN payments p
                ON p.id = pa.payment_id
               AND p.property_tenant_id = pa.property_tenant_id
            LEFT JOIN payment_reversals pr
                ON pr.payment_allocation_id = pa.id
            WHERE p.status IN (
                'confirmed',
                'partially_reversed',
                'reversed'
            )
            GROUP BY pa.rent_charge_id
        ),

        credit_reversals AS (
            SELECT
                credit_application_allocation_id,
                SUM(amount_reversed) AS amount_reversed
            FROM credit_application_reversals
            GROUP BY credit_application_allocation_id
        ),

        credit_settlements AS (
            SELECT
                application_entry.rent_charge_id,
                SUM(
                    GREATEST(
                        caa.amount_applied
                        - COALESCE(cr.amount_reversed, 0),
                        0
                    )
                ) AS credit_applied
            FROM credit_application_allocations caa
            JOIN tenant_credit_ledger application_entry
                ON application_entry.id = caa.application_entry_id
               AND application_entry.property_tenant_id =
                   caa.property_tenant_id
               AND application_entry.transaction_type =
                   'credit_application'
            LEFT JOIN credit_reversals cr
                ON cr.credit_application_allocation_id = caa.id
            WHERE application_entry.rent_charge_id IS NOT NULL
            GROUP BY application_entry.rent_charge_id
        )

        SELECT
            rc.id AS rent_charge_id,
            rc.lease_id,
            rc.period_start,
            rc.period_end,
            rc.amount_due,
            rc.due_date,
            rc.grace_period_days,
            rc.created_at,

            p.id AS property_id,
            p.property_name,
            p.town,
            p.county,

            un.id AS unit_id,
            un.unit_number,

            l.status AS lease_status,

            COALESCE(ps.amount_paid, 0) AS amount_paid,
            COALESCE(cs.credit_applied, 0) AS credit_applied,

            GREATEST(
                rc.amount_due
                - COALESCE(ps.amount_paid, 0)
                - COALESCE(cs.credit_applied, 0),
                0
            ) AS outstanding_balance,

            CASE
                WHEN GREATEST(
                    rc.amount_due
                    - COALESCE(ps.amount_paid, 0)
                    - COALESCE(cs.credit_applied, 0),
                    0
                ) <= 0
                    THEN 'paid'

                WHEN (
                    COALESCE(ps.amount_paid, 0)
                    + COALESCE(cs.credit_applied, 0)
                ) > 0
                    THEN 'partially_paid'

                WHEN CURRENT_DATE >
                    rc.due_date + rc.grace_period_days
                    THEN 'overdue'

                WHEN rc.due_date > CURRENT_DATE
                    THEN 'upcoming'

                ELSE 'unpaid'
            END AS charge_status

        FROM rent_charges rc

        JOIN leases l
            ON l.id = rc.lease_id

        JOIN properties p
            ON p.id = l.property_id

        JOIN units un
            ON un.id = l.unit_id

        JOIN property_tenants pt
            ON pt.id = rc.property_tenant_id

        LEFT JOIN payment_settlements ps
            ON ps.rent_charge_id = rc.id

        LEFT JOIN credit_settlements cs
            ON cs.rent_charge_id = rc.id

        WHERE pt.tenant_id = $1

        ORDER BY rc.due_date DESC, rc.created_at DESC;
        `,
        [tenantProfileId]
    );

    function toCents(value) {
        return Math.round(Number(value || 0) * 100);
    }

    function toMoney(value) {
        return (value / 100).toFixed(2);
    }

    const charges = result.rows.map((row) => {
        const amountDue = toCents(row.amount_due);
        const amountPaid = toCents(row.amount_paid);
        const creditApplied = toCents(row.credit_applied);
        const outstanding = toCents(row.outstanding_balance);

        return {
            id: row.rent_charge_id,
            lease_id: row.lease_id,

            property: {
                id: row.property_id,
                property_name: row.property_name,
                town: row.town,
                county: row.county,
            },

            unit: {
                id: row.unit_id,
                unit_number: row.unit_number,
            },

            period_start: row.period_start,
            period_end: row.period_end,
            due_date: row.due_date,
            grace_period_days: row.grace_period_days,
            created_at: row.created_at,
            lease_status: row.lease_status,

            amount_due: toMoney(amountDue),
            amount_paid: toMoney(amountPaid),
            credit_applied: toMoney(creditApplied),

            total_settled: toMoney(
                amountPaid + creditApplied
            ),

            outstanding_balance: toMoney(outstanding),
            status: row.charge_status,
        };
    });

    const totals = charges.reduce(
        (summary, charge) => {
            summary.total_charged += toCents(charge.amount_due);
            summary.total_paid += toCents(charge.amount_paid);
            summary.total_credit += toCents(charge.credit_applied);
            summary.total_outstanding += toCents(
                charge.outstanding_balance
            );

            return summary;
        },
        {
            total_charged: 0,
            total_paid: 0,
            total_credit: 0,
            total_outstanding: 0,
        }
    );

    return {
        success: true,
        count: charges.length,

        totals: {
            total_charged: toMoney(totals.total_charged),
            total_paid: toMoney(totals.total_paid),
            total_credit: toMoney(totals.total_credit),
            total_outstanding: toMoney(
                totals.total_outstanding
            ),
        },

        charges,
    };
}


module.exports = {
    getTenantFinancialSummary,
      getTenantRentCharges,
};
