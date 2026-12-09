
const pool = require("../config/db");

const {
    getLandlordFinancialSummary,
} = require("./landlordFinancialService");

/**
 * Returns properties owned by the authenticated landlord.
 */
async function getLandlordProperties(userId) {
    const query = `
        SELECT
            p.id,
            p.property_name,
            p.address,
            p.county,
            p.town,
            p.is_active,
            p.created_at
        FROM properties p
        INNER JOIN landlord_profiles lp
            ON lp.id = p.landlord_id
        WHERE lp.user_id = $1
        ORDER BY p.created_at DESC
    `;

    const result = await pool.query(query, [userId]);

    return result.rows;
}

/**
 * Returns unit and tenant statistics for the landlord's properties.
 */
async function getLandlordDashboardStats(userId) {
    const query = `
        WITH landlord_properties AS (
            SELECT p.id
            FROM properties p
            INNER JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
            WHERE lp.user_id = $1
        ),

        unit_stats AS (
            SELECT
                COUNT(*) FILTER (
                    WHERE u.status <> 'archived'
                ) AS total_units,

                COUNT(*) FILTER (
                    WHERE u.status = 'active'
                      AND EXISTS (
                          SELECT 1
                          FROM leases l
                          WHERE l.unit_id = u.id
                            AND l.property_id = u.property_id
                            AND l.status = 'active'
                      )
                ) AS occupied_units,

                COUNT(*) FILTER (
                    WHERE u.status = 'active'
                      AND NOT EXISTS (
                          SELECT 1
                          FROM leases l
                          WHERE l.unit_id = u.id
                            AND l.property_id = u.property_id
                            AND l.status = 'active'
                      )
                ) AS vacant_units,

                COUNT(*) FILTER (
                    WHERE u.status = 'maintenance'
                ) AS maintenance_units

            FROM units u
            INNER JOIN landlord_properties lp
                ON lp.id = u.property_id
        ),

        tenant_stats AS (
            SELECT COUNT(DISTINCT pt.tenant_id) AS total_tenants
            FROM property_tenants pt
            INNER JOIN landlord_properties lp
                ON lp.id = pt.property_id
            WHERE pt.status = 'active'
        ),

        property_stats AS (
            SELECT COUNT(*) AS total_properties
            FROM landlord_properties
        )

        SELECT
            property_stats.total_properties,
            unit_stats.total_units,
            unit_stats.occupied_units,
            unit_stats.vacant_units,
            unit_stats.maintenance_units,
            tenant_stats.total_tenants

        FROM property_stats
        CROSS JOIN unit_stats
        CROSS JOIN tenant_stats
    `;

    const result = await pool.query(query, [userId]);

    return result.rows[0];
}

/**
 * Returns recent payments for the landlord's properties.
 */
async function getLandlordRecentPayments(userId, limit = 5) {
    const query = `
        SELECT
            p.id,
            p.amount,
            p.payment_method,
            p.payment_reference,
            p.status,
            p.payment_date,
            u.full_name AS tenant_name,
            pr.property_name,
            un.unit_number

        FROM payments p

        INNER JOIN properties pr
            ON pr.id = p.property_id

        INNER JOIN landlord_profiles lp
            ON lp.id = pr.landlord_id

        INNER JOIN tenant_profiles tp
            ON tp.id = p.tenant_id

        INNER JOIN users u
            ON u.id = tp.user_id

        LEFT JOIN LATERAL (
            SELECT l.unit_id
            FROM leases l
            WHERE l.tenant_id = p.tenant_id
              AND l.property_id = p.property_id
              AND l.status = 'active'
            ORDER BY l.created_at DESC
            LIMIT 1
        ) active_lease ON TRUE

        LEFT JOIN units un
            ON un.id = active_lease.unit_id

        WHERE lp.user_id = $1

        ORDER BY p.payment_date DESC
        LIMIT $2
    `;

    const result = await pool.query(query, [
        userId,
        limit,
    ]);

    return result.rows;
}

/**
 * Returns recent activities recorded by the landlord.
 */
async function getLandlordRecentActivities(userId, limit = 5) {
    const query = `
        SELECT
            al.id,
            al.action,
            al.entity_type,
            al.entity_id,
            al.details,
            al.created_at

        FROM audit_logs al

        WHERE al.user_id = $1

        ORDER BY al.created_at DESC
        LIMIT $2
    `;

    const result = await pool.query(query, [
        userId,
        limit,
    ]);

    return result.rows;
}

/**
 * Combines all landlord dashboard information.
 */
async function getLandlordDashboard(userId) {
    if (!userId) {
        const error = new Error("Authentication is required.");
        error.statusCode = 401;
        throw error;
    }

    const [
        properties,
        stats,
        financialSummary,
        recentPayments,
        recentActivities,
    ] = await Promise.all([
        getLandlordProperties(userId),
        getLandlordDashboardStats(userId),
        getLandlordFinancialSummary(userId),
        getLandlordRecentPayments(userId),
        getLandlordRecentActivities(userId),
    ]);

    const financialTotals = financialSummary.totals || {};

    return {
        properties,

        stats: {
            ...stats,

            collected_rent: Number(
                financialTotals.total_payments_allocated || 0
            ),

            outstanding_rent: Number(
                financialTotals.outstanding_rent || 0
            ),
        },

        recentPayments,
        recentActivities,
    };
}

module.exports = {
    getLandlordProperties,
    getLandlordDashboardStats,
    getLandlordRecentPayments,
    getLandlordRecentActivities,
    getLandlordDashboard,
};
