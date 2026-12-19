const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");
const { createAuditLog } = require("../services/auditLogService");

const router = express.Router();

const userIdSchema = z.string().uuid();

const userFiltersSchema = z.object({
    q: z.string().trim().max(100).optional(),
    role: z.enum([
        "platform_admin",
        "landlord",
        "property_manager",
        "tenant",
    ]).optional(),
    status: z.enum(["active", "inactive", "all"]).default("all"),
});

const accountStatusSchema = z.object({
    is_active: z.boolean(),
});

const landlordRejectionSchema = z.object({
    reason: z.string()
        .trim()
        .min(5, "Please provide a rejection reason of at least 5 characters.")
        .max(500, "The rejection reason cannot exceed 500 characters."),
});

// All routes are restricted to authenticated Platform Admins.
router.use(requireAuth);
router.use(requireRole("platform_admin"));

// ==========================================
// GET PLATFORM USERS
// GET /api/admin/users
// ==========================================

router.get("/", async (req, res) => {
    const validation = userFiltersSchema.safeParse(req.query);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid user filters.",
            errors: validation.error.flatten(),
        });
    }

    const { q, role, status } = validation.data;

    const searchTerm = q || null;
    const selectedRole = role || null;

    let activeStatus = null;

    if (status === "active") {
        activeStatus = true;
    } else if (status === "inactive") {
        activeStatus = false;
    }

    try {
        const result = await pool.query(
            `SELECT
                u.id,
                u.full_name,
                u.email,
                u.phone,
                u.role,
                u.is_active,
                u.approval_status,
                u.approved_by,
                u.approved_at,
                u.rejection_reason,
                u.created_at,
                u.updated_at,
                lp.id AS landlord_profile_id
             FROM users u
             LEFT JOIN landlord_profiles lp
                ON lp.user_id = u.id
             WHERE ($1::varchar IS NULL OR u.role = $1)
               AND ($2::boolean IS NULL OR u.is_active = $2)
               AND (
                    $3::varchar IS NULL
                    OR u.full_name ILIKE '%' || $3 || '%'
                    OR u.email ILIKE '%' || $3 || '%'
               )
             ORDER BY u.created_at DESC
             LIMIT 100`,
            [selectedRole, activeStatus, searchTerm]
        );

        return res.status(200).json({
            message: "Platform users retrieved successfully.",
            total: result.rows.length,
            users: result.rows,
        });
    } catch (error) {
        console.error("Get platform users error:", error.message);

        return res.status(500).json({
            message: "Unable to retrieve platform users.",
        });
    }
});

// ==========================================
// GET PENDING LANDLORD APPLICATIONS
// GET /api/admin/users/pending-landlords
// ==========================================

router.get("/pending-landlords", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                u.id,
                u.full_name,
                u.email,
                COALESCE(lp.phone, u.phone) AS phone,
                lp.address,
                u.is_active,
                u.approval_status,
                u.created_at
             FROM users u
             LEFT JOIN landlord_profiles lp
                ON lp.user_id = u.id
             WHERE u.role = 'landlord'
               AND u.approval_status = 'pending'
             ORDER BY u.created_at ASC
             LIMIT 100`
        );

        return res.status(200).json({
            message: "Pending landlord applications retrieved successfully.",
            total: result.rows.length,
            applications: result.rows,
        });
    } catch (error) {
        console.error(
            "Get pending landlord applications error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to retrieve pending landlord applications.",
        });
    }
});

// ==========================================
// GET ONE PLATFORM USER WITH FULL DETAILS
// GET /api/admin/users/:id
// ==========================================

router.get("/:id", async (req, res) => {
    const validation = userIdSchema.safeParse(req.params.id);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid user ID.",
        });
    }

    const userId = req.params.id;

    try {
        // 1. Retrieve account information

        const userResult = await pool.query(
            `SELECT
                id,
                full_name,
                email,
                phone,
                role,
                is_active,
                approval_status,
                approved_by,
                approved_at,
                rejection_reason,
                created_at,
                updated_at
             FROM users
             WHERE id = $1`,
            [userId]
        );

        if (userResult.rows.length === 0) {
            return res.status(404).json({
                message: "User not found.",
            });
        }

        const user = userResult.rows[0];

        // 2. Prepare relationship collections

        let landlordProperties = [];
        let managerAssignments = [];
        let tenantAssociations = [];

        // 3. Retrieve landlord properties

        if (user.role === "landlord") {
            const landlordResult = await pool.query(
                `SELECT
                    p.id,
                    p.property_name,
                    p.description,
                    p.address,
                    p.county,
                    p.town,
                    p.is_active,
                    p.rent_grace_period_days,
                    p.created_at,
                    p.updated_at
                 FROM landlord_profiles lp
                 INNER JOIN properties p
                    ON p.landlord_id = lp.id
                 WHERE lp.user_id = $1
                 ORDER BY p.created_at DESC`,
                [userId]
            );

            landlordProperties = landlordResult.rows;
        }

        // 4. Retrieve manager assignments

        if (user.role === "property_manager") {
            const managerResult = await pool.query(
                `SELECT
                    pm.id AS assignment_id,
                    pm.assigned_at,
                    pm.revoked_at,
                    pm.revoked_by,
                    pm.assigned_by,
                    p.id AS property_id,
                    p.property_name,
                    p.address,
                    p.county,
                    p.town,
                    p.is_active AS property_is_active,
                    CASE
                        WHEN pm.revoked_at IS NOT NULL THEN 'revoked'
                        ELSE pm.status
                    END AS assignment_status
                 FROM property_managers pm
                 INNER JOIN properties p
                    ON p.id = pm.property_id
                 WHERE pm.manager_user_id = $1
                 ORDER BY pm.assigned_at DESC`,
                [userId]
            );

            managerAssignments = managerResult.rows;
        }

        // 5. Retrieve tenant associations

        if (user.role === "tenant") {
            const associationResult = await pool.query(
                `SELECT
                    pt.id AS association_id,
                    pt.status AS association_status,
                    pt.created_at AS associated_at,
                    p.id AS property_id,
                    p.property_name,
                    p.address,
                    p.county,
                    p.town,
                    p.is_active AS property_is_active,
                    tp.id AS tenant_profile_id,
                    tp.phone AS profile_phone
                 FROM tenant_profiles tp
                 INNER JOIN property_tenants pt
                    ON pt.tenant_id = tp.id
                 INNER JOIN properties p
                    ON p.id = pt.property_id
                 WHERE tp.user_id = $1
                 ORDER BY pt.created_at DESC`,
                [userId]
            );

            tenantAssociations = associationResult.rows;

            // 6. Retrieve leases for tenant

            const leaseResult = await pool.query(
                `SELECT
                    l.id AS lease_id,
                    l.property_tenant_id,
                    l.property_id,
                    l.tenant_id,
                    l.unit_id,
                    l.start_date,
                    l.end_date,
                    l.monthly_rent,
                    l.deposit_amount,
                    l.status AS lease_status,
                    l.created_at,
                    l.updated_at,
                    l.cancelled_at,
                    l.cancelled_by,
                    l.cancellation_reason,
                    l.renewal_of_lease_id,
                    u.unit_number,
                    p.property_name
                 FROM leases l
                 INNER JOIN property_tenants pt
                    ON pt.id = l.property_tenant_id
                   AND pt.property_id = l.property_id
                   AND pt.tenant_id = l.tenant_id
                 INNER JOIN units u
                    ON u.id = l.unit_id
                   AND u.property_id = l.property_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN tenant_profiles tp
                    ON tp.id = l.tenant_id
                 WHERE tp.user_id = $1
                 ORDER BY l.created_at DESC`,
                [userId]
            );

            // Attach each lease to its corresponding property association.

            for (const association of tenantAssociations) {
                association.leases = leaseResult.rows.filter(
                    (lease) =>
                        lease.property_tenant_id === association.association_id
                );
            }
        }

        // 7. Retrieve relevant audit history

        const auditResult = await pool.query(
            `SELECT
                al.id,
                al.user_id,
                al.action,
                al.entity_type,
                al.entity_id,
                al.details,
                al.created_at,
                actor.full_name AS performed_by_name,
                actor.email AS performed_by_email
             FROM audit_logs al
             LEFT JOIN users actor
                ON actor.id = al.user_id
             WHERE al.user_id = $1
                OR (
                    al.entity_type = 'user'
                    AND al.entity_id = $1
                )
             ORDER BY al.created_at DESC
             LIMIT 100`,
            [userId]
        );

        // 8. Return complete user details

        return res.status(200).json({
            message: "User details retrieved successfully.",
            user,
            landlordProperties,
            managerAssignments,
            tenantAssociations,
            auditHistory: auditResult.rows,
        });

    } catch (error) {
        console.error(
            "Get platform user details error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to retrieve user details.",
        });
    }
});

// ==========================================
// APPROVE LANDLORD APPLICATION
// PATCH /api/admin/users/:id/approve
// ==========================================

router.patch("/:id/approve", async (req, res) => {
    const idValidation = userIdSchema.safeParse(req.params.id);

    if (!idValidation.success) {
        return res.status(400).json({
            message: "Invalid user ID.",
        });
    }

    const targetUserId = req.params.id;
    const adminId = req.session.userId;
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const userResult = await client.query(
            `SELECT id, full_name, email, role, approval_status
             FROM users
             WHERE id = $1
             FOR UPDATE`,
            [targetUserId]
        );

        if (userResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "User not found.",
            });
        }

        const targetUser = userResult.rows[0];

        if (targetUser.role !== "landlord") {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "Only landlord accounts can be approved through this endpoint.",
            });
        }

        if (targetUser.approval_status !== "pending") {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "This landlord application is not pending review.",
                approval_status: targetUser.approval_status,
            });
        }

        const updateResult = await client.query(
            `UPDATE users
             SET approval_status = 'approved',
                 approved_by = $1,
                 approved_at = NOW(),
                 rejection_reason = NULL,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING
                id,
                full_name,
                email,
                role,
                is_active,
                approval_status,
                approved_by,
                approved_at,
                rejection_reason,
                updated_at`,
            [adminId, targetUserId]
        );

        const updatedUser = updateResult.rows[0];

        await createAuditLog(
            {
                userId: adminId,
                action: "landlord_application_approved",
                entityType: "user",
                entityId: targetUserId,
                details: {
                    target_name: targetUser.full_name,
                    target_email: targetUser.email,
                    previous_status: targetUser.approval_status,
                    new_status: "approved",
                },
            },
            client
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: "Landlord application approved successfully.",
            user: updatedUser,
        });
    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Approve landlord application error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to approve landlord application.",
        });
    } finally {
        client.release();
    }
});

// ==========================================
// REJECT LANDLORD APPLICATION
// PATCH /api/admin/users/:id/reject
// ==========================================

router.patch("/:id/reject", async (req, res) => {
    const idValidation = userIdSchema.safeParse(req.params.id);
    const bodyValidation = landlordRejectionSchema.safeParse(req.body);

    if (!idValidation.success) {
        return res.status(400).json({
            message: "Invalid user ID.",
        });
    }

    if (!bodyValidation.success) {
        return res.status(400).json({
            message: "Please provide a valid rejection reason.",
            errors: bodyValidation.error.flatten(),
        });
    }

    const targetUserId = req.params.id;
    const adminId = req.session.userId;
    const { reason } = bodyValidation.data;
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const userResult = await client.query(
            `SELECT id, full_name, email, role, approval_status
             FROM users
             WHERE id = $1
             FOR UPDATE`,
            [targetUserId]
        );

        if (userResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "User not found.",
            });
        }

        const targetUser = userResult.rows[0];

        if (targetUser.role !== "landlord") {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "Only landlord accounts can be rejected through this endpoint.",
            });
        }

        if (targetUser.approval_status !== "pending") {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "This landlord application is not pending review.",
                approval_status: targetUser.approval_status,
            });
        }

        const updateResult = await client.query(
            `UPDATE users
             SET approval_status = 'rejected',
                 approved_by = NULL,
                 approved_at = NULL,
                 rejection_reason = $1,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING
                id,
                full_name,
                email,
                role,
                is_active,
                approval_status,
                approved_by,
                approved_at,
                rejection_reason,
                updated_at`,
            [reason, targetUserId]
        );

        const updatedUser = updateResult.rows[0];

        await createAuditLog(
            {
                userId: adminId,
                action: "landlord_application_rejected",
                entityType: "user",
                entityId: targetUserId,
                details: {
                    target_name: targetUser.full_name,
                    target_email: targetUser.email,
                    previous_status: targetUser.approval_status,
                    new_status: "rejected",
                    rejection_reason: reason,
                },
            },
            client
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: "Landlord application rejected.",
            user: updatedUser,
        });
    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Reject landlord application error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to reject landlord application.",
        });
    } finally {
        client.release();
    }
});

// ==========================================
// ACTIVATE OR DEACTIVATE USER
// PATCH /api/admin/users/:id/status
// ==========================================

router.patch("/:id/status", async (req, res) => {
    const idValidation = userIdSchema.safeParse(req.params.id);
    const bodyValidation = accountStatusSchema.safeParse(req.body);

    if (!idValidation.success) {
        return res.status(400).json({
            message: "Invalid user ID.",
        });
    }

    if (!bodyValidation.success) {
        return res.status(400).json({
            message: "Please provide a valid account status.",
            errors: bodyValidation.error.flatten(),
        });
    }

    const targetUserId = req.params.id;
    const adminId = req.session.userId;
    const { is_active } = bodyValidation.data;

    // An administrator must not deactivate their own account.

    if (targetUserId === adminId && !is_active) {
        return res.status(400).json({
            message: "You cannot deactivate your own administrator account.",
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // Protect the last-active-Platform-Admin check against
        // concurrent account-status changes.

        await client.query(
            "SELECT pg_advisory_xact_lock($1, $2)",
            [78231, 1]
        );

        const userResult = await client.query(
            `SELECT
                id,
                full_name,
                email,
                role,
                is_active
             FROM users
             WHERE id = $1
             FOR UPDATE`,
            [targetUserId]
        );

        if (userResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "User not found.",
            });
        }

        const targetUser = userResult.rows[0];

        // Prevent removal of the final active Platform Admin.

        if (
            targetUser.role === "platform_admin" &&
            targetUser.is_active &&
            !is_active
        ) {
            const adminCountResult = await client.query(
                `SELECT COUNT(*)::integer AS total
                 FROM users
                 WHERE role = 'platform_admin'
                   AND is_active = TRUE`
            );

            if (adminCountResult.rows[0].total <= 1) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "The last active Platform Admin cannot be deactivated. Activate another Platform Admin first.",
                });
            }
        }

        // Avoid unnecessary database updates and audit entries.

        if (targetUser.is_active === is_active) {
            await client.query("COMMIT");

            return res.status(200).json({
                message: "The account already has the requested status.",
                user: targetUser,
            });
        }

        const updateResult = await client.query(
            `UPDATE users
             SET is_active = $1,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING
                id,
                full_name,
                email,
                role,
                is_active,
                updated_at`,
            [is_active, targetUserId]
        );

        // Invalidate stored sessions when an account is deactivated.

        if (!is_active) {
            await client.query(
                `DELETE FROM user_sessions
                 WHERE sess->>'userId' = $1`,
                [targetUserId]
            );
        }

        const updatedUser = updateResult.rows[0];

        await createAuditLog(
            {
                userId: adminId,
                action: is_active
                    ? "user_account_activated"
                    : "user_account_deactivated",
                entityType: "user",
                entityId: targetUserId,
                details: {
                    target_name: targetUser.full_name,
                    target_email: targetUser.email,
                    target_role: targetUser.role,
                    previous_status: targetUser.is_active,
                    new_status: is_active,
                },
            },
            client
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: is_active
                ? "User account activated successfully."
                : "User account deactivated successfully.",
            user: updatedUser,
        });

    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Update user account status error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to update user account status.",
        });

    } finally {
        client.release();
    }
});

module.exports = router;