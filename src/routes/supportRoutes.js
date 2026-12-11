
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const router = express.Router();

// ==========================================
// ADMIN AUTHORIZATION
// ==========================================

// Only platform administrators can manage the support queue.
function requirePlatformAdmin(req, res, next) {
    if (req.session.role !== "platform_admin") {
        return res.status(403).json({
            message: "Access denied. Platform administrator privileges required.",
        });
    }

    next();
}

// ==========================================
// VALIDATION
// ==========================================

const createTicketSchema = z.object({
    subject: z.string()
        .trim()
        .min(5, "Subject must contain at least 5 characters")
        .max(200),

    category: z.enum([
        "account_login",
        "property_management",
        "tenants",
        "leases",
        "rent_payments",
        "maintenance_module",
        "technical_issue",
        "other",
    ]),

    description: z.string()
        .trim()
        .min(10, "Description must contain at least 10 characters")
        .max(10000),

    priority: z.enum([
        "low",
        "normal",
        "high",
        "urgent",
    ]).default("normal"),
}).strict();

const paginationSchema = z.object({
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

const createMessageSchema = z.object({
    message: z.string()
        .trim()
        .min(1, "Message cannot be empty")
        .max(5000, "Message cannot exceed 5000 characters"),
}).strict();

const adminTicketFilterSchema = z.object({
    limit: z.coerce.number()
        .int()
        .min(1)
        .max(100)
        .default(20),

    offset: z.coerce.number()
        .int()
        .min(0)
        .default(0),

    status: z.enum([
        "open",
        "in_progress",
        "waiting_for_user",
        "resolved",
        "closed",
    ]).optional(),

    priority: z.enum([
        "low",
        "normal",
        "high",
        "urgent",
    ]).optional(),

    category: z.enum([
        "account_login",
        "property_management",
        "tenants",
        "leases",
        "rent_payments",
        "maintenance_module",
        "technical_issue",
        "other",
    ]).optional(),
}).strict();

const updateTicketStatusSchema = z.object({
    status: z.enum([
        "open",
        "in_progress",
        "waiting_for_user",
        "resolved",
        "closed",
    ]),
}).strict();

// ==========================================
// USER: SUBMIT SUPPORT TICKET
// ==========================================

router.post(
    "/tickets",
    requireAuth,
    async (req, res) => {

        const validation = createTicketSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const {
            subject,
            category,
            description,
            priority,
        } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const result = await client.query(
                `INSERT INTO support_tickets (
                    submitted_by,
                    subject,
                    category,
                    description,
                    priority,
                    status
                )
                VALUES ($1, $2, $3, $4, $5, 'open')
                RETURNING
                    id,
                    ticket_number,
                    submitted_by,
                    subject,
                    category,
                    description,
                    priority,
                    status,
                    created_at,
                    updated_at`,
                [
                    req.session.userId,
                    subject,
                    category,
                    description,
                    priority,
                ]
            );

            const ticket = result.rows[0];

            await client.query("COMMIT");

            return res.status(201).json({
                message: "Support ticket submitted successfully",
                ticket,
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Support ticket rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Create support ticket error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to submit support ticket",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ==========================================
// USER: VIEW OWN SUPPORT TICKETS
// ==========================================

router.get(
    "/my-tickets",
    requireAuth,
    async (req, res) => {

        const validation = paginationSchema.safeParse(req.query);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid query parameters",
                errors: validation.error.issues,
            });
        }

        const { limit, offset } = validation.data;

        try {
            const result = await pool.query(
                `SELECT
                    id,
                    ticket_number,
                    subject,
                    category,
                    priority,
                    status,
                    assigned_to,
                    created_at,
                    updated_at
                 FROM support_tickets
                 WHERE submitted_by = $1
                 ORDER BY created_at DESC
                 LIMIT $2 OFFSET $3`,
                [
                    req.session.userId,
                    limit,
                    offset,
                ]
            );

            const countResult = await pool.query(
                `SELECT COUNT(*)::INTEGER AS total
                 FROM support_tickets
                 WHERE submitted_by = $1`,
                [req.session.userId]
            );

            return res.status(200).json({
                message: "Your support tickets retrieved successfully",
                tickets: result.rows,
                pagination: {
                    limit,
                    offset,
                    count: result.rows.length,
                    total: countResult.rows[0].total,
                },
            });

        } catch (error) {
            console.error(
                "Get user support tickets error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve your support tickets",
            });
        }
    }
);

// ==========================================
// USER: VIEW ONE OF THEIR SUPPORT TICKETS
// ==========================================

router.get(
    "/tickets/:id",
    requireAuth,
    async (req, res) => {

        const idValidation = z.string()
            .uuid("Invalid support ticket ID")
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid support ticket ID",
            });
        }

        try {
            const ticketResult = await pool.query(
                `SELECT
                    st.id,
                    st.ticket_number,
                    st.submitted_by,
                    st.assigned_to,
                    st.subject,
                    st.category,
                    st.description,
                    st.priority,
                    st.status,
                    st.created_at,
                    st.updated_at,
                    submitter.full_name AS submitted_by_name,
                    assigned.full_name AS assigned_to_name
                 FROM support_tickets st
                 INNER JOIN users submitter
                    ON submitter.id = st.submitted_by
                 LEFT JOIN users assigned
                    ON assigned.id = st.assigned_to
                 WHERE st.id = $1
                    AND st.submitted_by = $2`,
                [
                    idValidation.data,
                    req.session.userId,
                ]
            );

            if (ticketResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Support ticket not found",
                });
            }

            const ticket = ticketResult.rows[0];

            const messagesResult = await pool.query(
                `SELECT
                    sm.id,
                    sm.sender_id,
                    sm.message,
                    sm.created_at,
                    u.full_name AS sender_name,
                    u.role AS sender_role
                 FROM support_messages sm
                 INNER JOIN users u
                    ON u.id = sm.sender_id
                 WHERE sm.ticket_id = $1
                 ORDER BY sm.created_at ASC`,
                [ticket.id]
            );

            return res.status(200).json({
                message: "Support ticket retrieved successfully",
                ticket,
                messages: messagesResult.rows,
            });

        } catch (error) {
            console.error(
                "Get support ticket details error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve support ticket",
            });
        }
    }
);

// ==========================================
// ADMIN: VIEW ALL SUPPORT TICKETS
// ==========================================

router.get(
    "/admin/tickets",
    requireAuth,
    requirePlatformAdmin,
    async (req, res) => {

        const validation = adminTicketFilterSchema.safeParse(req.query);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid filter parameters",
                errors: validation.error.issues,
            });
        }

        const {
            limit,
            offset,
            status,
            priority,
            category,
        } = validation.data;

        try {
            // Build parameterized filters.
            // User-supplied values are never inserted directly into SQL.
            const conditions = [];
            const values = [];

            if (status) {
                values.push(status);
                conditions.push(`st.status = $${values.length}`);
            }

            if (priority) {
                values.push(priority);
                conditions.push(`st.priority = $${values.length}`);
            }

            if (category) {
                values.push(category);
                conditions.push(`st.category = $${values.length}`);
            }

            const whereClause = conditions.length > 0
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

            const countResult = await pool.query(
                `SELECT COUNT(*)::INTEGER AS total
                 FROM support_tickets st
                 ${whereClause}`,
                values
            );

            const listValues = [...values];

            listValues.push(limit);
            const limitPosition = listValues.length;

            listValues.push(offset);
            const offsetPosition = listValues.length;

            const result = await pool.query(
                `SELECT
                    st.id,
                    st.ticket_number,
                    st.submitted_by,
                    st.subject,
                    st.category,
                    st.priority,
                    st.status,
                    st.created_at,
                    st.updated_at,
                    u.full_name AS submitted_by_name,
                    u.email AS submitted_by_email,
                    u.role AS submitted_by_role
                 FROM support_tickets st
                 INNER JOIN users u
                    ON u.id = st.submitted_by
                 ${whereClause}
                 ORDER BY
                    CASE st.priority
                        WHEN 'urgent' THEN 1
                        WHEN 'high' THEN 2
                        WHEN 'normal' THEN 3
                        WHEN 'low' THEN 4
                    END,
                    st.created_at DESC
                 LIMIT $${limitPosition}
                 OFFSET $${offsetPosition}`,
                listValues
            );

            return res.status(200).json({
                message: "Support queue retrieved successfully",
                tickets: result.rows,
                pagination: {
                    limit,
                    offset,
                    count: result.rows.length,
                    total: countResult.rows[0].total,
                },
                filters: {
                    status: status || null,
                    priority: priority || null,
                    category: category || null,
                },
            });

        } catch (error) {
            console.error(
                "Get admin support queue error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve support queue",
            });
        }
    }
);

// ==========================================
// ADMIN: VIEW ANY SUPPORT TICKET
// ==========================================

router.get(
    "/admin/tickets/:id",
    requireAuth,
    requirePlatformAdmin,
    async (req, res) => {

        const idValidation = z.string()
            .uuid("Invalid support ticket ID")
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid support ticket ID",
            });
        }

        try {
            const ticketResult = await pool.query(
                `SELECT
                    st.id,
                    st.ticket_number,
                    st.submitted_by,
                    st.assigned_to,
                    st.subject,
                    st.category,
                    st.description,
                    st.priority,
                    st.status,
                    st.created_at,
                    st.updated_at,
                    submitter.full_name AS submitted_by_name,
                    submitter.email AS submitted_by_email,
                    submitter.role AS submitted_by_role,
                    assigned.full_name AS assigned_to_name
                 FROM support_tickets st
                 INNER JOIN users submitter
                    ON submitter.id = st.submitted_by
                 LEFT JOIN users assigned
                    ON assigned.id = st.assigned_to
                 WHERE st.id = $1`,
                [idValidation.data]
            );

            if (ticketResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Support ticket not found",
                });
            }

            const ticket = ticketResult.rows[0];

            const messagesResult = await pool.query(
                `SELECT
                    sm.id,
                    sm.sender_id,
                    sm.message,
                    sm.created_at,
                    u.full_name AS sender_name,
                    u.role AS sender_role
                 FROM support_messages sm
                 INNER JOIN users u
                    ON u.id = sm.sender_id
                 WHERE sm.ticket_id = $1
                 ORDER BY sm.created_at ASC`,
                [ticket.id]
            );

            return res.status(200).json({
                message: "Support ticket retrieved successfully",
                ticket,
                messages: messagesResult.rows,
            });

        } catch (error) {
            console.error(
                "Get admin ticket details error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve support ticket",
            });
        }
    }
);

// ==========================================
// ADMIN: UPDATE SUPPORT TICKET STATUS
// ==========================================

router.patch(
    "/admin/tickets/:id/status",
    requireAuth,
    requirePlatformAdmin,
    async (req, res) => {

        const idValidation = z.string()
            .uuid("Invalid support ticket ID")
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid support ticket ID",
            });
        }

        const validation = updateTicketStatusSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid ticket status",
                errors: validation.error.issues,
            });
        }

        const { status } = validation.data;

        try {
            const result = await pool.query(
                `UPDATE support_tickets
                 SET status = $1,
                     updated_at = NOW()
                 WHERE id = $2
                 RETURNING
                    id,
                    ticket_number,
                    subject,
                    status,
                    updated_at`,
                [
                    status,
                    idValidation.data,
                ]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Support ticket not found",
                });
            }

            return res.status(200).json({
                message: "Support ticket status updated successfully",
                ticket: result.rows[0],
            });

        } catch (error) {
            console.error(
                "Update support ticket status error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to update support ticket status",
            });
        }
    }
);

// ==========================================
// USER / ADMIN: REPLY TO SUPPORT TICKET
// ==========================================

router.post(
    "/tickets/:id/messages",
    requireAuth,
    async (req, res) => {

        const idValidation = z.string()
            .uuid()
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid support ticket ID",
            });
        }

        const validation = createMessageSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed",
                errors: validation.error.issues,
            });
        }

        const { message } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const ticketResult = await client.query(
                `SELECT id, submitted_by, status
                 FROM support_tickets
                 WHERE id = $1
                 FOR UPDATE`,
                [idValidation.data]
            );

            if (ticketResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Support ticket not found",
                });
            }

            const ticket = ticketResult.rows[0];

            const isAdmin =
                req.session.role === "platform_admin";

            if (
                !isAdmin &&
                ticket.submitted_by !== req.session.userId
            ) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Support ticket not found",
                });
            }

            if (ticket.status === "closed") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This ticket is closed and cannot receive new replies",
                });
            }

            const messageResult = await client.query(
                `INSERT INTO support_messages (
                    ticket_id,
                    sender_id,
                    message
                )
                VALUES ($1, $2, $3)
                RETURNING id, ticket_id, sender_id, message, created_at`,
                [
                    ticket.id,
                    req.session.userId,
                    message,
                ]
            );

            let newStatus = ticket.status;

            if (isAdmin && ticket.status !== "resolved") {
                newStatus = "waiting_for_user";
            } else if (
                !isAdmin &&
                ticket.status === "waiting_for_user"
            ) {
                newStatus = "in_progress";
            }

            await client.query(
                `UPDATE support_tickets
                 SET status = $1,
                     updated_at = NOW()
                 WHERE id = $2`,
                [newStatus, ticket.id]
            );

            await client.query("COMMIT");

            return res.status(201).json({
                message: "Reply sent successfully",
                ticket_status: newStatus,
                reply: messageResult.rows[0],
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Message rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Send support message error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to send support message",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

module.exports = router;
