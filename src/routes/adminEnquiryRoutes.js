
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");
const { createAuditLog } = require("../services/auditLogService");
const {
    sendPublicEnquiryResponseEmail,
} = require("../services/emailService");

const router = express.Router();

// ==========================================
// VALIDATION SCHEMAS
// ==========================================

const enquiryIdSchema = z.string().uuid();

const enquiryFiltersSchema = z.object({
    q: z.string().trim().max(100).optional(),

    status: z.enum([
        "new",
        "in_progress",
        "responded",
        "closed",
    ]).optional(),

    category: z.enum([
        "general_enquiry",
        "product_information",
        "pricing",
        "business_partnership",
        "technical_support",
        "other",
    ]).optional(),

    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
});

const enquiryStatusSchema = z.object({
    status: z.enum([
        "new",
        "in_progress",
        "responded",
        "closed",
    ]),
});

const enquiryResponseSchema = z.object({
    subject: z.string().trim().min(2).max(200),
    message: z.string().trim().min(1).max(10000),
    idempotencyKey: z.string().uuid(),
});

// ==========================================
// AUTHORIZATION
// ==========================================

router.use(requireAuth);
router.use(requireRole("platform_admin"));

// ==========================================
// GET ALL PUBLIC ENQUIRIES
// GET /api/admin/enquiries
// ==========================================

router.get("/", async (req, res) => {
    const validation = enquiryFiltersSchema.safeParse(req.query);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid enquiry filters.",
            errors: validation.error.flatten(),
        });
    }

    const {
        q,
        status,
        category,
        page,
        limit,
    } = validation.data;

    const offset = (page - 1) * limit;

    try {
        const values = [
            q || null,
            status || null,
            category || null,
        ];

        const countResult = await pool.query(
            `SELECT COUNT(*)::integer AS total
             FROM public_enquiries
             WHERE (
                    $1::varchar IS NULL
                    OR full_name ILIKE '%' || $1 || '%'
                    OR email ILIKE '%' || $1 || '%'
                    OR subject ILIKE '%' || $1 || '%'
             )
             AND ($2::varchar IS NULL OR status = $2)
             AND ($3::varchar IS NULL OR category = $3)`,
            values
        );

        const total = countResult.rows[0].total;

        const result = await pool.query(
            `SELECT
                pe.id,
                pe.full_name,
                pe.email,
                pe.phone,
                pe.category,
                pe.subject,
                pe.status,
                pe.handled_by,
                pe.handled_at,
                pe.created_at,
                pe.updated_at,
                handler.full_name AS handled_by_name
             FROM public_enquiries pe
             LEFT JOIN users handler
                ON handler.id = pe.handled_by
             WHERE (
                    $1::varchar IS NULL
                    OR pe.full_name ILIKE '%' || $1 || '%'
                    OR pe.email ILIKE '%' || $1 || '%'
                    OR pe.subject ILIKE '%' || $1 || '%'
             )
             AND ($2::varchar IS NULL OR pe.status = $2)
             AND ($3::varchar IS NULL OR pe.category = $3)
             ORDER BY
                CASE WHEN pe.status = 'new' THEN 0 ELSE 1 END,
                pe.created_at DESC
             LIMIT $4 OFFSET $5`,
            [...values, limit, offset]
        );

        return res.status(200).json({
            message: "Public enquiries retrieved successfully.",
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            },
            enquiries: result.rows,
        });

    } catch (error) {
        console.error("Get public enquiries error:", error.message);

        return res.status(500).json({
            message: "Unable to retrieve public enquiries.",
        });
    }
});

// ==========================================
// GET RESPONSE HISTORY
// GET /api/admin/enquiries/:id/responses
// ==========================================

router.get("/:id/responses", async (req, res) => {
    const validation = enquiryIdSchema.safeParse(req.params.id);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid enquiry ID.",
        });
    }

    try {
        const enquiryResult = await pool.query(
            `SELECT id
             FROM public_enquiries
             WHERE id = $1`,
            [req.params.id]
        );

        if (enquiryResult.rows.length === 0) {
            return res.status(404).json({
                message: "Enquiry not found.",
            });
        }

        const result = await pool.query(
            `SELECT
                r.id,
                r.enquiry_id,
                r.sent_by,
                r.recipient_email,
                r.subject,
                r.message,
                r.delivery_status,
                r.provider_message_id,
                r.error_message,
                r.sent_at,
                r.created_at,
                sender.full_name AS sent_by_name
             FROM public_enquiry_responses r
             LEFT JOIN users sender
                ON sender.id = r.sent_by
             WHERE r.enquiry_id = $1
             ORDER BY r.created_at ASC`,
            [req.params.id]
        );

        return res.status(200).json({
            message: "Enquiry response history retrieved successfully.",
            responses: result.rows,
        });

    } catch (error) {
        console.error("Get enquiry responses error:", error.message);

        return res.status(500).json({
            message: "Unable to retrieve enquiry response history.",
        });
    }
});

// ==========================================
// SEND RESPONSE TO PUBLIC ENQUIRY
// POST /api/admin/enquiries/:id/responses
// ==========================================

router.post("/:id/responses", async (req, res) => {
    const idValidation = enquiryIdSchema.safeParse(req.params.id);
    const bodyValidation = enquiryResponseSchema.safeParse(req.body);

    if (!idValidation.success) {
        return res.status(400).json({
            message: "Invalid enquiry ID.",
        });
    }

    if (!bodyValidation.success) {
        return res.status(400).json({
            message: "Please provide a valid response, including an idempotency key.",
            errors: bodyValidation.error.flatten(),
        });
    }

    const enquiryId = req.params.id;
    const adminId = req.session.userId;

    const {
        subject,
        message,
        idempotencyKey,
    } = bodyValidation.data;

    try {
        // Always obtain the recipient from the database.

        const enquiryResult = await pool.query(
            `SELECT
                id,
                full_name,
                email,
                subject,
                status
             FROM public_enquiries
             WHERE id = $1`,
            [enquiryId]
        );

        if (enquiryResult.rows.length === 0) {
            return res.status(404).json({
                message: "Enquiry not found.",
            });
        }

        const enquiry = enquiryResult.rows[0];

        // ==========================================
        // IDEMPOTENCY PROTECTION
        // ==========================================

        // Attempt to save the response using its unique key.
        // PostgreSQL's unique index prevents duplicate keys,
        // including simultaneous requests.

        const responseResult = await pool.query(
            `INSERT INTO public_enquiry_responses (
                enquiry_id,
                sent_by,
                recipient_email,
                subject,
                message,
                delivery_status,
                idempotency_key
             )
             VALUES ($1, $2, $3, $4, $5, 'pending', $6)
             ON CONFLICT (idempotency_key)
             WHERE idempotency_key IS NOT NULL
             DO NOTHING
             RETURNING *`,
            [
                enquiryId,
                adminId,
                enquiry.email,
                subject,
                message,
                idempotencyKey,
            ]
        );

        // If nothing was inserted, this key was already used.

        if (responseResult.rows.length === 0) {
            const existingResult = await pool.query(
                `SELECT *
                 FROM public_enquiry_responses
                 WHERE idempotency_key = $1`,
                [idempotencyKey]
            );

            if (existingResult.rows.length === 0) {
                return res.status(409).json({
                    message: "Unable to verify the previous response request. Please try again with a new request.",
                });
            }

            const existingResponse = existingResult.rows[0];

            // A key cannot be reused for a different response.

            const sameRequest =
                existingResponse.enquiry_id === enquiryId &&
                existingResponse.sent_by === adminId &&
                existingResponse.recipient_email === enquiry.email &&
                existingResponse.subject === subject &&
                existingResponse.message === message;

            if (!sameRequest) {
                return res.status(409).json({
                    message: "This idempotency key has already been used for a different response.",
                });
            }

            // Previously successful request:
            // Return the existing response without sending again.

            if (existingResponse.delivery_status === "sent") {
                return res.status(200).json({
                    message: "This response was already accepted by the email provider. No duplicate email was sent.",
                    duplicate: true,
                    response: existingResponse,
                });
            }

            // Original request is still processing.

            if (existingResponse.delivery_status === "pending") {
                return res.status(202).json({
                    message: "This response request is already being processed. No duplicate email was sent.",
                    duplicate: true,
                    response: existingResponse,
                });
            }

            // Failed attempts are not automatically resent.
            // A deliberate retry must use a new UUID.

            if (existingResponse.delivery_status === "failed") {
                return res.status(409).json({
                    message: "The previous attempt failed. Submit a new response request with a new idempotency key to retry.",
                    duplicate: true,
                    response: existingResponse,
                });
            }

            return res.status(409).json({
                message: "This response request cannot be processed again.",
            });
        }

        const savedResponse = responseResult.rows[0];

        // ==========================================
        // SEND EMAIL THROUGH RESEND
        // ==========================================

        let emailResult;

        try {
            emailResult = await sendPublicEnquiryResponseEmail({
                email: enquiry.email,
                customerName: enquiry.full_name,
                subject,
                message,
            });

            // Do not mark the response as sent unless
            // Resend returns a provider message ID.

            if (
                typeof emailResult?.id !== "string" ||
                emailResult.id.trim().length === 0
            ) {
                throw new Error(
                    "The email provider did not return a valid message ID."
                );
            }

        } catch (emailError) {
            console.error(
                "Public enquiry email failed:",
                emailError.message
            );

            const errorMessage = String(
                emailError.message || "Email sending failed."
            ).slice(0, 5000);

            const failedResult = await pool.query(
                `UPDATE public_enquiry_responses
                 SET delivery_status = 'failed',
                     error_message = $1
                 WHERE id = $2
                 RETURNING *`,
                [
                    errorMessage,
                    savedResponse.id,
                ]
            );

            try {
                await createAuditLog({
                    userId: adminId,
                    action: "public_enquiry_response_failed",
                    entityType: "public_enquiry",
                    entityId: enquiryId,
                    details: {
                        response_id: savedResponse.id,
                        recipient_email: enquiry.email,
                        subject,
                        error: errorMessage.slice(0, 500),
                    },
                });
            } catch (auditError) {
                console.error(
                    "Failed response audit log error:",
                    auditError.message
                );
            }

            return res.status(502).json({
                message: "The email provider could not accept the response.",
                response: failedResult.rows[0],
            });
        }

        // ==========================================
        // SAVE SUCCESSFUL EMAIL RESULT
        // ==========================================

        const client = await pool.connect();

        try {
            await client.query("BEGIN");

            const sentResult = await client.query(
                `UPDATE public_enquiry_responses
                 SET delivery_status = 'sent',
                     provider_message_id = $1,
                     error_message = NULL,
                     sent_at = NOW()
                 WHERE id = $2
                 RETURNING *`,
                [
                    emailResult.id,
                    savedResponse.id,
                ]
            );

            const updatedEnquiryResult = await client.query(
                `UPDATE public_enquiries
                 SET status = 'responded',
                     handled_by = $1::uuid,
                     handled_at = NOW(),
                     updated_at = NOW()
                 WHERE id = $2::uuid
                 RETURNING
                    id,
                    full_name,
                    email,
                    category,
                    subject,
                    status,
                    handled_by,
                    handled_at,
                    created_at,
                    updated_at`,
                [adminId, enquiryId]
            );

            await createAuditLog(
                {
                    userId: adminId,
                    action: "public_enquiry_response_sent",
                    entityType: "public_enquiry",
                    entityId: enquiryId,
                    details: {
                        response_id: savedResponse.id,
                        recipient_email: enquiry.email,
                        subject,
                        provider_message_id: emailResult.id,
                        previous_status: enquiry.status,
                        new_status: "responded",
                    },
                },
                client
            );

            await client.query("COMMIT");

            return res.status(201).json({
                message: "Response accepted by the email provider.",
                duplicate: false,
                response: sentResult.rows[0],
                enquiry: updatedEnquiryResult.rows[0],
            });

        } catch (databaseError) {
            await client.query("ROLLBACK");
            throw databaseError;

        } finally {
            client.release();
        }

    } catch (error) {
        console.error(
            "Send public enquiry response error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to process the enquiry response.",
        });
    }
});

// ==========================================
// GET ONE PUBLIC ENQUIRY
// GET /api/admin/enquiries/:id
// ==========================================

router.get("/:id", async (req, res) => {
    const validation = enquiryIdSchema.safeParse(req.params.id);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid enquiry ID.",
        });
    }

    try {
        const result = await pool.query(
            `SELECT
                pe.id,
                pe.full_name,
                pe.email,
                pe.phone,
                pe.category,
                pe.subject,
                pe.message,
                pe.status,
                pe.handled_by,
                pe.handled_at,
                pe.created_at,
                pe.updated_at,
                handler.full_name AS handled_by_name,
                handler.email AS handled_by_email
             FROM public_enquiries pe
             LEFT JOIN users handler
                ON handler.id = pe.handled_by
             WHERE pe.id = $1`,
            [req.params.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Enquiry not found.",
            });
        }

        return res.status(200).json({
            message: "Enquiry retrieved successfully.",
            enquiry: result.rows[0],
        });

    } catch (error) {
        console.error("Get public enquiry details error:", error.message);

        return res.status(500).json({
            message: "Unable to retrieve enquiry details.",
        });
    }
});

// ==========================================
// UPDATE PUBLIC ENQUIRY STATUS
// PATCH /api/admin/enquiries/:id/status
// ==========================================

router.patch("/:id/status", async (req, res) => {
    const idValidation = enquiryIdSchema.safeParse(req.params.id);
    const bodyValidation = enquiryStatusSchema.safeParse(req.body);

    if (!idValidation.success) {
        return res.status(400).json({
            message: "Invalid enquiry ID.",
        });
    }

    if (!bodyValidation.success) {
        return res.status(400).json({
            message: "Please provide a valid enquiry status.",
            errors: bodyValidation.error.flatten(),
        });
    }

    const enquiryId = req.params.id;
    const adminId = req.session.userId;
    const newStatus = bodyValidation.data.status;

    if (newStatus === "responded") {
        return res.status(400).json({
            message: "Send an email response before marking an enquiry as responded.",
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const enquiryResult = await client.query(
            `SELECT
                id,
                full_name,
                email,
                status,
                handled_by,
                handled_at
             FROM public_enquiries
             WHERE id = $1
             FOR UPDATE`,
            [enquiryId]
        );

        if (enquiryResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "Enquiry not found.",
            });
        }

        const enquiry = enquiryResult.rows[0];

        if (enquiry.status === newStatus) {
            await client.query("COMMIT");

            return res.status(200).json({
                message: "The enquiry already has the requested status.",
                enquiry,
            });
        }

        const updateResult = await client.query(
            `UPDATE public_enquiries
             SET status = $1::varchar,
                 handled_by = CASE
                     WHEN $1::varchar = 'new' THEN NULL
                     ELSE $2::uuid
                 END,
                 handled_at = CASE
                     WHEN $1::varchar = 'new' THEN NULL
                     ELSE NOW()
                 END,
                 updated_at = NOW()
             WHERE id = $3::uuid
             RETURNING
                id,
                full_name,
                email,
                category,
                subject,
                status,
                handled_by,
                handled_at,
                created_at,
                updated_at`,
            [newStatus, adminId, enquiryId]
        );

        const updatedEnquiry = updateResult.rows[0];

        await createAuditLog(
            {
                userId: adminId,
                action: "public_enquiry_status_updated",
                entityType: "public_enquiry",
                entityId: enquiryId,
                details: {
                    enquiry_name: enquiry.full_name,
                    enquiry_email: enquiry.email,
                    previous_status: enquiry.status,
                    new_status: newStatus,
                },
            },
            client
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: "Enquiry status updated successfully.",
            enquiry: updatedEnquiry,
        });

    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Update public enquiry status error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to update enquiry status.",
        });

    } finally {
        client.release();
    }
});

module.exports = router;
