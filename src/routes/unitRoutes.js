
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const router = express.Router();



const createUnitSchema = z.object({
    unit_number: z.string()
        .trim()
        .min(1, "Unit number is required")
        .max(50),

    monthly_rent: z.coerce.number()
        .positive("Monthly rent must be greater than zero"),

    description: z.string()
        .trim()
        .max(2000)
        .optional(),
});


router.post(
    "/properties/:id/units",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const propertyId = req.params.id;

        if (!z.uuid().safeParse(propertyId).success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const validation = createUnitSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid unit details",
                errors: validation.error.issues,
            });
        }

        const { unit_number, monthly_rent, description } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            let landlordId = null;

            // STEP 1: Verify property ownership and lock the records.
            if (req.session.role === "landlord") {
                const propertyResult = await client.query(
                    `
                    SELECT
                        p.id,
                        p.landlord_id
                    FROM properties p
                    JOIN landlord_profiles lp
                        ON lp.id = p.landlord_id
                    WHERE p.id = $1
                      AND lp.user_id = $2
                      AND p.is_active = true
                    FOR UPDATE OF lp, p
                    `,
                    [propertyId, req.session.userId]
                );

                if (propertyResult.rowCount === 0) {
                    await client.query("ROLLBACK");

                    return res.status(404).json({
                        message: "Property not found or inactive",
                    });
                }

                landlordId = propertyResult.rows[0].landlord_id;

                // STEP 2: Lock and retrieve the landlord subscription.
                const subscriptionResult = await client.query(
                    `
                    SELECT
                        s.id,
                        s.status,
                        s.is_grandfathered,
                        s.custom_unit_limit,
                        s.grace_ends_at,
                        sp.name AS plan_name,
                        sp.included_units,
                        sp.is_custom
                    FROM subscriptions s
                    LEFT JOIN subscription_plans sp
                        ON sp.id = s.plan_id
                    WHERE s.landlord_id = $1
                    FOR UPDATE OF s
                    `,
                    [landlordId]
                );

                if (subscriptionResult.rowCount === 0) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        code: "SUBSCRIPTION_REQUIRED",
                        message: "An active subscription is required to create units.",
                    });
                }

                const subscription = subscriptionResult.rows[0];

                // STEP 3: Grandfathered landlords are exempt from unit limits.
                if (subscription.is_grandfathered) {
                    if (subscription.status !== "active") {
                        await client.query("ROLLBACK");

                        return res.status(403).json({
                            code: "SUBSCRIPTION_INACTIVE",
                            message: "Your account subscription is inactive.",
                        });
                    }
                } else {
                    // STEP 4: Check whether the subscription permits operations.
                    const isActive =
                        subscription.status === "active";

                    const isWithinGracePeriod =
                        subscription.status === "past_due" &&
                        subscription.grace_ends_at !== null &&
                        new Date(subscription.grace_ends_at).getTime() >= Date.now();

                    if (!isActive && !isWithinGracePeriod) {
                        await client.query("ROLLBACK");

                        return res.status(403).json({
                            code: "SUBSCRIPTION_INACTIVE",
                            message: "Your subscription is inactive or its grace period has expired. Please renew or upgrade your subscription.",
                        });
                    }

                    // STEP 5: Determine the landlord's unit allowance.
                    const unitLimit = subscription.is_custom
                        ? subscription.custom_unit_limit
                        : subscription.included_units;

                    if (
                        unitLimit === null ||
                        unitLimit === undefined ||
                        !Number.isInteger(Number(unitLimit)) ||
                        Number(unitLimit) < 1
                    ) {
                        await client.query("ROLLBACK");

                        return res.status(403).json({
                            code: "SUBSCRIPTION_CONFIGURATION_ERROR",
                            message: "Your subscription unit allowance has not been configured. Please contact Manageasy support.",
                        });
                    }

                    // STEP 6: Count non-archived units across the entire portfolio.
                    const usageResult = await client.query(
                        `
                        SELECT COUNT(u.id)::integer AS current_units
                        FROM properties p
                        JOIN units u
                            ON u.property_id = p.id
                        WHERE p.landlord_id = $1
                          AND u.status <> 'archived'
                        `,
                        [landlordId]
                    );

                    const currentUnits = usageResult.rows[0].current_units;

                    // STEP 7: Enforce the subscription limit.
                    if (currentUnits >= Number(unitLimit)) {
                        await client.query("ROLLBACK");

                        return res.status(409).json({
                            code: "UNIT_LIMIT_REACHED",
                            message: "You have reached your subscription unit limit. Upgrade your subscription to create more units.",
                            subscription: {
                                plan: subscription.plan_name,
                                included_units: Number(unitLimit),
                                current_units: currentUnits,
                                remaining_units: 0,
                            },
                        });
                    }
                }
            } else {
                // Platform administrators retain their existing oversight privileges.
                const propertyResult = await client.query(
                    `
                    SELECT id
                    FROM properties
                    WHERE id = $1
                      AND is_active = true
                    FOR UPDATE
                    `,
                    [propertyId]
                );

                if (propertyResult.rowCount === 0) {
                    await client.query("ROLLBACK");

                    return res.status(404).json({
                        message: "Property not found or inactive",
                    });
                }
            }

            // STEP 8: Create the unit.
            const unitResult = await client.query(
                `
                INSERT INTO units (
                    property_id,
                    unit_number,
                    monthly_rent,
                    description
                )
                VALUES ($1, $2, $3, $4)
                RETURNING *
                `,
                [
                    propertyId,
                    unit_number,
                    monthly_rent,
                    description || null,
                ]
            );

            await client.query("COMMIT");

            return res.status(201).json({
                message: "Unit created successfully",
                unit: unitResult.rows[0],
            });

        } catch (error) {
            if (client) {
                await client.query("ROLLBACK");
            }

            if (error.code === "23505") {
                return res.status(409).json({
                    message: "This unit number already exists in this property",
                });
            }

            console.error("Create unit error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);



router.get(
    "/properties/:id/units",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {
        const propertyId = req.params.id;

        // 1. Validate property ID
        if (!z.uuid().safeParse(propertyId).success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        // 2. Validate unit status filter
        const status = req.query.status || "active";

        if (!["active", "archived", "all"].includes(status)) {
            return res.status(400).json({
                message: "Invalid unit status filter",
            });
        }

        try {
            let propertyQuery;
            let propertyValues;

            // 3. Check property access
            if (req.session.role === "landlord") {
                propertyQuery = `
                    SELECT p.id
                    FROM properties p
                    JOIN landlord_profiles lp
                        ON p.landlord_id = lp.id
                    WHERE p.id = $1
                    AND lp.user_id = $2
                `;

                propertyValues = [
                    propertyId,
                    req.session.userId,
                ];

            } else if (req.session.role === "property_manager") {
                propertyQuery = `
                    SELECT p.id
                    FROM properties p
                    JOIN property_managers pm
                        ON pm.property_id = p.id
                    WHERE p.id = $1
                    AND pm.manager_user_id = $2
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                `;

                propertyValues = [
                    propertyId,
                    req.session.userId,
                ];

            } else {
                propertyQuery = `
                    SELECT id
                    FROM properties
                    WHERE id = $1
                `;

                propertyValues = [propertyId];
            }

            const propertyResult = await pool.query(
                propertyQuery,
                propertyValues
            );

            if (propertyResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Property not found or access denied",
                });
            }

            // 4. Retrieve units using the requested status
            const unitsResult = await pool.query(
                `SELECT
                    id,
                    property_id,
                    unit_number,
                    monthly_rent,
                    description,
                    status,
                    created_at,
                    updated_at
                 FROM units
                 WHERE property_id = $1
                 AND ($2 = 'all' OR status = $2)
                 ORDER BY unit_number ASC`,
                [propertyId, status]
            );

            // 5. Return units
            return res.status(200).json({
                message: "Units retrieved successfully",
                property_id: propertyId,
                status_filter: status,
                count: unitsResult.rows.length,
                units: unitsResult.rows,
            });

        } catch (error) {
            console.error(
                "Get property units error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred",
            });
        }
    }
);

// ==========================================
// GET ALL UNITS (PLATFORM ADMIN OVERSIGHT)
// ==========================================

router.get(
    "/units",
    requireAuth,
    requireRole("platform_admin"),
    async (req, res) => {

        // 1. Read and validate filters
        const status = req.query.status || "all";
        const search = (req.query.q || "").trim();

        const allowedStatuses = [
            "active",
            "maintenance",
            "inactive",
            "archived",
            "all",
        ];

        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({
                message: "Invalid unit status filter",
            });
        }

        try {

            // 2. Retrieve units across all properties
            const result = await pool.query(
                `SELECT
                    u.id,
                    u.property_id,
                    u.unit_number,
                    u.monthly_rent,
                    u.description,
                    u.status,
                    u.created_at,
                    u.updated_at,

                    p.property_name,
                    p.address,
                    p.town,
                    p.county,
                    p.is_active AS property_is_active,

                    lp.id AS landlord_profile_id,
                    usr.id AS landlord_user_id,
                    usr.full_name AS landlord_name,
                    usr.email AS landlord_email

                FROM units u

                JOIN properties p
                    ON p.id = u.property_id

                JOIN landlord_profiles lp
                    ON lp.id = p.landlord_id

                JOIN users usr
                    ON usr.id = lp.user_id

                WHERE
                    ($1 = 'all' OR u.status = $1)

                    AND (
                        $2 = ''
                        OR u.unit_number ILIKE '%' || $2 || '%'
                        OR p.property_name ILIKE '%' || $2 || '%'
                        OR p.address ILIKE '%' || $2 || '%'
                        OR p.town ILIKE '%' || $2 || '%'
                        OR p.county ILIKE '%' || $2 || '%'
                        OR usr.full_name ILIKE '%' || $2 || '%'
                        OR usr.email ILIKE '%' || $2 || '%'
                    )

                ORDER BY
                    p.property_name ASC,
                    u.unit_number ASC`,
                [status, search]
            );

            // 3. Return all matching units
            return res.status(200).json({
                message: "All units retrieved successfully",
                status_filter: status,
                search,
                count: result.rows.length,
                units: result.rows,
            });

        } catch (error) {

            console.error(
                "Get all units error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred",
            });
        }
    }
);


router.get(
    "/units/:id",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {
        const unitId = req.params.id;

        if (!z.uuid().safeParse(unitId).success) {
            return res.status(400).json({
                message: "Invalid unit ID",
            });
        }

        try {
            let query;
            let values;

            if (req.session.role === "landlord") {
                query = `
                    SELECT
                        u.id,
                        u.property_id,
                        u.unit_number,
                        u.monthly_rent,
                        u.description,
                        u.status,
                        u.created_at,
                        u.updated_at
                    FROM units u
                    JOIN properties p
                        ON u.property_id = p.id
                    JOIN landlord_profiles lp
                        ON p.landlord_id = lp.id
                    WHERE u.id = $1
                    AND lp.user_id = $2
                `;

                values = [unitId, req.session.userId];

            } else if (req.session.role === "property_manager") {
                query = `
                    SELECT
                        u.id,
                        u.property_id,
                        u.unit_number,
                        u.monthly_rent,
                        u.description,
                        u.status,
                        u.created_at,
                        u.updated_at
                    FROM units u
                    JOIN properties p
                        ON u.property_id = p.id
                    JOIN property_managers pm
                        ON pm.property_id = p.id
                    WHERE u.id = $1
                    AND pm.manager_user_id = $2
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                `;

                values = [unitId, req.session.userId];

            } else {
                query = `
                    SELECT
                        id,
                        property_id,
                        unit_number,
                        monthly_rent,
                        description,
                        status,
                        created_at,
                        updated_at
                    FROM units
                    WHERE id = $1
                `;

                values = [unitId];
            }

            const result = await pool.query(query, values);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Unit not found or access denied",
                });
            }

            return res.status(200).json({
                message: "Unit retrieved successfully",
                unit: result.rows[0],
            });

        } catch (error) {
            console.error("Get unit error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred",
            });
        }
    }
);

const updateUnitSchema = z.object({
    unit_number: z.string()
        .trim()
        .min(1, "Unit number is required")
        .max(50)
        .optional(),

    monthly_rent: z.coerce.number()
        .positive("Monthly rent must be greater than zero")
        .optional(),

    description: z.string()
        .trim()
        .max(2000)
        .nullable()
        .optional(),
}).strict().refine(
    (data) => Object.keys(data).length > 0,
    {
        message: "At least one field must be provided",
    }
);

router.patch(
    "/units/:id",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const unitId = req.params.id;

        if (!z.uuid().safeParse(unitId).success) {
            return res.status(400).json({
                message: "Invalid unit ID",
            });
        }

        const validation = updateUnitSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid unit details",
                errors: validation.error.issues,
            });
        }

        const updates = validation.data;

        const allowedFields = [
            "unit_number",
            "monthly_rent",
            "description",
        ];

        const values = [];
        const setClauses = [];

        for (const field of allowedFields) {
            if (Object.prototype.hasOwnProperty.call(updates, field)) {
                values.push(updates[field]);
                setClauses.push(`${field} = $${values.length}`);
            }
        }

        setClauses.push("updated_at = NOW()");

        values.push(unitId);

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            let ownershipCondition;

            if (req.session.role === "landlord") {
                ownershipCondition = `
                    AND EXISTS (
                        SELECT 1
                        FROM landlord_profiles lp
                        WHERE lp.id = p.landlord_id
                        AND lp.user_id = $${values.length + 1}
                    )
                `;

                values.push(req.session.userId);
            } else {
                ownershipCondition = "";
            }

            const result = await client.query(
                `UPDATE units u
                 SET ${setClauses.join(", ")}
                 FROM properties p
                 WHERE u.id = $${values.length - (req.session.role === "landlord" ? 1 : 0)}
                 AND u.property_id = p.id
                 AND p.is_active = true
                 ${ownershipCondition}
                 RETURNING
                    u.id,
                    u.property_id,
                    u.unit_number,
                    u.monthly_rent,
                    u.description,
                    u.status,
                    u.updated_at`,
                values
            );

            if (result.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Unit not found or access denied",
                });
            }

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Unit updated successfully",
                unit: result.rows[0],
            });

        } catch (error) {
            if (client) {
                await client.query("ROLLBACK");
            }

            if (error.code === "23505") {
                return res.status(409).json({
                    message: "This unit number already exists in this property",
                });
            }

            if (error.code === "23514") {
                return res.status(400).json({
                    message: "Invalid unit details",
                });
            }

            console.error("Update unit error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

router.patch(
    "/units/:id/archive",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const unitId = req.params.id;

        // 1. Validate the unit ID
        if (!z.uuid().safeParse(unitId).success) {
            return res.status(400).json({
                message: "Invalid unit ID",
            });
        }

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 2. Find and lock the unit and its property
            let query = `
                SELECT
                    u.id,
                    u.status,
                    u.unit_number
                FROM units u
                JOIN properties p ON p.id = u.property_id
                WHERE u.id = $1
                AND p.is_active = true
            `;

            const values = [unitId];

            if (req.session.role === "landlord") {
                query += `
                    AND EXISTS (
                        SELECT 1
                        FROM landlord_profiles lp
                        WHERE lp.id = p.landlord_id
                        AND lp.user_id = $2
                    )
                `;

                values.push(req.session.userId);
            }

            query += ` FOR UPDATE OF u, p`;

            const unitResult = await client.query(query, values);

            if (unitResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Unit not found or access denied",
                });
            }

            const unit = unitResult.rows[0];

            // 3. Prevent archiving an already archived unit
            if (unit.status === "archived") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This unit is already archived",
                });
            }

            // 4. Check for active or scheduled leases
            const leaseResult = await client.query(
                `SELECT id, status
                 FROM leases
                 WHERE unit_id = $1
                 AND status IN ('active', 'scheduled')
                 LIMIT 1`,
                [unitId]
            );

            if (leaseResult.rows.length > 0) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot archive a unit with an active or scheduled lease",
                });
            }

            // 5. Archive the unit
            const result = await client.query(
                `UPDATE units
                 SET status = 'archived',
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING *`,
                [unitId]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Unit archived successfully",
                unit: result.rows[0],
            });

        } catch (error) {
            if (client) {
                await client.query("ROLLBACK");
            }

            console.error("Archive unit error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

router.patch(
    "/units/:id/restore",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const unitId = req.params.id;

        // 1. Validate unit ID
        if (!z.uuid().safeParse(unitId).success) {
            return res.status(400).json({
                message: "Invalid unit ID",
            });
        }

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 2. Find and lock the unit and its property
            let query = `
                SELECT
                    u.id,
                    u.unit_number,
                    u.status
                FROM units u
                JOIN properties p ON p.id = u.property_id
                WHERE u.id = $1
                AND p.is_active = true
            `;

            const values = [unitId];

            if (req.session.role === "landlord") {
                query += `
                    AND EXISTS (
                        SELECT 1
                        FROM landlord_profiles lp
                        WHERE lp.id = p.landlord_id
                        AND lp.user_id = $2
                    )
                `;

                values.push(req.session.userId);
            }

            query += ` FOR UPDATE OF u, p`;

            const unitResult = await client.query(query, values);

            if (unitResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Unit not found or access denied",
                });
            }

            const unit = unitResult.rows[0];

            // 3. Only archived units can be restored
            if (unit.status !== "archived") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This unit is not archived",
                });
            }

            // 4. Restore the unit
            const result = await client.query(
                `UPDATE units
                 SET status = 'active',
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING *`,
                [unitId]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Unit restored successfully",
                unit: result.rows[0],
            });

        } catch (error) {
            if (client) {
                await client.query("ROLLBACK");
            }

            console.error("Restore unit error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);




module.exports = router;