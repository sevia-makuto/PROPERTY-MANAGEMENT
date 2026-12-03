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

module.exports = {
    getTenantFinancialSummary,
};
