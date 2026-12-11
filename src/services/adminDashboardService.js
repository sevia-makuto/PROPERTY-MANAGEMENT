
const pool = require("../config/db");

/**
 * Convert PostgreSQL numeric values to integer cents.
 * This avoids using floating-point arithmetic for financial calculations.
 */
function moneyToCents(value) {
    const amount = String(value ?? "0");
    const negative = amount.startsWith("-");
    const unsigned = negative ? amount.slice(1) : amount;

    const [whole = "0", fraction = ""] = unsigned.split(".");
    const cents = BigInt(whole) * 100n +
        BigInt((fraction + "00").slice(0, 2));

    return negative ? -cents : cents;
}

function centsToMoney(cents) {
    return Number(cents) / 100;
}

function numberValue(value) {
    return Number(value ?? 0);
}

/**
 * Retrieve platform-wide statistics for the Platform Admin Dashboard.
 *
 * This service is global. It does not restrict data to one landlord.
 */
async function getAdminDashboard() {
    const [
        usersResult,
        propertiesResult,
        unitsResult,
        tenantsResult,
        financialResult,
        supportResult,
        paymentsResult,
        activitiesResult,
    ] = await Promise.all([

        // 1. USERS BY ROLE
        pool.query(`
            SELECT
                role,
                COUNT(*)::int AS total,
                COUNT(*) FILTER (
                    WHERE is_active = TRUE
                )::int AS active,
                COUNT(*) FILTER (
                    WHERE is_active = FALSE
                )::int AS inactive
            FROM users
            GROUP BY role
            ORDER BY role
        `),

        // 2. PROPERTY OVERVIEW
        pool.query(`
            SELECT
                COUNT(*)::int AS total_properties,

                COUNT(*) FILTER (
                    WHERE is_active = TRUE
                )::int AS active_properties,

                COUNT(*) FILTER (
                    WHERE is_active = FALSE
                )::int AS archived_properties

            FROM properties
        `),

        // 3. UNIT OVERVIEW
        pool.query(`
            WITH unit_counts AS (
                SELECT
                    COUNT(*) FILTER (
                        WHERE status <> 'archived'
                    )::int AS total_units,

                    COUNT(*) FILTER (
                        WHERE status = 'active'
                    )::int AS active_units,

                    COUNT(*) FILTER (
                        WHERE status = 'maintenance'
                    )::int AS maintenance_units,

                    COUNT(*) FILTER (
                        WHERE status = 'inactive'
                    )::int AS inactive_units

                FROM units
            ),

            occupied_units AS (
                SELECT
                    COUNT(DISTINCT l.unit_id)::int AS occupied_units

                FROM leases l

                JOIN units u
                    ON u.id = l.unit_id

                JOIN properties p
                    ON p.id = u.property_id

                WHERE l.status = 'active'
                  AND l.start_date <= CURRENT_DATE
                  AND l.end_date > CURRENT_DATE
                  AND p.is_active = TRUE
                  AND u.status <> 'archived'
            )

            SELECT
                uc.total_units,
                uc.active_units,
                uc.maintenance_units,
                uc.inactive_units,
                COALESCE(ou.occupied_units, 0)::int
                    AS occupied_units,

                GREATEST(
                    uc.active_units -
                    COALESCE(ou.occupied_units, 0),
                    0
                )::int AS vacant_units

            FROM unit_counts uc
            CROSS JOIN occupied_units ou
        `),

        // 4. TENANT PROFILE OVERVIEW
        pool.query(`
            SELECT
                COUNT(*)::int AS total_tenant_profiles

            FROM tenant_profiles tp

            JOIN users u
                ON u.id = tp.user_id

            WHERE u.role = 'tenant'
        `),

        // 5. PLATFORM-WIDE FINANCIAL OVERVIEW
        //
        // Payments are calculated from allocations, less reversals.
        // Credit applications are also reduced by their reversals.
        // Calculations are performed per property-tenant association
        // to prevent one tenant's surplus from offsetting another's debt.

        pool.query(`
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
                    ) AS payments_allocated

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
                    ) AS credit_applied

                FROM credit_application_allocations ca

                LEFT JOIN credit_reversal_totals crt
                    ON crt.credit_application_allocation_id = ca.id

                GROUP BY ca.property_tenant_id
            ),

            rent_charge_totals AS (
                SELECT
                    property_tenant_id,
                    SUM(amount_due) AS rent_charged

                FROM rent_charges

                GROUP BY property_tenant_id
            ),

            credit_ledger_totals AS (
                SELECT
                    property_tenant_id,
                    SUM(amount) AS ledger_balance

                FROM tenant_credit_ledger

                GROUP BY property_tenant_id
            ),

            association_financials AS (
                SELECT
                    pt.id AS property_tenant_id,

                    COALESCE(
                        rct.rent_charged, 0
                    ) AS rent_charged,

                    COALESCE(
                        pat.payments_allocated, 0
                    ) AS payments_allocated,

                    COALESCE(
                        cat.credit_applied, 0
                    ) AS credit_applied,

                    COALESCE(
                        clt.ledger_balance, 0
                    ) AS ledger_balance

                FROM property_tenants pt

                LEFT JOIN rent_charge_totals rct
                    ON rct.property_tenant_id = pt.id

                LEFT JOIN payment_allocation_totals pat
                    ON pat.property_tenant_id = pt.id

                LEFT JOIN credit_application_totals cat
                    ON cat.property_tenant_id = pt.id

                LEFT JOIN credit_ledger_totals clt
                    ON clt.property_tenant_id = pt.id
            ),

            association_balances AS (
                SELECT
                    rent_charged,
                    payments_allocated,
                    credit_applied,

                    GREATEST(
                        rent_charged -
                        payments_allocated -
                        credit_applied,
                        0
                    ) AS outstanding_rent,

                    GREATEST(
                        ledger_balance,
                        0
                    ) AS available_credit

                FROM association_financials
            )

            SELECT
                COALESCE(
                    SUM(rent_charged), 0
                )::numeric(14,2) AS total_rent_charged,

                COALESCE(
                    SUM(payments_allocated), 0
                )::numeric(14,2) AS net_payments_allocated,

                COALESCE(
                    SUM(credit_applied), 0
                )::numeric(14,2) AS credit_applied,

                COALESCE(
                    SUM(outstanding_rent), 0
                )::numeric(14,2) AS outstanding_rent,

                COALESCE(
                    SUM(available_credit), 0
                )::numeric(14,2) AS available_credit,

                COALESCE(
                    SUM(
                        GREATEST(
                            outstanding_rent -
                            available_credit,
                            0
                        )
                    ), 0
                )::numeric(14,2) AS net_payable

            FROM association_balances
        `),

        // 6. SUPPORT TICKET OVERVIEW
        pool.query(`
            SELECT
                COUNT(*)::int AS total_tickets,

                COUNT(*) FILTER (
                    WHERE status = 'open'
                )::int AS open_tickets,

                COUNT(*) FILTER (
                    WHERE status = 'in_progress'
                )::int AS in_progress_tickets,

                COUNT(*) FILTER (
                    WHERE status = 'waiting_for_user'
                )::int AS waiting_for_user_tickets,

                COUNT(*) FILTER (
                    WHERE status = 'resolved'
                )::int AS resolved_tickets,

                COUNT(*) FILTER (
                    WHERE status = 'closed'
                )::int AS closed_tickets,

                COUNT(*) FILTER (
                    WHERE priority = 'urgent'
                      AND status IN (
                          'open',
                          'in_progress',
                          'waiting_for_user'
                      )
                )::int AS urgent_open_tickets

            FROM support_tickets
        `),

        // 7. RECENT PAYMENTS
        pool.query(`
            SELECT
                pay.id,
                pay.amount,
                pay.payment_method,
                pay.payment_reference,
                pay.status,
                pay.payment_date,
                pay.created_at,

                p.property_name,

                u.full_name AS tenant_name,
                u.email AS tenant_email

            FROM payments pay

            LEFT JOIN properties p
                ON p.id = pay.property_id

            LEFT JOIN tenant_profiles tp
                ON tp.id = pay.tenant_id

            LEFT JOIN users u
                ON u.id = tp.user_id

            ORDER BY pay.created_at DESC

            LIMIT 10
        `),

        // 8. RECENT PLATFORM ACTIVITY
        pool.query(`
            SELECT
                al.id,
                al.action,
                al.entity_type,
                al.entity_id,
                al.details,
                al.created_at,

                u.full_name AS performed_by,
                u.email AS performed_by_email,
                u.role AS performed_by_role

            FROM audit_logs al

            LEFT JOIN users u
                ON u.id = al.user_id

            ORDER BY al.created_at DESC

            LIMIT 10
        `),
    ]);

    // Process user statistics.
    const usersByRole = usersResult.rows.map((row) => ({
        role: row.role,
        total: numberValue(row.total),
        active: numberValue(row.active),
        inactive: numberValue(row.inactive),
    }));

    const totalUsers = usersByRole.reduce(
        (sum, role) => sum + role.total,
        0
    );

    const activeUsers = usersByRole.reduce(
        (sum, role) => sum + role.active,
        0
    );

    const inactiveUsers = usersByRole.reduce(
        (sum, role) => sum + role.inactive,
        0
    );

    const roleCount = (roleName) => {
        const role = usersByRole.find(
            (item) => item.role === roleName
        );

        return role ? role.total : 0;
    };

    const properties = propertiesResult.rows[0];
    const units = unitsResult.rows[0];
    const tenants = tenantsResult.rows[0];
    const financials = financialResult.rows[0];
    const support = supportResult.rows[0];

    return {
        generated_at: new Date().toISOString(),

        overview: {
            users: {
                total: totalUsers,
                active: activeUsers,
                inactive: inactiveUsers,

                landlords: roleCount("landlord"),
                managers: roleCount("property_manager"),
                tenants: roleCount("tenant"),
                platform_admins: roleCount("platform_admin"),

                by_role: usersByRole,
            },

            properties: {
                total: numberValue(
                    properties.total_properties
                ),
                active: numberValue(
                    properties.active_properties
                ),
                archived: numberValue(
                    properties.archived_properties
                ),
            },

            units: {
                total: numberValue(units.total_units),
                active: numberValue(units.active_units),
                occupied: numberValue(units.occupied_units),
                vacant: numberValue(units.vacant_units),
                maintenance: numberValue(
                    units.maintenance_units
                ),
                inactive: numberValue(units.inactive_units),
            },

            tenants: {
                total_profiles: numberValue(
                    tenants.total_tenant_profiles
                ),
                total_accounts: roleCount("tenant"),
            },
        },

        financials: {
            total_rent_charged: centsToMoney(
                moneyToCents(financials.total_rent_charged)
            ),

            net_payments_allocated: centsToMoney(
                moneyToCents(financials.net_payments_allocated)
            ),

            credit_applied: centsToMoney(
                moneyToCents(financials.credit_applied)
            ),

            outstanding_rent: centsToMoney(
                moneyToCents(financials.outstanding_rent)
            ),

            available_credit: centsToMoney(
                moneyToCents(financials.available_credit)
            ),

            net_payable: centsToMoney(
                moneyToCents(financials.net_payable)
            ),
        },

        support: {
            total: numberValue(support.total_tickets),
            open: numberValue(support.open_tickets),
            in_progress: numberValue(
                support.in_progress_tickets
            ),
            waiting_for_user: numberValue(
                support.waiting_for_user_tickets
            ),
            resolved: numberValue(support.resolved_tickets),
            closed: numberValue(support.closed_tickets),
            urgent_open: numberValue(
                support.urgent_open_tickets
            ),
        },

        recent_payments: paymentsResult.rows,

        recent_activities: activitiesResult.rows,
    };
}

module.exports = {
    getAdminDashboard,
};
