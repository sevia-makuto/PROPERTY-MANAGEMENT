
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireApprovedLandlord = require("../middleware/requireApprovedLandlord");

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
            message: "You are not authorized to access maintenance expenses",
        });
    }

    next();
}

async function getMaintenanceRequestAccess(
    client,
    requestId,
    userId,
    role
) {
    const result = await client.query(
        `SELECT
            mr.id,
            mr.title,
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
         WHERE mr.id = $1`,
        [requestId]
    );

    if (result.rows.length === 0) {
        return {
            found: false,
            allowed: false,
        };
    }

    const request = result.rows[0];

    if (role === "platform_admin") {
        return {
            found: true,
            allowed: true,
            request,
        };
    }

    if (role === "landlord") {
        return {
            found: true,
            allowed: request.landlord_user_id === userId,
            request,
        };
    }

    if (role === "property_manager") {
        const managerResult = await client.query(
            `SELECT 1
             FROM property_managers pm
             INNER JOIN users u
                ON u.id = pm.manager_user_id
             WHERE pm.property_id = $1
                AND pm.manager_user_id = $2
                AND pm.status = 'approved'
                AND pm.revoked_at IS NULL
                AND u.is_active = TRUE`,
            [request.property_id, userId]
        );

        return {
            found: true,
            allowed: managerResult.rows.length > 0,
            request,
        };
    }

    return {
        found: true,
        allowed: false,
        request,
    };
}

// Expense recording is restricted to landlords and property managers.
// Platform administrators can view expenses but cannot record, approve,
// reject, or settle them.

async function requireExpenseManagementAccess(
    client,
    requestId,
    req
) {
    if (
        !["landlord", "property_manager"].includes(
            req.session.role
        )
    ) {
        return {
            allowed: false,
            status: 403,
            message: "Only landlords and property managers can record maintenance expenses",
        };
    }

    const access = await getMaintenanceRequestAccess(
        client,
        requestId,
        req.session.userId,
        req.session.role
    );

    if (!access.found) {
        return {
            allowed: false,
            status: 404,
            message: "Maintenance request not found",
        };
    }

    if (!access.allowed) {
        return {
            allowed: false,
            status: 403,
            message: "You do not have access to this property's maintenance expenses",
        };
    }

    return {
        allowed: true,
        request: access.request,
    };
}

// ==========================================
// VALIDATION
// ==========================================

const createExpenseSchema = z.object({
    maintenance_request_id: z.string().uuid(
        "Invalid maintenance request ID"
    ),

    description: z.string()
        .trim()
        .min(1)
        .max(1000),

    category: z.enum([
        "labour",
        "materials",
        "transport",
        "other",
    ]),

    amount: z.coerce.number()
        .positive("Expense amount must be greater than zero"),

    currency: z.string()
        .regex(/^[A-Z]{3}$/, "Currency must be a three-letter uppercase code")
        .default("KES"),

    expense_date: z.string()
        .date("Invalid expense date")
        .optional(),

    paid_by_type: z.enum([
        "landlord",
        "property_manager",
        "external_worker",
        "tenant",
        "other",
    ]),

    paid_by_user_id: z.string()
        .uuid("Invalid payer user ID")
        .nullable()
        .optional(),

    paid_by_name: z.string()
        .trim()
        .max(150)
        .nullable()
        .optional(),

    payment_method: z.enum([
        "cash",
        "mobile_money",
        "bank_transfer",
        "card",
        "other",
    ]),
}).strict().superRefine((data, ctx) => {
    const userPayerTypes = [
        "landlord",
        "property_manager",
        "tenant",
    ];

    if (userPayerTypes.includes(data.paid_by_type)) {
        if (!data.paid_by_user_id) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["paid_by_user_id"],
                message: "A user ID is required for this payer type",
            });
        }
    }

    if (
        ["external_worker", "other"].includes(data.paid_by_type)
    ) {
        if (
            data.paid_by_user_id ||
            !data.paid_by_name ||
            data.paid_by_name.trim().length === 0
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["paid_by_name"],
                message: "A payer name is required for external workers and other payers",
            });
        }
    }
});

const reviewExpenseSchema = z.object({
    decision: z.enum([
        "approve",
        "reject",
    ]),

    rejection_reason: z.string()
        .trim()
        .max(1000)
        .optional(),
}).strict();

const settlementSchema = z.object({
    action: z.enum([
        "paid",
        "reimbursed",
    ]),
}).strict();

// ==========================================
// GET EXPENSES FOR ONE MAINTENANCE REQUEST
// ==========================================

router.get(
    "/requests/:id/expenses",
    requireAuth,
     requireApprovedLandlord,
    requireManagementRole,
    async (req, res) => {
        const idValidation = z.string()
            .uuid()
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        try {
            const access = await getMaintenanceRequestAccess(
                pool,
                idValidation.data,
                req.session.userId,
                req.session.role
            );

            if (!access.found) {
                return res.status(404).json({
                    message: "Maintenance request not found",
                });
            }

            if (!access.allowed) {
                return res.status(403).json({
                    message: "You do not have access to these maintenance expenses",
                });
            }

            const result = await pool.query(
                `SELECT
                    me.*,

                    recorder.full_name AS recorded_by_name,
                    reviewer.full_name AS reviewed_by_name,
                    payer.full_name AS paid_by_user_name,
                    payment_recorder.full_name AS paid_recorded_by_name,
                    reimburser.full_name AS reimbursed_by_name,

                    COALESCE(
                        (
                            SELECT json_agg(
                                json_build_object(
                                    'id', mea.id,
                                    'file_name', mea.file_name,
                                    'mime_type', mea.mime_type,
                                    'file_size_bytes', mea.file_size_bytes,
                                    'uploaded_by', mea.uploaded_by,
                                    'created_at', mea.created_at
                                )
                                ORDER BY mea.created_at ASC
                            )
                            FROM maintenance_expense_attachments mea
                            WHERE mea.expense_id = me.id
                        ),
                        '[]'::json
                    ) AS attachments

                 FROM maintenance_expenses me

                 LEFT JOIN users recorder
                    ON recorder.id = me.recorded_by

                 LEFT JOIN users reviewer
                    ON reviewer.id = me.reviewed_by

                 LEFT JOIN users payer
                    ON payer.id = me.paid_by_user_id

                 LEFT JOIN users payment_recorder
                    ON payment_recorder.id = me.paid_recorded_by

                 LEFT JOIN users reimburser
                    ON reimburser.id = me.reimbursed_by

                 WHERE me.maintenance_request_id = $1

                 ORDER BY
                    me.expense_date DESC,
                    me.created_at DESC`,
                [idValidation.data]
            );

            return res.status(200).json({
                message: "Maintenance expenses retrieved successfully",
                expenses: result.rows,
                count: result.rows.length,
            });

        } catch (error) {
            console.error(
                "Get maintenance expenses error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve maintenance expenses",
            });
        }
    }
);

// ==========================================
// RECORD A MAINTENANCE EXPENSE
// LANDLORD / PROPERTY MANAGER
// ==========================================

router.post(
    "/expenses",
    requireAuth,
    requireApprovedLandlord,
    async (req, res) => {
        const validation = createExpenseSchema.safeParse(
            req.body
        );

        if (!validation.success) {
            return res.status(400).json({
                message: "Expense validation failed",
                errors: validation.error.issues,
            });
        }

        const expense = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const access = await requireExpenseManagementAccess(
                client,
                expense.maintenance_request_id,
                req
            );

            if (!access.allowed) {
                await client.query("ROLLBACK");

                return res.status(access.status).json({
                    message: access.message,
                });
            }

            const result = await client.query(
                `INSERT INTO maintenance_expenses (
                    maintenance_request_id,
                    description,
                    category,
                    amount,
                    currency,
                    expense_date,
                    paid_by_type,
                    paid_by_user_id,
                    paid_by_name,
                    payment_method,
                    recorded_by,
                    approval_status,
                    payment_status,
                    recorded_at,
                    created_at,
                    updated_at
                )
                VALUES (
                    $1, $2, $3, $4, $5,
                    COALESCE($6::date, CURRENT_DATE),
                    $7, $8, $9, $10, $11,
                    'pending',
                    'unpaid',
                    NOW(),
                    NOW(),
                    NOW()
                )
                RETURNING *`,
                [
                    expense.maintenance_request_id,
                    expense.description,
                    expense.category,
                    expense.amount,
                    expense.currency,
                    expense.expense_date || null,
                    expense.paid_by_type,
                    expense.paid_by_user_id || null,
                    expense.paid_by_name || null,
                    expense.payment_method,
                    req.session.userId,
                ]
            );

            const createdExpense = result.rows[0];

            await client.query("COMMIT");

            return res.status(201).json({
                message: "Maintenance expense recorded successfully. Awaiting landlord approval.",
                expense: createdExpense,
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Expense rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Create maintenance expense error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to record maintenance expense",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ==========================================
// LANDLORD: APPROVE OR REJECT AN EXPENSE
// ==========================================

router.patch(
    "/expenses/:id/review",
    requireAuth,
    requireApprovedLandlord,
    async (req, res) => {
        if (req.session.role !== "landlord") {
            return res.status(403).json({
                message: "Only the property landlord can approve or reject maintenance expenses",
            });
        }

        const idValidation = z.string()
            .uuid()
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid expense ID",
            });
        }

        const validation = reviewExpenseSchema.safeParse(
            req.body
        );

        if (!validation.success) {
            return res.status(400).json({
                message: "Expense review validation failed",
                errors: validation.error.issues,
            });
        }

        const { decision, rejection_reason } = validation.data;

        if (
            decision === "reject" &&
            (!rejection_reason || rejection_reason.length < 5)
        ) {
            return res.status(400).json({
                message: "A rejection reason of at least 5 characters is required",
            });
        }

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const expenseResult = await client.query(
                `SELECT
                    me.id,
                    me.approval_status,
                    me.payment_status,
                    me.maintenance_request_id,
                    l.property_id,
                    lp.user_id AS landlord_user_id
                 FROM maintenance_expenses me
                 INNER JOIN maintenance_requests mr
                    ON mr.id = me.maintenance_request_id
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN landlord_profiles lp
                    ON lp.id = p.landlord_id
                 WHERE me.id = $1
                 FOR UPDATE OF me`,
                [idValidation.data]
            );

            if (expenseResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Maintenance expense not found",
                });
            }

            const expense = expenseResult.rows[0];

            if (expense.landlord_user_id !== req.session.userId) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Only the owner of this property can review its expenses",
                });
            }

            if (expense.approval_status !== "pending") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This expense has already been reviewed",
                });
            }

            const newStatus =
                decision === "approve" ? "approved" : "rejected";

            const result = await client.query(
                `UPDATE maintenance_expenses
                 SET approval_status = $1,
                     reviewed_by = $2,
                     reviewed_at = NOW(),
                     rejection_reason = $3,
                     updated_at = NOW()
                 WHERE id = $4
                 RETURNING *`,
                [
                    newStatus,
                    req.session.userId,
                    decision === "reject"
                        ? rejection_reason
                        : null,
                    expense.id,
                ]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: decision === "approve"
                    ? "Maintenance expense approved successfully"
                    : "Maintenance expense rejected successfully",
                expense: result.rows[0],
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Expense review rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Review maintenance expense error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to review maintenance expense",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ==========================================
// LANDLORD: RECORD PAYMENT / REIMBURSEMENT
// ==========================================

router.patch(
    "/expenses/:id/settlement",
    requireAuth,
    requireApprovedLandlord,
    async (req, res) => {
        if (req.session.role !== "landlord") {
            return res.status(403).json({
                message: "Only the property landlord can record expense payments and reimbursements",
            });
        }

        const idValidation = z.string()
            .uuid()
            .safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid expense ID",
            });
        }

        const validation = settlementSchema.safeParse(
            req.body
        );

        if (!validation.success) {
            return res.status(400).json({
                message: "Settlement validation failed",
                errors: validation.error.issues,
            });
        }

        const { action } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const expenseResult = await client.query(
                `SELECT
                    me.id,
                    me.approval_status,
                    me.payment_status,
                    me.maintenance_request_id,
                    lp.user_id AS landlord_user_id
                 FROM maintenance_expenses me
                 INNER JOIN maintenance_requests mr
                    ON mr.id = me.maintenance_request_id
                 INNER JOIN leases l
                    ON l.id = mr.lease_id
                 INNER JOIN properties p
                    ON p.id = l.property_id
                 INNER JOIN landlord_profiles lp
                    ON lp.id = p.landlord_id
                 WHERE me.id = $1
                 FOR UPDATE OF me`,
                [idValidation.data]
            );

            if (expenseResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Maintenance expense not found",
                });
            }

            const expense = expenseResult.rows[0];

            if (expense.landlord_user_id !== req.session.userId) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Only the owner of this property can settle its expenses",
                });
            }

            if (expense.approval_status !== "approved") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Only approved expenses can be settled",
                });
            }

            let result;

            if (action === "paid") {
                if (expense.payment_status !== "unpaid") {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This expense has already been marked as paid or reimbursed",
                    });
                }

                result = await client.query(
                    `UPDATE maintenance_expenses
                     SET payment_status = 'paid',
                         paid_recorded_by = $1,
                         paid_at = NOW(),
                         updated_at = NOW()
                     WHERE id = $2
                     RETURNING *`,
                    [
                        req.session.userId,
                        expense.id,
                    ]
                );
            }

            if (action === "reimbursed") {
                if (expense.payment_status !== "paid") {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "An expense must be marked as paid before it can be reimbursed",
                    });
                }

                result = await client.query(
                    `UPDATE maintenance_expenses
                     SET payment_status = 'reimbursed',
                         reimbursed_by = $1,
                         reimbursed_at = NOW(),
                         updated_at = NOW()
                     WHERE id = $2
                     RETURNING *`,
                    [
                        req.session.userId,
                        expense.id,
                    ]
                );
            }

            await client.query("COMMIT");

            return res.status(200).json({
                message: action === "paid"
                    ? "Expense payment recorded successfully"
                    : "Expense reimbursement recorded successfully",
                expense: result.rows[0],
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Expense settlement rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Maintenance expense settlement error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to update maintenance expense settlement",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

module.exports = router;
