
const pool = require("../../config/db");

const ALLOWED_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
    "tenant",
];

const ALLOWED_STATUSES = [
    "all",
    "scheduled",
    "active",
    "ended",
    "cancelled",
];

function validateUserContext(userContext) {
    if (!userContext?.userId || !ALLOWED_ROLES.includes(userContext.role)) {
        throw new Error("Valid authenticated user context is required.");
    }
}

function validateLeaseId(leaseId) {
    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (typeof leaseId !== "string" || !uuidPattern.test(leaseId)) {
        throw new Error("A valid lease ID is required.");
    }
}

// ======================================================
// 1. GET LEASES ACCESSIBLE TO THE AUTHENTICATED USER
// ======================================================

async function getLeases(userContext, status = "all") {
    validateUserContext(userContext);

    if (!ALLOWED_STATUSES.includes(status)) {
        throw new Error("Invalid lease status filter.");
    }

    const result = await pool.query(
        `
        SELECT
            l.id AS lease_id,
            l.tenant_id,
            l.unit_id,
            l.property_id,
            l.property_tenant_id,
            l.start_date::text AS start_date,
            l.end_date::text AS end_date,
            l.monthly_rent,
            l.deposit_amount,
            l.status,
            l.created_at,
            l.updated_at,
            l.cancelled_at,
            l.cancelled_by,
            l.cancellation_reason,

            u.full_name AS tenant_name,
            u.email AS tenant_email,

            un.unit_number,

            p.property_name

        FROM leases l

        JOIN tenant_profiles tp
            ON tp.id = l.tenant_id

        JOIN users u
            ON u.id = tp.user_id

        JOIN units un
            ON un.id = l.unit_id
            AND un.property_id = l.property_id

        JOIN properties p
            ON p.id = l.property_id

        WHERE
            (
                $1 = 'platform_admin'

                OR (
                    $1 = 'landlord'
                    AND EXISTS (
                        SELECT 1
                        FROM landlord_profiles lp
                        WHERE lp.user_id = $2
                        AND lp.id = p.landlord_id
                    )
                )

                OR (
                    $1 = 'property_manager'
                    AND p.is_active = TRUE
                    AND EXISTS (
                        SELECT 1
                        FROM property_managers pm
                        WHERE pm.property_id = p.id
                        AND pm.manager_user_id = $2
                        AND pm.status = 'approved'
                        AND pm.revoked_at IS NULL
                    )
                )

                OR (
                    $1 = 'tenant'
                    AND tp.user_id = $2
                )
            )

            AND (
                $3 = 'all'
                OR l.status = $3
            )

        ORDER BY l.start_date DESC, l.created_at DESC
        `,
        [
            userContext.role,
            userContext.userId,
            status,
        ]
    );

    return {
        count: result.rows.length,
        leases: result.rows,
    };
}

// ======================================================
// 2. GET ONE LEASE
// ======================================================

async function getLeaseById(userContext, leaseId) {
    validateUserContext(userContext);
    validateLeaseId(leaseId);

    const result = await pool.query(
        `
        SELECT
            l.id AS lease_id,
            l.tenant_id,
            l.unit_id,
            l.property_id,
            l.property_tenant_id,
            l.start_date::text AS start_date,
            l.end_date::text AS end_date,
            l.monthly_rent,
            l.deposit_amount,
            l.status,
            l.created_at,
            l.updated_at,
            l.cancelled_at,
            l.cancelled_by,
            l.cancellation_reason,

            u.full_name AS tenant_name,
            u.email AS tenant_email,

            un.unit_number,

            p.id AS property_id,
            p.property_name,
            p.address AS property_address

        FROM leases l

        JOIN tenant_profiles tp
            ON tp.id = l.tenant_id

        JOIN users u
            ON u.id = tp.user_id

        JOIN units un
            ON un.id = l.unit_id
            AND un.property_id = l.property_id

        JOIN properties p
            ON p.id = l.property_id

        WHERE l.id = $1

        AND (
            $2 = 'platform_admin'

            OR (
                $2 = 'landlord'
                AND EXISTS (
                    SELECT 1
                    FROM landlord_profiles lp
                    WHERE lp.user_id = $3
                    AND lp.id = p.landlord_id
                )
            )

            OR (
                $2 = 'property_manager'
                AND p.is_active = TRUE
                AND EXISTS (
                    SELECT 1
                    FROM property_managers pm
                    WHERE pm.property_id = p.id
                    AND pm.manager_user_id = $3
                    AND pm.revoked_at IS NULL
                    AND pm.status = 'approved'
                )
            )

            OR (
                $2 = 'tenant'
                AND tp.user_id = $3
            )
        )

        LIMIT 1
        `,
        [
            leaseId,
            userContext.role,
            userContext.userId,
        ]
    );

    if (result.rows.length === 0) {
        return null;
    }

    return result.rows[0];
}

// ======================================================
// 3. GET COMPLETE LEASE RENEWAL HISTORY
// ======================================================

async function getLeaseHistory(userContext, leaseId) {
    validateUserContext(userContext);
    validateLeaseId(leaseId);

    // First verify access to the original lease's renewal chain.
    const accessResult = await pool.query(
        `
        WITH RECURSIVE ancestors AS (
            SELECT id, renewal_of_lease_id
            FROM leases
            WHERE id = $1

            UNION ALL

            SELECT previous.id, previous.renewal_of_lease_id
            FROM leases previous
            JOIN ancestors child
                ON child.renewal_of_lease_id = previous.id
        ),

        root_lease AS (
            SELECT id
            FROM ancestors
            WHERE renewal_of_lease_id IS NULL
            LIMIT 1
        )

        SELECT 1
        FROM root_lease r

        JOIN leases l
            ON l.id = r.id

        JOIN units un
            ON un.id = l.unit_id
            AND un.property_id = l.property_id

        JOIN properties p
            ON p.id = l.property_id

        JOIN tenant_profiles tp
            ON tp.id = l.tenant_id

        WHERE
            (
                $2 = 'platform_admin'

                OR (
                    $2 = 'landlord'
                    AND EXISTS (
                        SELECT 1
                        FROM landlord_profiles lp
                        WHERE lp.user_id = $3
                        AND lp.id = p.landlord_id
                    )
                )

                OR (
                    $2 = 'property_manager'
                    AND p.is_active = TRUE
                    AND EXISTS (
                        SELECT 1
                        FROM property_managers pm
                        WHERE pm.property_id = p.id
                        AND pm.manager_user_id = $3
                        AND pm.revoked_at IS NULL
                        AND pm.status = 'approved'
                    )
                )

                OR (
                    $2 = 'tenant'
                    AND tp.user_id = $3
                )
            )
        `,
        [
            leaseId,
            userContext.role,
            userContext.userId,
        ]
    );

    if (accessResult.rows.length === 0) {
        return null;
    }

    // Retrieve every lease in the renewal chain.
    const result = await pool.query(
        `
        WITH RECURSIVE ancestors AS (
            SELECT
                id,
                renewal_of_lease_id,
                0 AS depth
            FROM leases
            WHERE id = $1

            UNION ALL

            SELECT
                previous.id,
                previous.renewal_of_lease_id,
                child.depth + 1
            FROM leases previous
            JOIN ancestors child
                ON child.renewal_of_lease_id = previous.id
        ),

        root_lease AS (
            SELECT id
            FROM ancestors
            ORDER BY depth DESC
            LIMIT 1
        ),

        lease_history AS (
            SELECT
                l.*,
                0 AS renewal_level
            FROM leases l
            JOIN root_lease r
                ON r.id = l.id

            UNION ALL

            SELECT
                next_lease.*,
                previous_lease.renewal_level + 1
            FROM leases next_lease
            JOIN lease_history previous_lease
                ON next_lease.renewal_of_lease_id = previous_lease.id
        )

        SELECT
            lh.id AS lease_id,
            lh.renewal_of_lease_id,
            lh.renewal_level,
            lh.tenant_id,
            lh.unit_id,
            lh.property_id,
            lh.property_tenant_id,
            lh.start_date::text AS start_date,
            lh.end_date::text AS end_date,
            lh.monthly_rent,
            lh.deposit_amount,
            lh.status,
            lh.created_at,
            lh.updated_at,

            u.full_name AS tenant_name,
            u.email AS tenant_email,

            un.unit_number,

            p.property_name,
            p.address AS property_address

        FROM lease_history lh

        JOIN tenant_profiles tp
            ON tp.id = lh.tenant_id

        JOIN users u
            ON u.id = tp.user_id

        JOIN units un
            ON un.id = lh.unit_id
            AND un.property_id = lh.property_id

        JOIN properties p
            ON p.id = lh.property_id

        ORDER BY lh.renewal_level ASC
        `,
        [leaseId]
    );

    return {
        requestedLeaseId: leaseId,
        totalLeases: result.rows.length,
        history: result.rows,
    };
}

module.exports = {
    getLeases,
    getLeaseById,
    getLeaseHistory,
};
