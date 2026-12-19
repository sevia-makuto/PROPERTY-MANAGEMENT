
const pool = require("../config/db");

/**
 * Returns properties approved and actively assigned to a manager.
 */
async function getManagerProperties(managerUserId) {
    const query = `
        SELECT
            p.id,
            p.property_name,
            p.address,
            p.county,
            p.town,
            p.is_active,
            pm.assigned_at
        FROM property_managers pm
        INNER JOIN properties p
            ON p.id = pm.property_id
        WHERE pm.manager_user_id = $1
          AND pm.status = 'approved'
          AND pm.revoked_at IS NULL
          AND p.is_active = TRUE
        ORDER BY pm.assigned_at DESC
    `;

    const result = await pool.query(query, [managerUserId]);

    return result.rows;
}

/**
 * Returns dashboard statistics for the manager's
 * approved and active property assignments.
 */
async function getManagerDashboardStats(managerUserId) {
    const query = `
        WITH manager_properties AS (
            SELECT p.id
            FROM properties p
            INNER JOIN property_managers pm
                ON pm.property_id = p.id
            WHERE pm.manager_user_id = $1
              AND pm.status = 'approved'
              AND pm.revoked_at IS NULL
              AND p.is_active = TRUE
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
            INNER JOIN manager_properties mp
                ON mp.id = u.property_id
        ),

        tenant_stats AS (
            SELECT COUNT(DISTINCT pt.tenant_id) AS total_tenants
            FROM property_tenants pt
            INNER JOIN manager_properties mp
                ON mp.id = pt.property_id
            WHERE pt.status = 'active'
        ),

        rent_stats AS (
            SELECT
                COALESCE(SUM(
                    CASE
                        WHEN p.status IN ('confirmed', 'partially_reversed')
                        THEN p.amount - COALESCE(pr.total_reversed, 0)
                        ELSE 0
                    END
                ), 0) AS collected_rent

            FROM payments p
            INNER JOIN manager_properties mp
                ON mp.id = p.property_id

            LEFT JOIN LATERAL (
                SELECT SUM(r.amount) AS total_reversed
                FROM payment_reversals r
                WHERE r.payment_id = p.id
            ) pr ON TRUE
        ),

        outstanding_stats AS (
            SELECT
                COALESCE(SUM(
                    GREATEST(
                        rc.amount_due - COALESCE(pa.allocated, 0),
                        0
                    )
                ), 0) AS outstanding_rent

            FROM rent_charges rc

            INNER JOIN leases l
                ON l.id = rc.lease_id

            INNER JOIN manager_properties mp
                ON mp.id = l.property_id

            LEFT JOIN LATERAL (
                SELECT SUM(
                    GREATEST(
                        payment_allocations.amount_allocated
                        - COALESCE(reversed.total_reversed, 0),
                        0
                    )
                ) AS allocated

                FROM payment_allocations

                INNER JOIN payments
                    ON payments.id = payment_allocations.payment_id

                LEFT JOIN LATERAL (
                    SELECT SUM(pra.amount_reversed) AS total_reversed
                    FROM payment_reversal_allocations pra
                    WHERE pra.payment_allocation_id =
                        payment_allocations.id
                ) reversed ON TRUE

                WHERE payment_allocations.rent_charge_id = rc.id
                  AND payments.status IN (
                      'confirmed',
                      'partially_reversed'
                  )
            ) pa ON TRUE
        )

        SELECT
            (SELECT COUNT(*) FROM manager_properties) AS total_properties,
            unit_stats.total_units,
            unit_stats.occupied_units,
            unit_stats.vacant_units,
            unit_stats.maintenance_units,
            tenant_stats.total_tenants,
            rent_stats.collected_rent,
            outstanding_stats.outstanding_rent

        FROM unit_stats
        CROSS JOIN tenant_stats
        CROSS JOIN rent_stats
        CROSS JOIN outstanding_stats
    `;

    const result = await pool.query(query, [managerUserId]);

    return result.rows[0];
}

/**
 * Returns recent payments belonging to properties
 * with approved and non-revoked manager assignments.
 */
async function getManagerRecentPayments(managerUserId, limit = 5) {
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

        INNER JOIN property_managers pm
            ON pm.property_id = p.property_id
           AND pm.manager_user_id = $1
           AND pm.status = 'approved'
           AND pm.revoked_at IS NULL

        INNER JOIN tenant_profiles tp
            ON tp.id = p.tenant_id

        INNER JOIN users u
            ON u.id = tp.user_id

        INNER JOIN property_tenants pt
            ON pt.id = p.property_tenant_id

        INNER JOIN properties pr
            ON pr.id = p.property_id

        LEFT JOIN leases l
            ON l.tenant_id = p.tenant_id
           AND l.property_id = p.property_id
           AND l.status = 'active'

        LEFT JOIN units un
            ON un.id = l.unit_id

        WHERE pr.is_active = TRUE

        ORDER BY p.payment_date DESC
        LIMIT $2
    `;

    const result = await pool.query(query, [
        managerUserId,
        limit
    ]);

    return result.rows;
}

/**
 * Returns recent audit events created by the manager.
 * Events are restricted to properties currently assigned
 * through an approved and non-revoked assignment.
 */
async function getManagerRecentActivities(managerUserId, limit = 5) {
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

          AND EXISTS (
              SELECT 1
              FROM property_managers pm
              WHERE pm.manager_user_id = $1
                AND pm.status = 'approved'
                AND pm.revoked_at IS NULL
                AND (
                    al.details ->> 'propertyId' = pm.property_id::text
                    OR al.entity_id = pm.property_id
                )
          )

        ORDER BY al.created_at DESC
        LIMIT $2
    `;

    const result = await pool.query(query, [
        managerUserId,
        limit
    ]);

    return result.rows;
}

module.exports = {
    getManagerProperties,
    getManagerDashboardStats,
    getManagerRecentPayments,
    getManagerRecentActivities
};
