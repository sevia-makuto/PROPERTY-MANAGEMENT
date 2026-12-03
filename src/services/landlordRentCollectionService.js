
const pool = require("../config/db");

function moneyToCents(value) {
    return Math.round(Number(value || 0) * 100);
}

function centsToMoney(cents) {
    return Number((cents / 100).toFixed(2));
}

async function getLandlordRentCollection(userId) {
    if (!userId) {
        const error = new Error("Authentication is required.");
        error.statusCode = 401;
        throw error;
    }

    const landlordResult = await pool.query(
        `SELECT id
         FROM landlord_profiles
         WHERE user_id = $1`,
        [userId]
    );

    if (landlordResult.rows.length === 0) {
        const error = new Error("Landlord profile not found.");
        error.statusCode = 404;
        throw error;
    }

    const landlordId = landlordResult.rows[0].id;

    const result = await pool.query(
        `
        WITH payment_reversals AS (
            SELECT
                payment_allocation_id,
                SUM(amount_reversed) AS total_reversed
            FROM payment_reversal_allocations
            GROUP BY payment_allocation_id
        ),

        payment_totals AS (
            SELECT
                pa.rent_charge_id,
                SUM(
                    GREATEST(
                        pa.amount_allocated -
                        COALESCE(pr.total_reversed, 0),
                        0
                    )
                ) AS amount_paid
            FROM payment_allocations pa
            LEFT JOIN payment_reversals pr
                ON pr.payment_allocation_id = pa.id
            GROUP BY pa.rent_charge_id
        ),

        credit_reversals AS (
            SELECT
                credit_application_allocation_id,
                SUM(amount_reversed) AS total_reversed
            FROM credit_application_reversals
            GROUP BY credit_application_allocation_id
        ),

        credit_totals AS (
            SELECT
                app.rent_charge_id,
                SUM(
                    GREATEST(
                        ca.amount_applied -
                        COALESCE(cr.total_reversed, 0),
                        0
                    )
                ) AS amount_credit_applied
            FROM credit_application_allocations ca
            INNER JOIN tenant_credit_ledger app
                ON app.id = ca.application_entry_id
            LEFT JOIN credit_reversals cr
                ON cr.credit_application_allocation_id = ca.id
            WHERE app.rent_charge_id IS NOT NULL
            GROUP BY app.rent_charge_id
        ),

        available_credits AS (
            SELECT
                property_tenant_id,
                SUM(amount) AS available_credit
            FROM tenant_credit_ledger
            GROUP BY property_tenant_id
        ),

        charge_financials AS (
            SELECT
                rc.id AS rent_charge_id,
                rc.property_tenant_id,
                rc.lease_id,
                rc.period_start,
                rc.period_end,
                rc.amount_due,
                rc.due_date,
                COALESCE(rc.grace_period_days, 0)
                    AS grace_period_days,

                COALESCE(pt.amount_paid, 0)
                    AS amount_paid,

                COALESCE(ct.amount_credit_applied, 0)
                    AS amount_credit_applied,

                GREATEST(
                    rc.amount_due
                    - COALESCE(pt.amount_paid, 0)
                    - COALESCE(ct.amount_credit_applied, 0),
                    0
                ) AS outstanding_amount,

                (
                    GREATEST(
                        rc.amount_due
                        - COALESCE(pt.amount_paid, 0)
                        - COALESCE(ct.amount_credit_applied, 0),
                        0
                    ) > 0
                    AND CURRENT_DATE >
                        rc.due_date + COALESCE(rc.grace_period_days, 0)
                ) AS is_overdue

            FROM rent_charges rc

            LEFT JOIN payment_totals pt
                ON pt.rent_charge_id = rc.id

            LEFT JOIN credit_totals ct
                ON ct.rent_charge_id = rc.id
        )

        SELECT
            p.id AS property_id,
            p.property_name,

            pt.id AS property_tenant_id,
            tp.id AS tenant_profile_id,
            u.email AS tenant_email,

            COALESCE(ac.available_credit, 0)
                AS available_credit,

            COALESCE(SUM(cf.amount_due), 0)
                AS total_rent_charged,

            COALESCE(SUM(cf.amount_paid), 0)
                AS total_payments_allocated,

            COALESCE(SUM(cf.amount_credit_applied), 0)
                AS total_credit_applied,

            COALESCE(SUM(cf.outstanding_amount), 0)
                AS outstanding_rent,

            COALESCE(
                SUM(
                    CASE
                        WHEN cf.is_overdue
                        THEN cf.outstanding_amount
                        ELSE 0
                    END
                ),
                0
            ) AS overdue_rent,

            COALESCE(
                JSON_AGG(
                    JSON_BUILD_OBJECT(
                        'rent_charge_id', cf.rent_charge_id,
                        'lease_id', cf.lease_id,
                        'period_start', cf.period_start,
                        'period_end', cf.period_end,
                        'amount_due', cf.amount_due,
                        'amount_paid', cf.amount_paid,
                        'credit_applied', cf.amount_credit_applied,
                        'outstanding_amount', cf.outstanding_amount,
                        'due_date', cf.due_date,
                        'grace_period_days', cf.grace_period_days,
                        'is_overdue', cf.is_overdue
                    )
                    ORDER BY cf.due_date ASC
                ) FILTER (
                    WHERE cf.rent_charge_id IS NOT NULL
                ),
                '[]'::json
            ) AS rent_charges

        FROM property_tenants pt

        INNER JOIN properties p
            ON p.id = pt.property_id

        INNER JOIN tenant_profiles tp
            ON tp.id = pt.tenant_id

        INNER JOIN users u
            ON u.id = tp.user_id

        LEFT JOIN charge_financials cf
            ON cf.property_tenant_id = pt.id

        LEFT JOIN available_credits ac
            ON ac.property_tenant_id = pt.id

        WHERE p.landlord_id = $1

        GROUP BY
            p.id,
            p.property_name,
            pt.id,
            tp.id,
            u.email,
            ac.available_credit

        ORDER BY
            p.property_name ASC,
            u.email ASC
        `,
        [landlordId]
    );

    const tenants = result.rows.map((row) => {
        const totalRentCharged = moneyToCents(
            row.total_rent_charged
        );

        const paymentsAllocated = moneyToCents(
            row.total_payments_allocated
        );

        const creditApplied = moneyToCents(
            row.total_credit_applied
        );

        const outstandingRent = moneyToCents(
            row.outstanding_rent
        );

        const overdueRent = moneyToCents(
            row.overdue_rent
        );

        const availableCredit = Math.max(
            moneyToCents(row.available_credit),
            0
        );

        const rentCharges = (row.rent_charges || []).map(
            (charge) => ({
                ...charge,
                amount_due: centsToMoney(
                    moneyToCents(charge.amount_due)
                ),
                amount_paid: centsToMoney(
                    moneyToCents(charge.amount_paid)
                ),
                credit_applied: centsToMoney(
                    moneyToCents(charge.credit_applied)
                ),
                outstanding_amount: centsToMoney(
                    moneyToCents(charge.outstanding_amount)
                ),
            })
        );

        return {
            property_id: row.property_id,
            property_name: row.property_name,
            property_tenant_id: row.property_tenant_id,
            tenant_profile_id: row.tenant_profile_id,
            tenant_email: row.tenant_email,

            total_rent_charged: centsToMoney(totalRentCharged),
            total_payments_allocated: centsToMoney(paymentsAllocated),
            total_credit_applied: centsToMoney(creditApplied),
            outstanding_rent: centsToMoney(outstandingRent),
            overdue_rent: centsToMoney(overdueRent),
            available_credit: centsToMoney(availableCredit),

            net_payable: centsToMoney(
                Math.max(outstandingRent - availableCredit, 0)
            ),

            rent_charges: rentCharges,
        };
    });

    const totals = tenants.reduce(
        (summary, tenant) => {
            summary.total_rent_charged += moneyToCents(
                tenant.total_rent_charged
            );

            summary.total_payments_allocated += moneyToCents(
                tenant.total_payments_allocated
            );

            summary.total_credit_applied += moneyToCents(
                tenant.total_credit_applied
            );

            summary.outstanding_rent += moneyToCents(
                tenant.outstanding_rent
            );

            summary.overdue_rent += moneyToCents(
                tenant.overdue_rent
            );

            summary.available_credit += moneyToCents(
                tenant.available_credit
            );

            summary.net_payable += moneyToCents(
                tenant.net_payable
            );

            return summary;
        },
        {
            total_rent_charged: 0,
            total_payments_allocated: 0,
            total_credit_applied: 0,
            outstanding_rent: 0,
            overdue_rent: 0,
            available_credit: 0,
            net_payable: 0,
        }
    );

    for (const key of Object.keys(totals)) {
        totals[key] = centsToMoney(totals[key]);
    }

    return {
        tenant_count: tenants.length,
        totals,
        tenants,
    };
}

module.exports = {
    getLandlordRentCollection,
};
