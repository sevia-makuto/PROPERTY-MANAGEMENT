
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const {
    createNotification,
    sendNotificationEmail,
} = require("../services/notificationService");

const router = express.Router();

// ==========================================
// AUTHORIZATION
// ==========================================

const managementRoles = [
    "landlord",
    "property_manager",
    "platform_admin",
];

function requireManagementRole(req, res, next) {
    if (!managementRoles.includes(req.session?.role)) {
        return res.status(403).json({
            message: "You are not authorized to manage maintenance requests",
        });
    }

    next();
}

async function hasPropertyAccess(client, userId, role, propertyId) {
    if (role === "platform_admin") {
        return true;
    }

    if (role === "landlord") {
        const result = await client.query(
            `SELECT 1
             FROM properties p
             INNER JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
             WHERE p.id = $1
                AND lp.user_id = $2`,
            [propertyId, userId]
        );

        return result.rows.length > 0;
    }

    if (role === "property_manager") {
        const result = await client.query(
            `SELECT 1
             FROM property_managers pm
             INNER JOIN users u
                ON u.id = pm.manager_user_id
             WHERE pm.property_id = $1
                AND pm.manager_user_id = $2
                AND pm.revoked_at IS NULL
                AND u.is_active = TRUE`,
            [propertyId, userId]
        );

        return result.rows.length > 0;
    }

    return false;
}

// ==========================================
// VALIDATION
// ==========================================

const createMaintenanceSchema = z.object({
    lease_id: z.string().uuid("Invalid lease ID"),

    title: z.string()
        .trim()
        .min(3)
        .max(150),

    description: z.string()
        .trim()
        .min(10),

    category: z.string()
        .trim()
        .min(2)
        .max(50)
        .default("other"),

    priority: z.enum([
        "low",
        "medium",
        "high",
        "urgent",
    ]).default("medium"),
}).strict();

const managementQuerySchema = z.object({
    status: z.enum([
        "open",
        "assigned",
        "in_progress",
        "resolved",
        "closed",
        "rejected",
    ]).optional(),

    priority: z.enum([
        "low",
        "medium",
        "high",
        "urgent",
    ]).optional(),

    property_id: z.string().uuid().optional(),

    limit: z.coerce.number()
        .int()
        .min(1)
        .max(100)
        .default(20),

    offset: z.coerce.number()
        .int()
        .min(0)
        .default(0),
}).strict();

const assignMaintenanceSchema = z.object({
    assignee_user_id: z.string().uuid(
        "Invalid property manager user ID"
    ),
}).strict();


const updateStatusSchema = z.object({
    status: z.enum([
        "in_progress",
        "resolved",
    ]),

    resolution_notes: z.string()
        .trim()
        .max(2000)
        .optional(),
}).strict();

const verifyMaintenanceSchema = z.object({
    decision: z.enum([
        "confirm",
        "not_fixed",
    ]),

    reason: z.string()
        .trim()
        .max(1000)
        .optional(),
}).strict();


// ==========================================
// TENANT: SUBMIT MAINTENANCE REQUEST
// ==========================================

router.post(
    "/requests",
    requireAuth,
    async (req, res) => {

        if (req.session.role !== "tenant") {
            return res.status(403).json({
                message: "Only tenants can submit maintenance requests",
            });
        }

        const validation = createMaintenanceSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const {
            lease_id,
            title,
            description,
            category,
            priority,
        } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const tenantResult = await client.query(
                `SELECT id
                 FROM tenant_profiles
                 WHERE user_id = $1`,
                [req.session.userId]
            );

            if (tenantResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Your account does not have a tenant profile",
                });
            }

            const tenantId = tenantResult.rows[0].id;

            const leaseResult = await client.query(
                `SELECT
                    l.id,
                    l.property_id,
                    p.property_name,
                    lp.user_id AS landlord_user_id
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
                 INNER JOIN landlord_profiles lp
                    ON lp.id = p.landlord_id
                 WHERE l.id = $1
                    AND l.tenant_id = $2
                    AND l.status = 'active'
                    AND pt.status = 'active'
                    AND p.is_active = TRUE
                 FOR UPDATE OF l`,
                [lease_id, tenantId]
            );

            if (leaseResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "No eligible active lease was found for your account",
                });
            }

            const lease = leaseResult.rows[0];

            const requestResult = await client.query(
                `INSERT INTO maintenance_requests (
                    lease_id,
                    submitted_by,
                    title,
                    description,
                    category,
                    priority,
                    status
                )
                VALUES ($1, $2, $3, $4, $5, $6, 'open')
                RETURNING *`,
                [
                    lease.id,
                    req.session.userId,
                    title,
                    description,
                    category,
                    priority,
                ]
            );

            const maintenanceRequest = requestResult.rows[0];

            await client.query(
                `INSERT INTO maintenance_updates (
                    maintenance_request_id,
                    user_id,
                    update_type,
                    message,
                    new_status
                )
                VALUES ($1, $2, 'system', $3, 'open')`,
                [
                    maintenanceRequest.id,
                    req.session.userId,
                    "Maintenance request submitted",
                ]
            );

            const notificationMessage =
                `A tenant submitted a maintenance request for ${lease.property_name}: ${title}`;

            // In-app notification for landlord.
            await createNotification({
                userId: lease.landlord_user_id,
                title: "New maintenance request",
                message: notificationMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: maintenanceRequest.id,
                actionUrl: "/maintenance",
            }, client);

            // Find all currently assigned active property managers.
            const managersResult = await client.query(
                `SELECT DISTINCT pm.manager_user_id
                 FROM property_managers pm
                 INNER JOIN users u
                    ON u.id = pm.manager_user_id
                 WHERE pm.property_id = $1
                    AND pm.revoked_at IS NULL
                    AND u.is_active = TRUE`,
                [lease.property_id]
            );

            // In-app notifications for managers.
            for (const manager of managersResult.rows) {
                await createNotification({
                    userId: manager.manager_user_id,
                    title: "New maintenance request",
                    message: notificationMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: maintenanceRequest.id,
                    actionUrl:"/maintenance",
                }, client);
            }

            // Commit before attempting external email delivery.
            await client.query("COMMIT");

            // Email landlord and active property managers.
            // Email errors are handled inside sendNotificationEmail.
            const emailRecipients = [
                lease.landlord_user_id,
                ...managersResult.rows.map(
                    manager => manager.manager_user_id
                ),
            ];

            await Promise.all(
                [...new Set(emailRecipients)].map(userId =>
                    sendNotificationEmail({
                        userId,
                        title: "New maintenance request",
                        message: notificationMessage,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: maintenanceRequest.id,
                        actionUrl: "/maintenance",
                        requestTitle: title,
                        propertyName: lease.property_name,
                        status: "open",
                    })
                )
            );

            return res.status(201).json({
                message: "Maintenance request submitted successfully",
                request: maintenanceRequest,
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Rollback error:", rollbackError.message);
                }
            }

            console.error("Submit maintenance request error:", error.message);

            return res.status(500).json({
                message: "Failed to submit maintenance request",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ==========================================
// TENANT: VIEW OWN MAINTENANCE REQUESTS
// ==========================================

router.get(
    "/my-requests",
    requireAuth,
    async (req, res) => {

        if (req.session.role !== "tenant") {
            return res.status(403).json({
                message: "Only tenants can view their maintenance requests",
            });
        }

        try {
            const result = await pool.query(
                `SELECT
                    mr.id,
                    mr.lease_id,
                    mr.title,
                    mr.description,
                    mr.category,
                    mr.priority,
                    mr.status,
                    mr.resolution_notes,
                    mr.resolved_at,
                    mr.closed_at,
                    mr.created_at,
                    mr.updated_at,
                    p.property_name,
                    u.unit_number,
                    assigned.full_name AS assigned_to_name
                 FROM maintenance_requests mr
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN tenant_profiles tp
                    ON tp.id = l.tenant_id
                 INNER JOIN units u
                    ON u.id = l.unit_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 LEFT JOIN users assigned
                    ON assigned.id = mr.assigned_to
                 WHERE tp.user_id = $1
                    AND mr.submitted_by = $1
                 ORDER BY mr.created_at DESC`,
                [req.session.userId]
            );

            return res.status(200).json({
                message: "Maintenance requests retrieved successfully",
                requests: result.rows,
                count: result.rows.length,
            });

        } catch (error) {
            console.error("Get tenant maintenance requests error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve maintenance requests",
            });
        }
    }
);

// ==========================================
// LANDLORD / MANAGER / ADMIN:
// VIEW MAINTENANCE REQUESTS
// ==========================================

router.get(
    "/requests",
    requireAuth,
    requireManagementRole,
    async (req, res) => {

        const validation = managementQuerySchema.safeParse(req.query);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid query parameters",
                errors: validation.error.issues,
            });
        }

        const {
            status,
            priority,
            property_id,
            limit,
            offset,
        } = validation.data;

        try {
            const result = await pool.query(
                `SELECT
                    mr.id,
                    mr.lease_id,
                    mr.submitted_by,
                    mr.assigned_to,
                    mr.title,
                    mr.description,
                    mr.category,
                    mr.priority,
                    mr.status,
                    mr.resolution_notes,
                    mr.resolved_at,
                    mr.closed_at,
                    mr.created_at,
                    mr.updated_at,
                    p.id AS property_id,
                    p.property_name,
                    u.unit_number,
                    tenant.full_name AS tenant_name,
                    tenant.email AS tenant_email,
                    assigned.full_name AS assigned_to_name
                 FROM maintenance_requests mr
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN units u
                    ON u.id = l.unit_id
                 INNER JOIN users tenant
                    ON tenant.id = mr.submitted_by
                 LEFT JOIN users assigned
                    ON assigned.id = mr.assigned_to
                 WHERE (
                    $1::uuid IS NULL
                    OR p.id = $1
                 )
                 AND (
                    $2::text IS NULL
                    OR mr.status = $2
                 )
                 AND (
                    $3::text IS NULL
                    OR mr.priority = $3
                 )
                 AND (
                    $4 = 'platform_admin'
                    OR (
                        $4 = 'landlord'
                        AND EXISTS (
                            SELECT 1
                            FROM landlord_profiles lp
                            WHERE lp.id = p.landlord_id
                                AND lp.user_id = $5
                        )
                    )
                    OR (
                        $4 = 'property_manager'
                        AND EXISTS (
                            SELECT 1
                            FROM property_managers pm
                            INNER JOIN users manager
                                ON manager.id = pm.manager_user_id
                            WHERE pm.property_id = p.id
                                AND pm.manager_user_id = $5
                                AND pm.revoked_at IS NULL
                                AND manager.is_active = TRUE
                        )
                    )
                 )
                 ORDER BY mr.created_at DESC
                 LIMIT $6 OFFSET $7`,
                [
                    property_id || null,
                    status || null,
                    priority || null,
                    req.session.role,
                    req.session.userId,
                    limit,
                    offset,
                ]
            );

            return res.status(200).json({
                message: "Maintenance requests retrieved successfully",
                requests: result.rows,
                pagination: {
                    limit,
                    offset,
                    count: result.rows.length,
                },
            });

        } catch (error) {
            console.error("Get management maintenance requests error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve maintenance requests",
            });
        }
    }
);

// ==========================================
// LANDLORD / MANAGER / ADMIN:
// VIEW ONE MAINTENANCE REQUEST
// ==========================================

router.get(
    "/requests/:id",
    requireAuth,
    requireManagementRole,
    async (req, res) => {

        const idValidation = z.string().uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        try {
            const result = await pool.query(
                `SELECT
                    mr.*,
                    l.property_id,
                    l.tenant_id,
                    p.property_name,
                    p.landlord_id,
                    u.unit_number,
                    tenant.full_name AS tenant_name,
                    tenant.email AS tenant_email,
                    assigned.full_name AS assigned_to_name
                 FROM maintenance_requests mr
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN units u
                    ON u.id = l.unit_id
                 INNER JOIN users tenant
                    ON tenant.id = mr.submitted_by
                 LEFT JOIN users assigned
                    ON assigned.id = mr.assigned_to
                 WHERE mr.id = $1`,
                [idValidation.data]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Maintenance request not found",
                });
            }

            const request = result.rows[0];

            const allowed = await hasPropertyAccess(
                pool,
                req.session.userId,
                req.session.role,
                request.property_id
            );

            if (!allowed) {
                return res.status(403).json({
                    message: "You do not have access to this property's maintenance requests",
                });
            }

            const updatesResult = await pool.query(
                `SELECT
                    mu.id,
                    mu.user_id,
                    mu.update_type,
                    mu.message,
                    mu.previous_status,
                    mu.new_status,
                    mu.created_at,
                    u.full_name AS updated_by_name
                 FROM maintenance_updates mu
                 INNER JOIN users u
                    ON u.id = mu.user_id
                 WHERE mu.maintenance_request_id = $1
                 ORDER BY mu.created_at ASC`,
                [request.id]
            );

            const attachmentsResult = await pool.query(
                `SELECT
                    id,
                    uploaded_by,
                    file_name,
                    mime_type,
                    file_size_bytes,
                    created_at
                 FROM maintenance_attachments
                 WHERE maintenance_request_id = $1
                 ORDER BY created_at ASC`,
                [request.id]
            );

            return res.status(200).json({
                message: "Maintenance request retrieved successfully",
                request,
                updates: updatesResult.rows,
                attachments: attachmentsResult.rows,
            });

        } catch (error) {
            console.error("Get maintenance request details error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve maintenance request",
            });
        }
    }
);

// ==========================================
// LANDLORD / MANAGER / ADMIN:
// ASSIGN MAINTENANCE REQUEST
// ==========================================

router.patch(
    "/requests/:id/assign",
    requireAuth,
    requireManagementRole,
    async (req, res) => {

        const idValidation = z.string().uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        const validation = assignMaintenanceSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const { assignee_user_id } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const requestResult = await client.query(
                `SELECT
                    mr.id,
                    mr.title,
                    mr.status,
                    mr.assigned_to,
                    mr.submitted_by,
                    l.property_id,
                    p.property_name
                 FROM maintenance_requests mr
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 WHERE mr.id = $1
                 FOR UPDATE OF mr`,
                [idValidation.data]
            );

            if (requestResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Maintenance request not found",
                });
            }

            const request = requestResult.rows[0];

            const allowed = await hasPropertyAccess(
                client,
                req.session.userId,
                req.session.role,
                request.property_id
            );

            if (!allowed) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "You do not have permission to assign requests for this property",
                });
            }

            if (!["open", "assigned"].includes(request.status)) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Only open or assigned maintenance requests can be assigned",
                });
            }

            const assigneeResult = await client.query(
                `SELECT u.id, u.full_name, u.email
                 FROM users u
                 INNER JOIN property_managers pm
                    ON pm.manager_user_id = u.id
                 WHERE u.id = $1
                    AND u.role = 'property_manager'
                    AND u.is_active = TRUE
                    AND pm.property_id = $2
                    AND pm.revoked_at IS NULL
                 FOR UPDATE OF pm`,
                [assignee_user_id, request.property_id]
            );

            if (assigneeResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(400).json({
                    message: "The selected user is not an active manager assigned to this property",
                });
            }

            const assignee = assigneeResult.rows[0];

            const previousStatus = request.status;

            const updateResult = await client.query(
                `UPDATE maintenance_requests
                 SET assigned_to = $1,
                     status = 'assigned',
                     updated_at = NOW()
                 WHERE id = $2
                 RETURNING *`,
                [assignee.id, request.id]
            );

            const updatedRequest = updateResult.rows[0];

            await client.query(
                `INSERT INTO maintenance_updates (
                    maintenance_request_id,
                    user_id,
                    update_type,
                    message,
                    previous_status,
                    new_status
                )
                VALUES ($1, $2, 'assignment', $3, $4, 'assigned')`,
                [
                    request.id,
                    req.session.userId,
                    `Maintenance request assigned to ${assignee.full_name}`,
                    previousStatus,
                ]
            );

            const tenantMessage =
                `Your maintenance request "${request.title}" for ${request.property_name} has been assigned.`;

            const managerMessage =
                `You have been assigned "${request.title}" at ${request.property_name}.`;

            await createNotification({
                userId: request.submitted_by,
                title: "Maintenance request assigned",
                message: tenantMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl:"/tenant/maintenance" ,
            }, client);

            await createNotification({
                userId: assignee.id,
                title: "Maintenance request assigned to you",
                message: managerMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: "/maintenance",
            }, client);

            await client.query("COMMIT");

            // Send emails after the transaction commits.
            await Promise.all([
                sendNotificationEmail({
                    userId: request.submitted_by,
                    title: "Maintenance request assigned",
                    message: tenantMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: "/tenant/maintenance",
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: "assigned",
                }),

                sendNotificationEmail({
                    userId: assignee.id,
                    title: "Maintenance request assigned to you",
                    message: managerMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: "/maintenance",
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: "assigned",
                }),
            ]);

            return res.status(200).json({
                message: "Maintenance request assigned successfully",
                request: updatedRequest,
                assignee: {
                    id: assignee.id,
                    full_name: assignee.full_name,
                    email: assignee.email,
                },
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Rollback error:", rollbackError.message);
                }
            }

            console.error("Assign maintenance request error:", error.message);

            return res.status(500).json({
                message: "Failed to assign maintenance request",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ==========================================
// LANDLORD / ASSIGNED MANAGER / ADMIN:
// UPDATE MAINTENANCE STATUS
// ==========================================


router.patch(
    "/requests/:id/status",
    requireAuth,
    requireManagementRole,
    async (req, res) => {

        const idValidation = z.string().uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        const validation = updateStatusSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const {
            status: newStatus,
            resolution_notes,
        } = validation.data;

        if (
            newStatus === "resolved" &&
            (!resolution_notes || resolution_notes.length < 5)
        ) {
            return res.status(400).json({
                message: "Resolution notes are required and must contain at least 5 characters",
            });
        }

        let client;

        try {
            client = await pool.connect();
            await client.query("BEGIN");

            const requestResult = await client.query(
                `SELECT
                    mr.id,
                    mr.title,
                    mr.status,
                    mr.assigned_to,
                    mr.submitted_by,
                    l.property_id,
                    p.property_name,
                    p.landlord_id,
                    lp.user_id AS landlord_user_id
                 FROM maintenance_requests mr
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN landlord_profiles lp
                    ON lp.id = p.landlord_id
                 WHERE mr.id = $1
                 FOR UPDATE OF mr`,
                [idValidation.data]
            );

            if (requestResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Maintenance request not found",
                });
            }

            const request = requestResult.rows[0];

            const allowed = await hasPropertyAccess(
                client,
                req.session.userId,
                req.session.role,
                request.property_id
            );

            if (!allowed) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "You do not have access to this property's maintenance requests",
                });
            }

            // A property manager must be assigned to this request.
            if (
                req.session.role === "property_manager" &&
                request.assigned_to !== req.session.userId
            ) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Only the manager assigned to this request can update its progress",
                });
            }

            // Management users cannot close maintenance requests.
            const validTransitions = {
                assigned: ["in_progress"],
                in_progress: ["resolved"],
            };

            if (
                !validTransitions[request.status] ||
                !validTransitions[request.status].includes(newStatus)
            ) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: `Cannot change a request from ${request.status} to ${newStatus}`,
                });
            }

           
const updateResult = await client.query(
    `UPDATE maintenance_requests
     SET status = $1,
         resolution_notes = COALESCE($2, resolution_notes),
         resolved_at = CASE
            WHEN $3 = TRUE THEN NOW()
            ELSE resolved_at
         END,
         updated_at = NOW()
     WHERE id = $4
     RETURNING *`,
    [
        newStatus,
        resolution_notes || null,
        newStatus === "resolved",
        request.id,
    ]
);


            const updatedRequest = updateResult.rows[0];

            const updateMessage =
                newStatus === "in_progress"
                    ? "Maintenance work has started"
                    : `Maintenance completion report submitted: ${resolution_notes}`;

            await client.query(
                `INSERT INTO maintenance_updates (
                    maintenance_request_id,
                    user_id,
                    update_type,
                    message,
                    previous_status,
                    new_status
                )
                VALUES ($1, $2, 'status_change', $3, $4, $5)`,
                [
                    request.id,
                    req.session.userId,
                    updateMessage,
                    request.status,
                    newStatus,
                ]
            );

            const tenantMessage =
                newStatus === "resolved"
                    ? `The maintenance work for "${request.title}" at ${request.property_name} has been reported as complete. Please inspect the work and confirm whether it is fixed.`
                    : `Maintenance work has started on "${request.title}" at ${request.property_name}.`;

            await createNotification({
                userId: request.submitted_by,
                title: newStatus === "resolved"
                    ? "Please verify completed maintenance"
                    : "Maintenance work started",
                message: tenantMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: "/tenant/maintenance",
            }, client);

            // Notify the landlord when the manager submits a report.
            if (newStatus === "resolved") {
                await createNotification({
                    userId: request.landlord_user_id,
                    title: "Maintenance completion report submitted",
                    message: `The assigned manager has submitted a completion report for "${request.title}" at ${request.property_name}.`,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: "/maintenance",
                }, client);
            }

            await client.query("COMMIT");

            // Send emails after the transaction commits.
            const emailTasks = [
                sendNotificationEmail({
                    userId: request.submitted_by,
                    title: newStatus === "resolved"
                        ? "Please verify completed maintenance"
                        : "Maintenance work started",
                    message: tenantMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: "/tenant/maintenance",
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: newStatus,
                }),
            ];

            if (newStatus === "resolved") {
                emailTasks.push(
                    sendNotificationEmail({
                        userId: request.landlord_user_id,
                        title: "Maintenance completion report submitted",
                        message: `The assigned manager has submitted a completion report for "${request.title}" at ${request.property_name}.`,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: request.id,
                        actionUrl: "/maintenance",
                        requestTitle: request.title,
                        propertyName: request.property_name,
                        status: newStatus,
                    })
                );
            }

            await Promise.all(emailTasks);

            return res.status(200).json({
                message: "Maintenance request status updated successfully",
                request: updatedRequest,
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Rollback error:", rollbackError.message);
                }
            }

            console.error("Update maintenance status error:", error.message);

            return res.status(500).json({
                message: "Failed to update maintenance request status",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);


// ==========================================
// TENANT: VERIFY MAINTENANCE COMPLETION
// ==========================================

router.patch(
    "/requests/:id/verify",
    requireAuth,
    async (req, res) => {

        if (req.session.role !== "tenant") {
            return res.status(403).json({
                message: "Only tenants can verify maintenance work",
            });
        }

        const idValidation = z.string().uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        const validation = verifyMaintenanceSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const { decision, reason } = validation.data;

        if (
            decision === "not_fixed" &&
            (!reason || reason.length < 5)
        ) {
            return res.status(400).json({
                message: "Please explain why the maintenance work is not fixed. At least 5 characters are required.",
            });
        }

        let client;

        try {
            client = await pool.connect();
            await client.query("BEGIN");

            const requestResult = await client.query(
                `SELECT
                    mr.id,
                    mr.title,
                    mr.status,
                    mr.submitted_by,
                    mr.assigned_to,
                    l.property_id,
                    p.property_name,
                    lp.user_id AS landlord_user_id,
                    assigned.full_name AS manager_name
                 FROM maintenance_requests mr
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN landlord_profiles lp
                    ON lp.id = p.landlord_id
                 LEFT JOIN users assigned
                    ON assigned.id = mr.assigned_to
                 WHERE mr.id = $1
                 FOR UPDATE OF mr`,
                [idValidation.data]
            );

            if (requestResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Maintenance request not found",
                });
            }

            const request = requestResult.rows[0];

            // A tenant can only verify their own submitted request.
            if (request.submitted_by !== req.session.userId) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "You can only verify maintenance requests you submitted",
                });
            }

            // Only resolved requests can be verified.
            if (request.status !== "resolved") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: `This request cannot be verified because its current status is ${request.status}`,
                });
            }

            const newStatus =
                decision === "confirm" ? "closed" : "in_progress";

            const updateMessage =
                decision === "confirm"
                    ? "Tenant confirmed that the maintenance work is complete."
                    : `Tenant reported that the maintenance work is not fixed. Reason: ${reason}`;

            const updateResult = await client.query(
                `UPDATE maintenance_requests
                 SET status = $1,
                     closed_at = CASE
                        WHEN $1 = 'closed' THEN NOW()
                        ELSE NULL
                     END,
                     resolved_at = CASE
                        WHEN $1 = 'in_progress' THEN NULL
                        ELSE resolved_at
                     END,
                     updated_at = NOW()
                 WHERE id = $2
                 RETURNING *`,
                [newStatus, request.id]
            );

            const updatedRequest = updateResult.rows[0];

            await client.query(
                `INSERT INTO maintenance_updates (
                    maintenance_request_id,
                    user_id,
                    update_type,
                    message,
                    previous_status,
                    new_status
                )
                VALUES ($1, $2, 'status_change', $3, $4, $5)`,
                [
                    request.id,
                    req.session.userId,
                    updateMessage,
                    "resolved",
                    newStatus,
                ]
            );

            const landlordMessage =
                decision === "confirm"
                    ? `The tenant confirmed that maintenance work for "${request.title}" at ${request.property_name} is complete.`
                    : `The tenant reported that maintenance work for "${request.title}" at ${request.property_name} is not fixed. Reason: ${reason}`;

            await createNotification({
                userId: request.landlord_user_id,
                title: decision === "confirm"
                    ? "Maintenance work confirmed by tenant"
                    : "Tenant reported unresolved maintenance",
                message: landlordMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: "/maintenance",
            }, client);

            // Notify the assigned manager when the tenant rejects the work.
            if (
                decision === "not_fixed" &&
                request.assigned_to
            ) {
                await createNotification({
                    userId: request.assigned_to,
                    title: "Maintenance work needs further attention",
                    message: `The tenant reported that "${request.title}" is not fixed. Reason: ${reason}`,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: "/maintenance",
                }, client);
            }

            await client.query("COMMIT");

            const emailTasks = [
                sendNotificationEmail({
                    userId: request.landlord_user_id,
                    title: decision === "confirm"
                        ? "Maintenance work confirmed by tenant"
                        : "Tenant reported unresolved maintenance",
                    message: landlordMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: "/maintenance",
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: newStatus,
                }),
            ];

            if (
                decision === "not_fixed" &&
                request.assigned_to
            ) {
                emailTasks.push(
                    sendNotificationEmail({
                        userId: request.assigned_to,
                        title: "Maintenance work needs further attention",
                        message: `The tenant reported that "${request.title}" is not fixed. Reason: ${reason}`,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: request.id,
                        actionUrl: "/maintenance",
                        requestTitle: request.title,
                        propertyName: request.property_name,
                        status: newStatus,
                    })
                );
            }

            await Promise.all(emailTasks);

            return res.status(200).json({
                message: decision === "confirm"
                    ? "Maintenance work confirmed successfully. Request closed."
                    : "Your feedback has been submitted. Maintenance work will continue.",
                request: updatedRequest,
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Rollback error:", rollbackError.message);
                }
            }

            console.error("Verify maintenance error:", error.message);

            return res.status(500).json({
                message: "Failed to submit maintenance verification",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);



module.exports = router;
