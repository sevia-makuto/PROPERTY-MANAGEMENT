
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const router = express.Router();

const auditQuerySchema = z.object({
    q: z.string().trim().max(150).optional().default(""),
    action: z.string().trim().max(100).optional().default(""),
    from: z.string().optional().default(""),
    to: z.string().optional().default(""),
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

function isValidDate(value) {
    if (!value) return true;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }

    const date = new Date(`${value}T00:00:00.000Z`);

    return (
        !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
    );
}

router.get(
    "/",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const validation = auditQuerySchema.safeParse(req.query);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid audit history filters.",
                errors: validation.error.issues,
            });
        }

        const {
            q,
            action,
            from,
            to,
            page,
            limit,
        } = validation.data;

        if (!isValidDate(from) || !isValidDate(to)) {
            return res.status(400).json({
                message: "Invalid date filter. Use YYYY-MM-DD.",
            });
        }

        if (from && to && from > to) {
            return res.status(400).json({
                message: "The start date cannot be after the end date.",
            });
        }

        const offset = (page - 1) * limit;

        try {
            const conditions = [];
            const values = [];

            function addCondition(condition, value) {
                values.push(value);
                conditions.push(
                    condition.replace("?", `$${values.length}`)
                );
            }

            /*
             * PLATFORM ADMIN:
             * Can see all audit records.
             *
             * LANDLORD:
             * Can only see records associated with properties
             * belonging to their landlord profile.
             */
            if (req.session.role === "landlord") {
                values.push(req.session.userId);
                const userIndex = values.length;

                conditions.push(`
                    (
                        (
                            al.entity_type = 'property'
                            AND EXISTS (
                                SELECT 1
                                FROM properties p
                                JOIN landlord_profiles lp
                                    ON lp.id = p.landlord_id
                                WHERE p.id = al.entity_id
                                AND lp.user_id = $${userIndex}
                            )
                        )

                        OR

                        (
                            al.entity_type = 'property_manager_assignment'
                            AND EXISTS (
                                SELECT 1
                                FROM properties p
                                JOIN landlord_profiles lp
                                    ON lp.id = p.landlord_id
                                WHERE p.id::text = al.details->>'propertyId'
                                AND lp.user_id = $${userIndex}
                            )
                        )

                        OR

                        (
                            al.entity_type = 'unit'
                            AND EXISTS (
                                SELECT 1
                                FROM units u
                                JOIN properties p
                                    ON p.id = u.property_id
                                JOIN landlord_profiles lp
                                    ON lp.id = p.landlord_id
                                WHERE u.id = al.entity_id
                                AND lp.user_id = $${userIndex}
                            )
                        )

                        OR

                        (
                            al.entity_type = 'lease'
                            AND EXISTS (
                                SELECT 1
                                FROM leases l
                                JOIN units u
                                    ON u.id = l.unit_id
                                JOIN properties p
                                    ON p.id = u.property_id
                                JOIN landlord_profiles lp
                                    ON lp.id = p.landlord_id
                                WHERE l.id = al.entity_id
                                AND lp.user_id = $${userIndex}
                            )
                        )
                    )
                `);
            }

            if (q) {
                addCondition(
                    `(
                        u.full_name ILIKE ?
                        OR u.email ILIKE ?
                        OR al.action ILIKE ?
                        OR al.entity_type ILIKE ?
                        OR COALESCE(al.details::text, '') ILIKE ?
                        OR COALESCE(
                            direct_property.property_name,
                            assignment_property.property_name,
                            unit_property.property_name,
                            lease_property.property_name,
                            al.details->>'propertyName',
                            ''
                        ) ILIKE ?
                    )`,
                    `%${q}%`
                );

                // The search condition has six placeholders.
                const lastValue = values.pop();

                values.push(
                    lastValue,
                    lastValue,
                    lastValue,
                    lastValue,
                    lastValue,
                    lastValue
                );

                // Correct the placeholders for all six search values.
                const searchStart = values.length - 5;

                conditions[conditions.length - 1] = `
                    (
                        u.full_name ILIKE $${searchStart}
                        OR u.email ILIKE $${searchStart + 1}
                        OR al.action ILIKE $${searchStart + 2}
                        OR al.entity_type ILIKE $${searchStart + 3}
                        OR COALESCE(al.details::text, '') ILIKE $${searchStart + 4}
                        OR COALESCE(
                            direct_property.property_name,
                            assignment_property.property_name,
                            unit_property.property_name,
                            lease_property.property_name,
                            al.details->>'propertyName',
                            ''
                        ) ILIKE $${searchStart + 5}
                    )
                `;
            }

            if (action) {
                addCondition("al.action = ?", action);
            }

            if (from) {
                addCondition("al.created_at >= ?::date", from);
            }

            if (to) {
                addCondition(
                    "al.created_at < (?::date + INTERVAL '1 day')",
                    to
                );
            }

            const whereClause = conditions.length
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

            const joins = `
                FROM audit_logs al

                LEFT JOIN users u
                    ON u.id = al.user_id

                LEFT JOIN properties direct_property
                    ON al.entity_type = 'property'
                    AND direct_property.id = al.entity_id

                LEFT JOIN property_managers assignment
                    ON al.entity_type = 'property_manager_assignment'
                    AND assignment.id = al.entity_id

                LEFT JOIN properties assignment_property
                    ON assignment_property.id = assignment.property_id

                LEFT JOIN units audit_unit
                    ON al.entity_type = 'unit'
                    AND audit_unit.id = al.entity_id

                LEFT JOIN properties unit_property
                    ON unit_property.id = audit_unit.property_id

                LEFT JOIN leases audit_lease
                    ON al.entity_type = 'lease'
                    AND audit_lease.id = al.entity_id

                LEFT JOIN units lease_unit
                    ON lease_unit.id = audit_lease.unit_id

                LEFT JOIN properties lease_property
                    ON lease_property.id = lease_unit.property_id
            `;

            const countResult = await pool.query(
                `
                    SELECT COUNT(*)::int AS total
                    ${joins}
                    ${whereClause}
                `,
                values
            );

            const total = countResult.rows[0].total;

            const dataValues = [
                ...values,
                limit,
                offset,
            ];

            const result = await pool.query(
                `
                    SELECT
                        al.id,
                        al.user_id,
                        COALESCE(u.full_name, 'System') AS user_name,
                        u.email AS user_email,
                        u.role AS user_role,
                        al.action,
                        al.entity_type,
                        al.entity_id,
                        al.details,
                        al.created_at,

                        COALESCE(
                            direct_property.property_name,
                            assignment_property.property_name,
                            unit_property.property_name,
                            lease_property.property_name,
                            al.details->>'propertyName'
                        ) AS property_name,

                        COALESCE(
                            direct_property.id,
                            assignment_property.id,
                            unit_property.id,
                            lease_property.id
                        ) AS property_id

                    ${joins}
                    ${whereClause}

                    ORDER BY al.created_at DESC, al.id DESC

                    LIMIT $${values.length + 1}
                    OFFSET $${values.length + 2}
                `,
                dataValues
            );

            return res.status(200).json({
                message: "Audit history retrieved successfully",
                auditLogs: result.rows,
                pagination: {
                    page,
                    limit,
                    total,
                    totalPages: Math.ceil(total / limit),
                },
            });

        } catch (error) {
            console.error(
                "Audit history retrieval error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve audit history.",
            });
        }
    }
);

module.exports = router;
