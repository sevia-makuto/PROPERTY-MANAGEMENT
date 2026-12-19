
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireApprovedLandlord = require("../middleware/requireApprovedLandlord");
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
                AND pm.status = 'approved'
                AND pm.revoked_at IS NULL
                AND u.is_active = TRUE`,
            [propertyId, userId]
        );

        return result.rows.length > 0;
    }

    return false;
}

function requestUrl(requestId, tenant = false) {
    const base = tenant ? "/tenant/maintenance" : "/maintenance";
    return `${base}?requestId=${requestId}`;
}

async function notifyUser(client, details) {
    await createNotification(details, client);
}

async function emailUser(details) {
    await sendNotificationEmail(details);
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
        "awaiting_landlord_approval",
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

const assignMaintenanceSchema = z.discriminatedUnion(
    "handler_type",
    [
        z.object({
            handler_type: z.literal("landlord"),
        }).strict(),

        z.object({
            handler_type: z.literal("property_manager"),
            assignee_user_id: z.string().uuid(),
        }).strict(),

        z.object({
            handler_type: z.literal("external_worker"),

            external_worker_name: z.string()
                .trim()
                .min(2)
                .max(150),

            external_worker_phone: z.string()
                .trim()
                .max(30)
                .optional()
                .nullable(),
        }).strict(),
    ]
);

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

const finalReviewSchema = z.object({
    decision: z.enum([
        "approve",
        "reject",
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

            const actionUrl = requestUrl(maintenanceRequest.id);

            await notifyUser(client, {
                userId: lease.landlord_user_id,
                title: "New maintenance request",
                message: notificationMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: maintenanceRequest.id,
                actionUrl,
            });

            const managersResult = await client.query(
                `SELECT DISTINCT pm.manager_user_id
                 FROM property_managers pm
                 INNER JOIN users u
                    ON u.id = pm.manager_user_id
                 WHERE pm.property_id = $1
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                    AND u.is_active = TRUE`,
                [lease.property_id]
            );

            for (const manager of managersResult.rows) {
                await notifyUser(client, {
                    userId: manager.manager_user_id,
                    title: "New maintenance request",
                    message: notificationMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: maintenanceRequest.id,
                    actionUrl,
                });
            }

            await client.query("COMMIT");

            const recipients = [
                lease.landlord_user_id,
                ...managersResult.rows.map(
                    manager => manager.manager_user_id
                ),
            ];

            await Promise.all(
                [...new Set(recipients)].map(userId =>
                    emailUser({
                        userId,
                        title: "New maintenance request",
                        message: notificationMessage,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: maintenanceRequest.id,
                        actionUrl,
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
            if (client) client.release();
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
                    mr.handler_type,
                    mr.external_worker_name,
                    mr.external_worker_phone,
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
// LANDLORD / MANAGER / ADMIN: VIEW REQUESTS
// ==========================================

router.get(
    "/requests",
    requireAuth,
      requireApprovedLandlord,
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
                    mr.handler_type,
                    mr.external_worker_name,
                    mr.external_worker_phone,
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
                    $1::uuid IS NULL OR p.id = $1
                 )
                 AND (
                    $2::text IS NULL OR mr.status = $2
                 )
                 AND (
                    $3::text IS NULL OR mr.priority = $3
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
                                AND pm.status = 'approved'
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
// LANDLORD / MANAGER / ADMIN: VIEW ONE REQUEST
// ==========================================

router.get(
    "/requests/:id",
    requireAuth,
      requireApprovedLandlord,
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
// LANDLORD ONLY: ASSIGN A HANDLER
// ==========================================

router.patch(
    "/requests/:id/assign",
    requireAuth,
     requireApprovedLandlord,
    async (req, res) => {
        if (req.session.role !== "landlord") {
            return res.status(403).json({
                message: "Only the property's landlord can assign a maintenance handler",
            });
        }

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

        const assignment = validation.data;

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
                    message: "You do not own this property's maintenance requests",
                });
            }

            if (!["open", "assigned"].includes(request.status)) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Only open or assigned requests can be reassigned",
                });
            }

            let assignedTo = null;
            let externalName = null;
            let externalPhone = null;
            let handlerName = "";

            if (assignment.handler_type === "landlord") {
                assignedTo = req.session.userId;
                handlerName = "the landlord";
            }

            if (assignment.handler_type === "property_manager") {
                const managerResult = await client.query(
                    `SELECT u.id, u.full_name, u.email
                     FROM users u
                     INNER JOIN property_managers pm
                        ON pm.manager_user_id = u.id
                     WHERE u.id = $1
                        AND u.role = 'property_manager'
                        AND u.is_active = TRUE
                        AND pm.property_id = $2
                        AND pm.status = 'approved'
                        AND pm.revoked_at IS NULL
                     FOR UPDATE OF pm`,
                    [
                        assignment.assignee_user_id,
                        request.property_id,
                    ]
                );

                if (managerResult.rows.length === 0) {
                    await client.query("ROLLBACK");

                    return res.status(400).json({
                        message: "The selected user is not an active manager assigned to this property",
                    });
                }

                assignedTo = managerResult.rows[0].id;
                handlerName = managerResult.rows[0].full_name;
            }

            if (assignment.handler_type === "external_worker") {
                externalName = assignment.external_worker_name;
                externalPhone = assignment.external_worker_phone || null;
                handlerName = externalName;
            }

            const updateResult = await client.query(
                `UPDATE maintenance_requests
                 SET handler_type = $1,
                     assigned_to = $2,
                     assigned_by = $3,
                     assigned_at = NOW(),
                     external_worker_name = $4,
                     external_worker_phone = $5,
                     status = 'assigned',
                     updated_at = NOW()
                 WHERE id = $6
                 RETURNING *`,
                [
                    assignment.handler_type,
                    assignedTo,
                    req.session.userId,
                    externalName,
                    externalPhone,
                    request.id,
                ]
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
                    `Maintenance request assigned to ${handlerName}`,
                    request.status,
                ]
            );

            const tenantMessage =
                `Your maintenance request "${request.title}" for ${request.property_name} has been assigned to ${handlerName}.`;

            await notifyUser(client, {
                userId: request.submitted_by,
                title: "Maintenance request assigned",
                message: tenantMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: requestUrl(request.id, true),
            });

            // External workers do not receive Manageasy account notifications.
            if (assignment.handler_type === "property_manager") {
                const managerMessage =
                    `You have been assigned "${request.title}" at ${request.property_name}.`;

                await notifyUser(client, {
                    userId: assignedTo,
                    title: "Maintenance request assigned to you",
                    message: managerMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id),
                });
            }

            await client.query("COMMIT");

            const emailTasks = [
                emailUser({
                    userId: request.submitted_by,
                    title: "Maintenance request assigned",
                    message: tenantMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id, true),
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: "assigned",
                }),
            ];

            if (assignment.handler_type === "property_manager") {
                emailTasks.push(
                    emailUser({
                        userId: assignedTo,
                        title: "Maintenance request assigned to you",
                        message: `You have been assigned "${request.title}" at ${request.property_name}.`,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: request.id,
                        actionUrl: requestUrl(request.id),
                        requestTitle: request.title,
                        propertyName: request.property_name,
                        status: "assigned",
                    })
                );
            }

            await Promise.all(emailTasks);

            return res.status(200).json({
                message: "Maintenance request assigned successfully",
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

            console.error("Assign maintenance request error:", error.message);

            return res.status(500).json({
                message: "Failed to assign maintenance request",
            });

        } finally {
            if (client) client.release();
        }
    }
);


// ==========================================
// LANDLORD / ASSIGNED MANAGER:
// START WORK OR REPORT COMPLETION
// ==========================================

router.patch(
    "/requests/:id/status",
    requireAuth,
      requireApprovedLandlord,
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
                message: "Completion notes are required and must contain at least 5 characters",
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
                    mr.handler_type,
                    mr.assigned_to,
                    mr.submitted_by,
                    l.property_id,
                    p.property_name,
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

            if (req.session.role === "property_manager") {
                if (
                    request.handler_type !== "property_manager" ||
                    request.assigned_to !== req.session.userId
                ) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        message: "Only the manager assigned to this request can update its progress",
                    });
                }
            }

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
                        WHEN $1 = 'resolved' THEN NOW()
                        ELSE resolved_at
                     END,
                     closed_at = NULL,
                     updated_at = NOW()
                 WHERE id = $3
                 RETURNING *`,
                [
                    newStatus,
                    resolution_notes || null,
                    request.id,
                ]
            );

            const updatedRequest = updateResult.rows[0];

            const updateMessage = newStatus === "in_progress"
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
                VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                    request.id,
                    req.session.userId,
                    newStatus === "resolved" ? "work_completion" : "status_change",
                    updateMessage,
                    request.status,
                    newStatus,
                ]
            );

            const tenantMessage = newStatus === "resolved"
                ? `The maintenance work for "${request.title}" at ${request.property_name} has been reported as complete. Please inspect the work and confirm whether it is fixed.`
                : `Maintenance work has started on "${request.title}" at ${request.property_name}.`;

            await notifyUser(client, {
                userId: request.submitted_by,
                title: newStatus === "resolved"
                    ? "Please verify completed maintenance"
                    : "Maintenance work started",
                message: tenantMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: requestUrl(request.id, true),
            });

            if (newStatus === "resolved") {
                await notifyUser(client, {
                    userId: request.landlord_user_id,
                    title: "Maintenance completion report submitted",
                    message: `A completion report has been submitted for "${request.title}" at ${request.property_name}.`,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id),
                });
            }

            await client.query("COMMIT");

            const emailTasks = [
                emailUser({
                    userId: request.submitted_by,
                    title: newStatus === "resolved"
                        ? "Please verify completed maintenance"
                        : "Maintenance work started",
                    message: tenantMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id, true),
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: newStatus,
                }),
            ];

            if (newStatus === "resolved") {
                emailTasks.push(
                    emailUser({
                        userId: request.landlord_user_id,
                        title: "Maintenance completion report submitted",
                        message: `A completion report has been submitted for "${request.title}" at ${request.property_name}.`,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: request.id,
                        actionUrl: requestUrl(request.id),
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
            if (client) client.release();
        }
    }
);


// ==========================================
// TENANT: VERIFY COMPLETED WORK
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
                    mr.handler_type,
                    l.property_id,
                    p.property_name,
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

            if (request.submitted_by !== req.session.userId) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "You can only verify maintenance requests you submitted",
                });
            }

            if (request.status !== "resolved") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: `This request cannot be verified because its current status is ${request.status}`,
                });
            }

            // Tenant confirmation does NOT close the request.
            const newStatus = decision === "confirm"
                ? "awaiting_landlord_approval"
                : "in_progress";

            const updateMessage = decision === "confirm"
                ? "Tenant confirmed that the maintenance work is complete. Awaiting landlord's final approval."
                : `Tenant reported that the maintenance work is not fixed. Reason: ${reason}`;

            const updateResult = await client.query(
                `UPDATE maintenance_requests
                 SET status = $1,
                     closed_at = NULL,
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
                VALUES ($1, $2, 'tenant_verification', $3, 'resolved', $4)`,
                [
                    request.id,
                    req.session.userId,
                    updateMessage,
                    newStatus,
                ]
            );

            const landlordMessage = decision === "confirm"
                ? `The tenant confirmed that "${request.title}" at ${request.property_name} is fixed. Your final approval is required before the request can be closed.`
                : `The tenant reported that "${request.title}" at ${request.property_name} is not fixed. Reason: ${reason}`;

            await notifyUser(client, {
                userId: request.landlord_user_id,
                title: decision === "confirm"
                    ? "Maintenance awaiting your final approval"
                    : "Tenant reported unresolved maintenance",
                message: landlordMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: requestUrl(request.id),
            });

            if (
                decision === "not_fixed" &&
                request.handler_type === "property_manager" &&
                request.assigned_to
            ) {
                await notifyUser(client, {
                    userId: request.assigned_to,
                    title: "Maintenance work needs further attention",
                    message: `The tenant reported that "${request.title}" is not fixed. Reason: ${reason}`,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id),
                });
            }

            await client.query("COMMIT");

            const emailTasks = [
                emailUser({
                    userId: request.landlord_user_id,
                    title: decision === "confirm"
                        ? "Maintenance awaiting your final approval"
                        : "Tenant reported unresolved maintenance",
                    message: landlordMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id),
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: newStatus,
                }),
            ];

            if (
                decision === "not_fixed" &&
                request.handler_type === "property_manager" &&
                request.assigned_to
            ) {
                emailTasks.push(
                    emailUser({
                        userId: request.assigned_to,
                        title: "Maintenance work needs further attention",
                        message: `The tenant reported that "${request.title}" is not fixed. Reason: ${reason}`,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: request.id,
                        actionUrl: requestUrl(request.id),
                        requestTitle: request.title,
                        propertyName: request.property_name,
                        status: newStatus,
                    })
                );
            }

            await Promise.all(emailTasks);

            return res.status(200).json({
                message: decision === "confirm"
                    ? "Your confirmation has been submitted. The request is now awaiting the landlord's final approval."
                    : "Your feedback has been submitted. Maintenance work must continue.",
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
            if (client) client.release();
        }
    }
);


// ==========================================
// LANDLORD ONLY: FINAL APPROVAL OR REJECTION
// ==========================================

router.patch(
    "/requests/:id/final-review",
    requireAuth,
     requireApprovedLandlord,
    async (req, res) => {
        if (req.session.role !== "landlord") {
            return res.status(403).json({
                message: "Only the property's landlord can give final maintenance approval",
            });
        }

        const idValidation = z.string().uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        const validation = finalReviewSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const { decision, reason } = validation.data;

        if (
            decision === "reject" &&
            (!reason || reason.length < 5)
        ) {
            return res.status(400).json({
                message: "A rejection reason of at least 5 characters is required",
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
                    mr.handler_type,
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
                    message: "You do not own this property's maintenance requests",
                });
            }

            if (request.status !== "awaiting_landlord_approval") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Only requests awaiting landlord approval can receive a final review",
                });
            }

            const newStatus = decision === "approve"
                ? "closed"
                : "in_progress";

            const updateMessage = decision === "approve"
                ? "Landlord gave final approval. Maintenance request closed."
                : `Landlord rejected the completion report. Reason: ${reason}`;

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
                    "awaiting_landlord_approval",
                    newStatus,
                ]
            );

            const tenantMessage = decision === "approve"
                ? `The landlord has approved the completed maintenance work for "${request.title}" at ${request.property_name}. The request is now closed.`
                : `The landlord has rejected the completion report for "${request.title}" at ${request.property_name}. Further work is required. Reason: ${reason}`;

            await notifyUser(client, {
                userId: request.submitted_by,
                title: decision === "approve"
                    ? "Maintenance request closed"
                    : "Maintenance work requires further attention",
                message: tenantMessage,
                notificationType: "maintenance",
                entityType: "maintenance_request",
                entityId: request.id,
                actionUrl: requestUrl(request.id, true),
            });

            if (
                request.handler_type === "property_manager" &&
                request.assigned_to
            ) {
                await notifyUser(client, {
                    userId: request.assigned_to,
                    title: decision === "approve"
                        ? "Maintenance work approved"
                        : "Maintenance completion was rejected",
                    message: decision === "approve"
                        ? `The landlord approved your completion report for "${request.title}".`
                        : `The landlord rejected the completion report for "${request.title}". Reason: ${reason}`,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id),
                });
            }

            await client.query("COMMIT");

            const emailTasks = [
                emailUser({
                    userId: request.submitted_by,
                    title: decision === "approve"
                        ? "Maintenance request closed"
                        : "Maintenance work requires further attention",
                    message: tenantMessage,
                    notificationType: "maintenance",
                    entityType: "maintenance_request",
                    entityId: request.id,
                    actionUrl: requestUrl(request.id, true),
                    requestTitle: request.title,
                    propertyName: request.property_name,
                    status: newStatus,
                }),
            ];

            if (
                request.handler_type === "property_manager" &&
                request.assigned_to
            ) {
                emailTasks.push(
                    emailUser({
                        userId: request.assigned_to,
                        title: decision === "approve"
                            ? "Maintenance work approved"
                            : "Maintenance completion was rejected",
                        message: decision === "approve"
                            ? `The landlord approved your completion report for "${request.title}".`
                            : `The landlord rejected the completion report for "${request.title}". Reason: ${reason}`,
                        notificationType: "maintenance",
                        entityType: "maintenance_request",
                        entityId: request.id,
                        actionUrl: requestUrl(request.id),
                        requestTitle: request.title,
                        propertyName: request.property_name,
                        status: newStatus,
                    })
                );
            }

            await Promise.all(emailTasks);

            return res.status(200).json({
                message: decision === "approve"
                    ? "Maintenance request has received final approval and is now closed."
                    : "Completion report rejected. The maintenance request has been reopened for further work.",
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

            console.error("Final maintenance review error:", error.message);

            return res.status(500).json({
                message: "Failed to complete maintenance final review",
            });

        } finally {
            if (client) client.release();
        }
    }
);


module.exports = router;
