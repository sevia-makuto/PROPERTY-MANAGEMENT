
const pool = require("../config/db");

function moneyToCents(value) {
    return Math.round(Number(value || 0) * 100);
}

function centsToMoney(cents) {
    return Number((cents / 100).toFixed(2));
}

async function getLandlordFinancialSummary(userId) {
    if (!userId) {
        const error = new Error("Authentication is required.");
        error.statusCode = 401;
        throw error;
    }

    // Find the landlord profile belonging to the logged-in user.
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

    // Calculate financial information for properties owned by this landlord.
    const result = await pool.query(
        `
        WITH payment_reversal_totals AS (
            SELECT
                payment_allocation_id,
                SUM(amount_reversed) AS total_reversed
            FROM payment_reversal_allocations
            GROUP BY payment_allocation_id
        ),

        payment_allocation_totals AS (
            SELECT
                pa.property_tenant_id,
                SUM(
                    GREATEST(
                        pa.amount_allocated -
                        COALESCE(prt.total_reversed, 0),
                        0
                    )
                ) AS total_allocated
            FROM payment_allocations pa
            LEFT JOIN payment_reversal_totals prt
                ON prt.payment_allocation_id = pa.id
            GROUP BY pa.property_tenant_id
        ),

        credit_reversal_totals AS (
            SELECT
                credit_application_allocation_id,
                SUM(amount_reversed) AS total_reversed
            FROM credit_application_reversals
            GROUP BY credit_application_allocation_id
        ),

        credit_application_totals AS (
            SELECT
                ca.property_tenant_id,
                SUM(
                    GREATEST(
                        ca.amount_applied -
                        COALESCE(crt.total_reversed, 0),
                        0
                    )
                ) AS total_applied
            FROM credit_application_allocations ca
            LEFT JOIN credit_reversal_totals crt
                ON crt.credit_application_allocation_id = ca.id
            GROUP BY ca.property_tenant_id
        ),

        rent_charge_totals AS (
            SELECT
                property_tenant_id,
                SUM(amount_due) AS total_charged
            FROM rent_charges
            GROUP BY property_tenant_id
        ),

        credit_ledger_totals AS (
            SELECT
                property_tenant_id,
                SUM(amount) AS available_credit
            FROM tenant_credit_ledger
            GROUP BY property_tenant_id
        ),

        association_financials AS (
            SELECT
                pt.property_id,
                pt.id AS property_tenant_id,

                COALESCE(rct.total_charged, 0)
                    AS rent_charged,

                COALESCE(pat.total_allocated, 0)
                    AS payments_allocated,

                COALESCE(cat.total_applied, 0)
                    AS credit_applied,

                GREATEST(
                    COALESCE(clt.available_credit, 0),
                    0
                ) AS available_credit

            FROM property_tenants pt

            LEFT JOIN rent_charge_totals rct
                ON rct.property_tenant_id = pt.id

            LEFT JOIN payment_allocation_totals pat
                ON pat.property_tenant_id = pt.id

            LEFT JOIN credit_application_totals cat
                ON cat.property_tenant_id = pt.id

            LEFT JOIN credit_ledger_totals clt
                ON clt.property_tenant_id = pt.id
        )

        SELECT
            p.id AS property_id,
            p.property_name,

            COALESCE(SUM(af.rent_charged), 0)
                AS total_rent_charged,

            COALESCE(SUM(af.payments_allocated), 0)
                AS total_payments_allocated,

            COALESCE(SUM(af.credit_applied), 0)
                AS total_credit_applied,

            COALESCE(SUM(af.available_credit), 0)
                AS total_available_credit

        FROM properties p

        LEFT JOIN association_financials af
            ON af.property_id = p.id

        WHERE p.landlord_id = $1

        GROUP BY p.id, p.property_name

        ORDER BY p.property_name ASC
        `,
        [landlordId]
    );

    const properties = result.rows.map((row) => {
        const rentCharged = moneyToCents(row.total_rent_charged);
        const paymentsAllocated = moneyToCents(
            row.total_payments_allocated
        );
        const creditApplied = moneyToCents(
            row.total_credit_applied
        );
        const availableCredit = moneyToCents(
            row.total_available_credit
        );

        const totalSettled = paymentsAllocated + creditApplied;

        const outstandingRent = Math.max(
            rentCharged - totalSettled,
            0
        );

        const netPayable = Math.max(
            outstandingRent - availableCredit,
            0
        );

        return {
            property_id: row.property_id,
            property_name: row.property_name,
            total_rent_charged: centsToMoney(rentCharged),
            total_payments_allocated: centsToMoney(paymentsAllocated),
            total_credit_applied: centsToMoney(creditApplied),
            total_settled: centsToMoney(totalSettled),
            outstanding_rent: centsToMoney(outstandingRent),
            available_credit: centsToMoney(availableCredit),
            net_payable: centsToMoney(netPayable),
        };
    });

    const totals = properties.reduce(
        (summary, property) => {
            summary.total_rent_charged += moneyToCents(
                property.total_rent_charged
            );

            summary.total_payments_allocated += moneyToCents(
                property.total_payments_allocated
            );

            summary.total_credit_applied += moneyToCents(
                property.total_credit_applied
            );

            summary.total_settled += moneyToCents(
                property.total_settled
            );

            summary.outstanding_rent += moneyToCents(
                property.outstanding_rent
            );

            summary.available_credit += moneyToCents(
                property.available_credit
            );

            summary.net_payable += moneyToCents(
                property.net_payable
            );

            return summary;
        },
        {
            total_rent_charged: 0,
            total_payments_allocated: 0,
            total_credit_applied: 0,
            total_settled: 0,
            outstanding_rent: 0,
            available_credit: 0,
            net_payable: 0,
        }
    );

    for (const key of Object.keys(totals)) {
        totals[key] = centsToMoney(totals[key]);
    }

    return {
        property_count: properties.length,
        totals,
        properties,
    };
}

module.exports = {
    getLandlordFinancialSummary,
};
