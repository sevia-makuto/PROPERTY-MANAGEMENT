
const express = require("express");
const { z } = require("zod");
const crypto = require("crypto");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");
const { createAuditLog } = require("../services/auditLogService");
const {
    sendTenantInvitationEmail,
    sendManagerInvitationEmail,
} = require("../utils/emailService");

const router = express.Router();

const createPropertySchema = z.object({
    property_name: z.string()
        .trim()
        .min(3)
        .max(150),

    description: z.string()
        .trim()
        .max(2000)
        .optional(),

    address: z.string()
        .trim()
        .min(3)
        .max(255),

    county: z.string()
        .trim()
        .max(100)
        .optional(),

    town: z.string()
        .trim()
        .max(100)
        .optional(),

    landlord_id: z.string()
        .uuid()
        .optional(),
});


router.post(
    "/",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {

        const validation = createPropertySchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Property validation failed",
                errors: validation.error.issues.map((issue) => ({
                    field: issue.path.join("."),
                    message: issue.message,
                })),
            });
        }

        const {
            property_name,
            description,
            address,
            county,
            town,
            landlord_id,
        } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            let ownerProfileId;

            // CASE 1: Landlord creates their own property.
            if (req.session.role === "landlord") {

                // Lock the landlord profile to coordinate
                // subscription-controlled operations.
                const landlordResult = await client.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1
                     FOR UPDATE`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                ownerProfileId = landlordResult.rows[0].id;

                // Retrieve and lock the landlord's subscription.
                const subscriptionResult = await client.query(
                    `SELECT
                        s.id,
                        s.status,
                        s.is_grandfathered,
                        s.grace_ends_at,
                        sp.name AS plan_name,
                        sp.included_units,
                        sp.is_custom
                     FROM subscriptions s
                     LEFT JOIN subscription_plans sp
                        ON sp.id = s.plan_id
                     WHERE s.landlord_id = $1
                     FOR UPDATE OF s`,
                    [ownerProfileId]
                );

                const subscription = subscriptionResult.rows[0];

                // No subscription assigned.
                if (!subscription) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        code: "SUBSCRIPTION_REQUIRED",
                        message:
                            "An active subscription is required to create properties. Please subscribe to continue.",
                    });
                }

                // Grandfathered landlords retain their existing access.
                if (subscription.is_grandfathered) {

                    if (subscription.status !== "active") {
                        await client.query("ROLLBACK");

                        return res.status(403).json({
                            code: "SUBSCRIPTION_INACTIVE",
                            message:
                                "Your grandfathered subscription is not active. Please contact the administrator.",
                        });
                    }

                } else {

                    // Active subscriptions are allowed.
                    const isActive =
                        subscription.status === "active";

                    // Past-due subscriptions are allowed only
                    // while their grace period is still valid.
                    const isWithinGracePeriod =
                        subscription.status === "past_due" &&
                        subscription.grace_ends_at &&
                        new Date(subscription.grace_ends_at) > new Date();

                    if (!isActive && !isWithinGracePeriod) {
                        await client.query("ROLLBACK");

                        return res.status(403).json({
                            code: "SUBSCRIPTION_INACTIVE",
                            message:
                                "Your subscription is not active. Please activate or renew your subscription to create properties.",
                        });
                    }
                }
            }

            // CASE 2: Platform administrator creates a property.
            // Preserve the existing administrator workflow.
            else if (req.session.role === "platform_admin") {

                if (!landlord_id) {
                    await client.query("ROLLBACK");

                    return res.status(400).json({
                        message: "A landlord must be selected",
                    });
                }

                const landlordResult = await client.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE id = $1`,
                    [landlord_id]
                );

                if (landlordResult.rows.length === 0) {
                    await client.query("ROLLBACK");

                    return res.status(404).json({
                        message: "Selected landlord does not exist",
                    });
                }

                ownerProfileId = landlordResult.rows[0].id;
            }

            // Create the property.
            const propertyResult = await client.query(
                `INSERT INTO properties (
                    landlord_id,
                    property_name,
                    description,
                    address,
                    county,
                    town
                )
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING *`,
                [
                    ownerProfileId,
                    property_name,
                    description || null,
                    address,
                    county || null,
                    town || null,
                ]
            );

            const property = propertyResult.rows[0];

            // Record property creation in the audit log.
            await createAuditLog(
                {
                    userId: req.session.userId,
                    action: "PROPERTY_CREATED",
                    entityType: "property",
                    entityId: property.id,
                    details: {
                        propertyName: property.property_name,
                        address: property.address,
                        county: property.county,
                        town: property.town,
                        createdByRole: req.session.role,
                        landlordProfileId: ownerProfileId,
                    },
                },
                client
            );

            await client.query("COMMIT");

            return res.status(201).json({
                message: "Property created successfully",
                property,
            });

        } catch (error) {

            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Property creation error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to create property",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);


router.get(
    "/",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {

        const status = req.query.status || "active";

        if (!["active", "archived", "all"].includes(status)) {
            return res.status(400).json({
                message: "Invalid property status filter",
            });
        }

        let client;

        try {
            client = await pool.connect();

            let query;
            let values = [];

            // CASE 1: LANDLORD
            if (req.session.role === "landlord") {

                const landlordResult = await client.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                const landlordId = landlordResult.rows[0].id;

                query = `
                    SELECT
                        p.id,
                        p.property_name,
                        p.description,
                        p.address,
                        p.county,
                        p.town,
                        p.is_active,
                        p.created_at,
                        p.updated_at
                    FROM properties p
                    WHERE p.landlord_id = $1
                `;

                values = [landlordId];

                if (status === "active") {
                    query += " AND p.is_active = TRUE";
                } else if (status === "archived") {
                    query += " AND p.is_active = FALSE";
                }

            }

            // CASE 2: PROPERTY MANAGER
            else if (req.session.role === "property_manager") {

                query = `
                    SELECT
                        p.id,
                        p.property_name,
                        p.description,
                        p.address,
                        p.county,
                        p.town,
                        p.is_active,
                        p.created_at,
                        p.updated_at,
                        u.full_name AS landlord_name,
                        u.email AS landlord_email
                    FROM property_managers pm
                    JOIN properties p
                        ON pm.property_id = p.id
                    JOIN landlord_profiles lp
                        ON p.landlord_id = lp.id
                    JOIN users u
                        ON lp.user_id = u.id
                    WHERE pm.manager_user_id = $1
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                `;

                values = [req.session.userId];

                if (status === "active") {
                    query += " AND p.is_active = TRUE";
                } else if (status === "archived") {
                    query += " AND p.is_active = FALSE";
                }

            }

            // CASE 3: PLATFORM ADMIN
            else {

                query = `
                    SELECT
                        p.id,
                        p.property_name,
                        p.description,
                        p.address,
                        p.county,
                        p.town,
                        p.is_active,
                        p.created_at,
                        p.updated_at,
                        u.full_name AS landlord_name,
                        u.email AS landlord_email
                    FROM properties p
                    JOIN landlord_profiles lp
                        ON p.landlord_id = lp.id
                    JOIN users u
                        ON lp.user_id = u.id
                `;

                if (status === "active") {
                    query += " WHERE p.is_active = TRUE";
                } else if (status === "archived") {
                    query += " WHERE p.is_active = FALSE";
                }
            }

            query += " ORDER BY p.created_at DESC";

            const result = await client.query(query, values);

            return res.status(200).json({
                message: "Properties retrieved successfully",
                count: result.rows.length,
                properties: result.rows,
            });

        } catch (error) {
            console.error("Property listing error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve properties",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

router.get(
    "/:id",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {

        const propertyId = req.params.id;

        const idValidation = z.uuid().safeParse(propertyId);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        try {
            let result;

            // CASE 1: LANDLORD
            if (req.session.role === "landlord") {

                const landlordResult = await pool.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                const landlordId = landlordResult.rows[0].id;

                result = await pool.query(
                    `SELECT
                        id,
                        landlord_id,
                        property_name,
                        description,
                        address,
                        county,
                        town,
                        is_active,
                        created_at,
                        updated_at
                     FROM properties
                     WHERE id = $1
                     AND landlord_id = $2`,
                    [propertyId, landlordId]
                );

            }

            // CASE 2: PROPERTY MANAGER
            else if (req.session.role === "property_manager") {

                result = await pool.query(
                    `SELECT
                        p.id,
                        p.landlord_id,
                        p.property_name,
                        p.description,
                        p.address,
                        p.county,
                        p.town,
                        p.is_active,
                        p.created_at,
                        p.updated_at,
                        u.full_name AS landlord_name,
                        u.email AS landlord_email
                     FROM property_managers pm
                     JOIN properties p
                        ON pm.property_id = p.id
                     JOIN landlord_profiles lp
                        ON p.landlord_id = lp.id
                     JOIN users u
                        ON lp.user_id = u.id
                     WHERE p.id = $1
                     AND pm.manager_user_id = $2
                     AND pm.status = 'approved'
                     AND pm.revoked_at IS NULL`,
                    [propertyId, req.session.userId]
                );

            }

            // CASE 3: PLATFORM ADMIN
            else {

                result = await pool.query(
                    `SELECT
                        p.id,
                        p.landlord_id,
                        p.property_name,
                        p.description,
                        p.address,
                        p.county,
                        p.town,
                        p.is_active,
                        p.created_at,
                        p.updated_at,
                        u.full_name AS landlord_name,
                        u.email AS landlord_email
                     FROM properties p
                     JOIN landlord_profiles lp
                        ON p.landlord_id = lp.id
                     JOIN users u
                        ON lp.user_id = u.id
                     WHERE p.id = $1`,
                    [propertyId]
                );
            }

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Property not found",
                });
            }

            return res.status(200).json({
                message: "Property retrieved successfully",
                property: result.rows[0],
            });

        } catch (error) {
            console.error("Get property error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve property",
            });
        }
    }
);

const updatePropertySchema = z.object({
    property_name: z.string()
        .trim()
        .min(3)
        .max(150)
        .optional(),

    description: z.string()
        .trim()
        .max(2000)
        .nullable()
        .optional(),

    address: z.string()
        .trim()
        .min(3)
        .max(255)
        .optional(),

    county: z.string()
        .trim()
        .max(100)
        .nullable()
        .optional(),

    town: z.string()
        .trim()
        .max(100)
        .nullable()
        .optional(),
}).strict().refine(
    (data) => Object.keys(data).length > 0,
    "At least one property field must be provided"
);

router.patch(
    "/:id",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {

        const propertyId = req.params.id;

        const idValidation = z.uuid().safeParse(propertyId);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const validation = updatePropertySchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Property validation failed",
                errors: validation.error.issues.map((issue) => ({
                    field: issue.path.join("."),
                    message: issue.message,
                })),
            });
        }

        const updates = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            let landlordId = null;

            // 1. Resolve landlord profile.
            if (req.session.role === "landlord") {
                const landlordResult = await client.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                landlordId = landlordResult.rows[0].id;
            }

            // 2. Retrieve and lock the active property.
            const existingResult = await client.query(
                `SELECT *
                 FROM properties
                 WHERE id = $1
                 AND ($2::uuid IS NULL OR landlord_id = $2)
                 AND is_active = TRUE
                 FOR UPDATE`,
                [propertyId, landlordId]
            );

            if (existingResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Active property not found",
                });
            }

            const existingProperty = existingResult.rows[0];

            // 3. Build UPDATE query using allowed column names.
            const allowedFields = {
                property_name: "property_name",
                description: "description",
                address: "address",
                county: "county",
                town: "town",
            };

            const fields = Object.keys(updates);
            const setClauses = [];
            const values = [];

            fields.forEach((field, index) => {
                setClauses.push(
                    `${allowedFields[field]} = $${index + 1}`
                );

                values.push(updates[field]);
            });

            setClauses.push("updated_at = NOW()");

            values.push(propertyId);

            let updateQuery = `
                UPDATE properties
                SET ${setClauses.join(", ")}
                WHERE id = $${values.length}
            `;

            if (landlordId !== null) {
                values.push(landlordId);

                updateQuery += `
                    AND landlord_id = $${values.length}
                `;
            }

            updateQuery += " RETURNING *";

            // 4. Update the property.
            const updateResult = await client.query(
                updateQuery,
                values
            );

            const updatedProperty = updateResult.rows[0];

            // 5. Record the update in the audit log.
            await createAuditLog(
                {
                    userId: req.session.userId,
                    action: "PROPERTY_UPDATED",
                    entityType: "property",
                    entityId: propertyId,
                    details: {
                        propertyName: updatedProperty.property_name,
                        updatedByRole: req.session.role,
                        changes: fields.reduce((result, field) => {
                            result[field] = {
                                old: existingProperty[field],
                                new: updatedProperty[field],
                            };

                            return result;
                        }, {}),
                    },
                },
                client
            );

            // 6. Commit transaction.
            await client.query("COMMIT");

            return res.status(200).json({
                message: "Property updated successfully",
                property: updatedProperty,
            });

        } catch (error) {

            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Property update rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Update property error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to update property",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

router.patch(
    "/:id/archive",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const idValidation = z.uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const propertyId = idValidation.data;
        const client = await pool.connect();

        try {
            await client.query("BEGIN");

            let landlordId = null;

            if (req.session.role === "landlord") {
                const landlordResult = await client.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                landlordId = landlordResult.rows[0].id;
            }

            // Lock the property and verify ownership.
            const propertyResult = await client.query(
                `SELECT id, property_name, is_active
                 FROM properties
                 WHERE id = $1
                 AND ($2::uuid IS NULL OR landlord_id = $2)
                 FOR UPDATE`,
                [propertyId, landlordId]
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found",
                });
            }

            const property = propertyResult.rows[0];

            if (!property.is_active) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Property is already archived",
                });
            }

            // Prevent archiving when active or scheduled leases exist.
            const leaseResult = await client.query(
                `SELECT l.id
                 FROM leases l
                 JOIN units u ON u.id = l.unit_id
                 WHERE u.property_id = $1
                 AND l.status IN ('active', 'scheduled')
                 LIMIT 1`,
                [propertyId]
            );

            if (leaseResult.rows.length > 0) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot archive property with active or scheduled leases",
                });
            }

            // Prevent archiving when active tenant associations exist.
            const tenantResult = await client.query(
                `SELECT id
                 FROM property_tenants
                 WHERE property_id = $1
                 AND status = 'active'
                 LIMIT 1`,
                [propertyId]
            );

            if (tenantResult.rows.length > 0) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot archive property with active tenants",
                });
            }

            // Archive the property.
            const updateResult = await client.query(
                `UPDATE properties
                 SET is_active = FALSE,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING id, property_name, is_active, updated_at`,
                [propertyId]
            );

            const archivedProperty = updateResult.rows[0];

            // Record the archive event in the same transaction.
            await createAuditLog(
                {
                    userId: req.session.userId,
                    action: "PROPERTY_ARCHIVED",
                    entityType: "property",
                    entityId: propertyId,
                    details: {
                        propertyName: property.property_name,
                        previousStatus: "active",
                        newStatus: "archived",
                        archivedByRole: req.session.role,
                    },
                },
                client
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Property archived successfully",
                property: archivedProperty,
            });

        } catch (error) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Archive rollback error:",
                    rollbackError.message
                );
            }

            console.error("Archive property error:", error.message);

            return res.status(500).json({
                message: "Failed to archive property",
            });

        } finally {
            client.release();
        }
    }
);

router.patch(
    "/:id/restore",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const idValidation = z.uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const propertyId = idValidation.data;
        const client = await pool.connect();

        try {
            await client.query("BEGIN");

            let landlordId = null;

            if (req.session.role === "landlord") {
                const landlordResult = await client.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    await client.query("ROLLBACK");

                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                landlordId = landlordResult.rows[0].id;
            }

            // Lock the property and verify ownership.
            const propertyResult = await client.query(
                `SELECT id, property_name, is_active
                 FROM properties
                 WHERE id = $1
                 AND ($2::uuid IS NULL OR landlord_id = $2)
                 FOR UPDATE`,
                [propertyId, landlordId]
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found",
                });
            }

            const property = propertyResult.rows[0];

            if (property.is_active) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Property is already active",
                });
            }

            // Restore the property.
            const updateResult = await client.query(
                `UPDATE properties
                 SET is_active = TRUE,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING id, property_name, is_active, updated_at`,
                [propertyId]
            );

            const restoredProperty = updateResult.rows[0];

            // Record the restore event in the same transaction.
            await createAuditLog(
                {
                    userId: req.session.userId,
                    action: "PROPERTY_RESTORED",
                    entityType: "property",
                    entityId: propertyId,
                    details: {
                        propertyName: property.property_name,
                        previousStatus: "archived",
                        newStatus: "active",
                        restoredByRole: req.session.role,
                    },
                },
                client
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Property restored successfully",
                property: restoredProperty,
            });

        } catch (error) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Restore rollback error:",
                    rollbackError.message
                );
            }

            console.error("Restore property error:", error.message);

            return res.status(500).json({
                message: "Failed to restore property",
            });

        } finally {
            client.release();
        }
    }
);

const managerInvitationSchema = z.object({
    email: z.string()
        .trim()
        .email("A valid email address is required")
        .max(254)
        .transform((email) => email.toLowerCase()),
}).strict();

router.post(
    "/:id/managers/invite",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        const idValidation = z.uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const bodyValidation = managerInvitationSchema.safeParse(req.body);

        if (!bodyValidation.success) {
            return res.status(400).json({
                message: "Invalid invitation details",
                errors: bodyValidation.error.issues,
            });
        }

        const propertyId = idValidation.data;
        const email = bodyValidation.data.email;

        const client = await pool.connect();

        let transactionCommitted = false;

        try {
            await client.query("BEGIN");

            // 1. Resolve the landlord profile.
            const landlordResult = await client.query(
                `SELECT id
                 FROM landlord_profiles
                 WHERE user_id = $1`,
                [req.session.userId]
            );

            if (landlordResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Landlord profile not found",
                });
            }

            const landlordId = landlordResult.rows[0].id;

            // 2. Verify property ownership and lock the property.
            // Only the landlord who owns the property can invite a manager.
            const propertyResult = await client.query(
                `SELECT id, property_name
                 FROM properties
                 WHERE id = $1
                 AND landlord_id = $2
                 AND is_active = TRUE
                 FOR UPDATE`,
                [propertyId, landlordId]
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Active property not found",
                });
            }

            const property = propertyResult.rows[0];

            // 3. Check whether this email already belongs to an account.
            const userResult = await client.query(
                `SELECT id, role, is_active
                 FROM users
                 WHERE LOWER(email) = $1`,
                [email]
            );

            if (userResult.rows.length > 0) {
                const existingUser = userResult.rows[0];

                if (existingUser.role !== "property_manager") {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This email belongs to an account with a different role",
                    });
                }

                if (!existingUser.is_active) {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This property manager account is inactive",
                    });
                }
            }

            // 4. Expire old pending invitations.
            await client.query(
                `UPDATE manager_invitations
                 SET status = 'expired'
                 WHERE property_id = $1
                 AND LOWER(invited_email) = $2
                 AND status = 'pending'
                 AND expires_at <= NOW()`,
                [propertyId, email]
            );

            // 5. Generate a new secure token.
            const token = crypto.randomBytes(32).toString("hex");

            const tokenHash = crypto
                .createHash("sha256")
                .update(token)
                .digest("hex");

            const expiresAt = new Date(
                Date.now() + 24 * 60 * 60 * 1000
            );

            // 6. Check for an existing valid pending invitation.
            const existingInvitationResult = await client.query(
                `SELECT id
                 FROM manager_invitations
                 WHERE property_id = $1
                 AND LOWER(invited_email) = $2
                 AND status = 'pending'
                 AND expires_at > NOW()
                 FOR UPDATE`,
                [propertyId, email]
            );

            let invitation;
            let isResend = false;

            if (existingInvitationResult.rows.length > 0) {
                // Rotate the existing invitation token.
                isResend = true;

                const updateResult = await client.query(
                    `UPDATE manager_invitations
                     SET token_hash = $1,
                         expires_at = $2,
                         invited_by = $3
                     WHERE id = $4
                     RETURNING id, property_id, invited_email,
                               status, expires_at, created_at`,
                    [
                        tokenHash,
                        expiresAt,
                        req.session.userId,
                        existingInvitationResult.rows[0].id,
                    ]
                );

                invitation = updateResult.rows[0];

            } else {
                // Create a new invitation.
                const insertResult = await client.query(
                    `INSERT INTO manager_invitations (
                        property_id,
                        invited_email,
                        invited_by,
                        token_hash,
                        expires_at
                    )
                    VALUES ($1, $2, $3, $4, $5)
                    RETURNING id, property_id, invited_email,
                              status, expires_at, created_at`,
                    [
                        propertyId,
                        email,
                        req.session.userId,
                        tokenHash,
                        expiresAt,
                    ]
                );

                invitation = insertResult.rows[0];
            }

            // 7. Commit before attempting email delivery.
            await client.query("COMMIT");
            transactionCommitted = true;

            // 8. Build the manager invitation link.
            const clientUrl = (
                process.env.CLIENT_URL || "http://localhost:5173"
            ).replace(/\/+$/, "");

            const invitationLink =
                `${clientUrl}/manager-invitations/accept?token=${encodeURIComponent(token)}`;

            // 9. Send the invitation email.
            try {
                await sendManagerInvitationEmail(
                    email,
                    invitationLink,
                    property.property_name
                );

            } catch (emailError) {
                console.error(
                    "[MANAGER INVITATION EMAIL ERROR]:",
                    emailError.message
                );

                return res.status(502).json({
                    message: "The invitation was saved, but the email could not be delivered. Please retry the invitation.",
                    invitation,
                });
            }

            // 10. Return success.
            return res.status(isResend ? 200 : 201).json({
                message: isResend
                    ? "Manager invitation resent successfully"
                    : "Manager invitation created and email sent successfully",
                invitation,
            });

        } catch (error) {
            if (!transactionCommitted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Manager invitation rollback error:",
                        rollbackError.message
                    );
                }
            }

            if (error.code === "23505") {
                return res.status(409).json({
                    message: "A pending invitation already exists for this manager and property",
                });
            }

            console.error(
                "Manager invitation error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to create manager invitation",
            });

        } finally {
            client.release();
        }
    }
);

router.delete(
    "/:id/managers/:managerId",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        const { id: propertyId, managerId } = req.params;

        const propertyValidation = z.uuid().safeParse(propertyId);
        const managerValidation = z.uuid().safeParse(managerId);

        if (!propertyValidation.success || !managerValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID or manager ID",
            });
        }

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // Only the landlord who owns the property can revoke its manager.
            const landlordResult = await client.query(
                `SELECT id
                 FROM landlord_profiles
                 WHERE user_id = $1`,
                [req.session.userId]
            );

            if (landlordResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Landlord profile not found",
                });
            }

            const landlordId = landlordResult.rows[0].id;

            const propertyResult = await client.query(
                `SELECT id, property_name
                 FROM properties
                 WHERE id = $1
                 AND landlord_id = $2
                 FOR UPDATE`,
                [propertyId, landlordId]
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found",
                });
            }

            const property = propertyResult.rows[0];

            // Retrieve the manager's details for the audit record.
            const managerResult = await client.query(
                `SELECT id, full_name, email
                 FROM users
                 WHERE id = $1
                 AND role = 'property_manager'`,
                [managerId]
            );

            if (managerResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Manager account not found",
                });
            }

            const manager = managerResult.rows[0];

            // Revoke the active assignment.
            const revokeResult = await client.query(
                `UPDATE property_managers
                 SET revoked_at = NOW(),
                     revoked_by = $3
                 WHERE property_id = $1
                 AND manager_user_id = $2
                 AND revoked_at IS NULL
                 RETURNING
                    id,
                    manager_user_id,
                    property_id,
                    assigned_at,
                    revoked_at,
                    assigned_by,
                    revoked_by`,
                [
                    propertyId,
                    managerId,
                    req.session.userId,
                ]
            );

            if (revokeResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Active manager assignment not found",
                });
            }

            const assignment = revokeResult.rows[0];

            // Record revocation in the same transaction.
            await createAuditLog(
                {
                    userId: req.session.userId,
                    action: "MANAGER_REVOKED",
                    entityType: "property_manager_assignment",
                    entityId: assignment.id,
                    details: {
                        propertyId: property.id,
                        propertyName: property.property_name,
                        managerUserId: manager.id,
                        managerName: manager.full_name,
                        managerEmail: manager.email,
                        revokedByRole: req.session.role,
                    },
                },
                client
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Property manager assignment revoked successfully",
                assignment,
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Revoke manager assignment error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to revoke manager assignment",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);


router.post(
    "/:id/managers/:managerId/assign",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {

        const { id: propertyId, managerId } = req.params;

        // 1. Validate UUIDs.
        const propertyValidation = z.uuid().safeParse(propertyId);
        const managerValidation = z.uuid().safeParse(managerId);

        if (!propertyValidation.success || !managerValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID or manager ID",
            });
        }

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 2. Verify landlord profile.
            const landlordResult = await client.query(
                `SELECT id
                 FROM landlord_profiles
                 WHERE user_id = $1`,
                [req.session.userId]
            );

            if (landlordResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Landlord profile not found",
                });
            }

            const landlordId = landlordResult.rows[0].id;

            // 3. Verify property ownership and lock the property.
            const propertyResult = await client.query(
                `SELECT id, is_active, property_name
                 FROM properties
                 WHERE id = $1
                 AND landlord_id = $2
                 FOR UPDATE`,
                [propertyId, landlordId]
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found",
                });
            }

            const property = propertyResult.rows[0];

            // 4. Ensure the property is active.
            if (!property.is_active) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot assign a manager to an archived property",
                });
            }

            // 5. Find and lock the manager account.
            const managerResult = await client.query(
                `SELECT id, full_name, email, role, is_active
                 FROM users
                 WHERE id = $1
                 FOR UPDATE`,
                [managerId]
            );

            if (managerResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Manager account not found",
                });
            }

            const manager = managerResult.rows[0];

            // 6. Verify manager role.
            if (manager.role !== "property_manager") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This user is not a property manager",
                });
            }

            // 7. Verify manager account is active.
            if (!manager.is_active) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Cannot assign an inactive manager",
                });
            }

            // 8. Create a PENDING assignment.
            // The manager receives no property access until approval.
            const assignmentResult = await client.query(
                `INSERT INTO property_managers (
                    manager_user_id,
                    property_id,
                    assigned_by,
                    status
                 )
                 VALUES ($1, $2, $3, 'pending')
                 ON CONFLICT (manager_user_id, property_id)
                 WHERE revoked_at IS NULL
                 DO NOTHING
                 RETURNING
                    id,
                    manager_user_id,
                    property_id,
                    assigned_by,
                    assigned_at,
                    status,
                    approved_by,
                    approved_at,
                    rejection_reason,
                    revoked_at,
                    revoked_by`,
                [
                    managerId,
                    propertyId,
                    req.session.userId,
                ]
            );

            // 9. Check for an existing non-revoked assignment.
            if (assignmentResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This manager already has a pending or existing assignment for this property",
                });
            }

            const assignment = assignmentResult.rows[0];

            // 10. Record the pending assignment in the audit log.
            await createAuditLog(
                {
                    userId: req.session.userId,
                    action: "MANAGER_ASSIGNMENT_PENDING",
                    entityType: "property_manager_assignment",
                    entityId: assignment.id,
                    details: {
                        propertyId: property.id,
                        propertyName: property.property_name,
                        managerUserId: manager.id,
                        managerName: manager.full_name,
                        managerEmail: manager.email,
                        assignmentStatus: "pending",
                        assignedByRole: req.session.role,
                    },
                },
                client
            );

            // 11. Commit the transaction.
            await client.query("COMMIT");

            return res.status(201).json({
                message: "Manager assignment created successfully. Awaiting landlord approval.",
                manager: {
                    id: manager.id,
                    full_name: manager.full_name,
                    email: manager.email,
                    role: manager.role,
                },
                assignment,
            });

        } catch (error) {

            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Rollback error:", rollbackError.message);
                }
            }

            console.error("Assign manager error:", error.message);

            return res.status(500).json({
                message: "Failed to create manager assignment",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);


const managerAssignmentRejectionSchema = z.object({
    reason: z.string().trim().min(5).max(500),
});

async function reviewManagerAssignment(req, res, decision) {
    const propertyId = req.params.id;
    const assignmentId = req.params.assignmentId;

    if (
        !z.uuid().safeParse(propertyId).success ||
        !z.uuid().safeParse(assignmentId).success
    ) {
        return res.status(400).json({
            message: "Invalid property or assignment ID",
        });
    }

    let rejectionReason = null;

    if (decision === "rejected") {
        const validation =
            managerAssignmentRejectionSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "A rejection reason of 5 to 500 characters is required",
                errors: validation.error.issues,
            });
        }

        rejectionReason = validation.data.reason;
    }

    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        // Confirm that the landlord owns this property.
        const propertyResult = await client.query(
            `SELECT p.id
             FROM properties p
             JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
             WHERE p.id = $1
             AND lp.user_id = $2
             FOR UPDATE OF p`,
            [propertyId, req.session.userId]
        );

        if (propertyResult.rows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                message: "Property not found or you do not own it",
            });
        }

        // Lock the specific assignment being reviewed.
        const assignmentResult = await client.query(
            `SELECT
                pm.id,
                pm.manager_user_id,
                pm.status,
                pm.revoked_at,
                u.full_name
             FROM property_managers pm
             JOIN users u
                ON u.id = pm.manager_user_id
             WHERE pm.id = $1
             AND pm.property_id = $2
             FOR UPDATE OF pm`,
            [assignmentId, propertyId]
        );

        if (assignmentResult.rows.length === 0) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(404).json({
                message: "Manager assignment not found",
            });
        }

        const assignment = assignmentResult.rows[0];

        if (assignment.revoked_at !== null) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(409).json({
                message: "This manager assignment has been revoked",
            });
        }

        if (assignment.status !== "pending") {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(409).json({
                message: `This assignment is already ${assignment.status}`,
            });
        }

        // Approve or reject the pending assignment.
        const updateResult = await client.query(
            `UPDATE property_managers
             SET
                status = $1,
                approved_by = $2,
                approved_at = NOW(),
                rejection_reason = $3
             WHERE id = $4
             AND property_id = $5
             RETURNING
                id,
                manager_user_id,
                property_id,
                status,
                approved_by,
                approved_at,
                rejection_reason`,
            [
                decision,
                req.session.userId,
                rejectionReason,
                assignmentId,
                propertyId,
            ]
        );

        const updatedAssignment = updateResult.rows[0];

        // Record the review in the same transaction.
        await createAuditLog(
            {
                userId: req.session.userId,
                action:
                    decision === "approved"
                        ? "MANAGER_ASSIGNMENT_APPROVED"
                        : "MANAGER_ASSIGNMENT_REJECTED",
                entityType: "property_manager_assignment",
                entityId: assignmentId,
                details: {
                    propertyId,
                    managerId: assignment.manager_user_id,
                    managerName: assignment.full_name,
                    decision,
                    rejectionReason,
                },
            },
            client
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return res.status(200).json({
            message:
                decision === "approved"
                    ? "Manager assignment approved successfully"
                    : "Manager assignment rejected successfully",
            assignment: updatedAssignment,
        });

    } catch (error) {
        if (client && transactionStarted) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error(
            "Review manager assignment error:",
            error.message
        );

        return res.status(500).json({
            message: "Failed to review manager assignment",
        });

    } finally {
        if (client) {
            client.release();
        }
    }
}

router.post(
    "/:id/managers/assignments/:assignmentId/approve",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        return reviewManagerAssignment(req, res, "approved");
    }
);

router.post(
    "/:id/managers/assignments/:assignmentId/reject",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        return reviewManagerAssignment(req, res, "rejected");
    }
);


router.get(
    "/:id/managers",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const propertyId = req.params.id;
        const status = req.query.status || "active";

        if (!z.uuid().safeParse(propertyId).success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const allowedStatuses = [
            "active",
            "pending",
            "approved",
            "rejected",
            "revoked",
            "all",
        ];

        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({
                message: "Invalid manager status filter",
                allowedStatuses,
            });
        }

        try {
            let propertyResult;

            // Verify property access.
            if (req.session.role === "landlord") {
                const landlordResult = await pool.query(
                    `SELECT id
                     FROM landlord_profiles
                     WHERE user_id = $1`,
                    [req.session.userId]
                );

                if (landlordResult.rows.length === 0) {
                    return res.status(403).json({
                        message: "Landlord profile not found",
                    });
                }

                propertyResult = await pool.query(
                    `SELECT id
                     FROM properties
                     WHERE id = $1
                     AND landlord_id = $2`,
                    [propertyId, landlordResult.rows[0].id]
                );
            } else {
                propertyResult = await pool.query(
                    `SELECT id
                     FROM properties
                     WHERE id = $1`,
                    [propertyId]
                );
            }

            if (propertyResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Property not found",
                });
            }

            let query = `
                SELECT
                    pm.id AS assignment_id,
                    u.id AS manager_id,
                    u.full_name,
                    u.email,
                    u.is_active AS manager_account_active,

                    pm.status,
                    pm.assigned_at,
                    pm.revoked_at,
                    pm.approved_at,
                    pm.rejection_reason,

                    assigner.full_name AS assigned_by_name,
                    approver.full_name AS reviewed_by_name,
                    revoker.full_name AS revoked_by_name,

                    CASE
                        WHEN pm.revoked_at IS NOT NULL
                            THEN 'revoked'
                        ELSE pm.status
                    END AS assignment_status

                FROM property_managers pm

                JOIN users u
                    ON pm.manager_user_id = u.id

                JOIN users assigner
                    ON pm.assigned_by = assigner.id

                LEFT JOIN users approver
                    ON pm.approved_by = approver.id

                LEFT JOIN users revoker
                    ON pm.revoked_by = revoker.id

                WHERE pm.property_id = $1
            `;

            if (status === "active" || status === "approved") {
                query += `
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                `;
            } else if (status === "pending") {
                query += `
                    AND pm.status = 'pending'
                    AND pm.revoked_at IS NULL
                `;
            } else if (status === "rejected") {
                query += `
                    AND pm.status = 'rejected'
                    AND pm.revoked_at IS NULL
                `;
            } else if (status === "revoked") {
                query += `
                    AND pm.revoked_at IS NOT NULL
                `;
            }

            query += " ORDER BY pm.assigned_at DESC";

            const result = await pool.query(query, [propertyId]);

            return res.status(200).json({
                message: "Property manager assignments retrieved successfully",
                property_id: propertyId,
                filter: status,
                count: result.rows.length,
                managers: result.rows,
            });

        } catch (error) {
            console.error(
                "Get property managers error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to retrieve property managers",
            });
        }
    }
);


const inviteTenantSchema = z.object({
    email: z.email().trim().toLowerCase().max(254),
});

router.post(
    "/:id/tenants/invite",
    requireAuth,
    requireRole("landlord", "property_manager"),
    async (req, res) => {
        const requestId = crypto.randomUUID();
        const propertyId = req.params.id;

        if (!z.uuid().safeParse(propertyId).success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const validation = inviteTenantSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid tenant email",
                errors: validation.error.issues,
            });
        }

        const email = validation.data.email;

        let client;
        let transactionCommitted = false;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 1. Verify property access and lock the property.
            let propertyQuery;
            let propertyValues;

            if (req.session.role === "landlord") {
                propertyQuery = `
                    SELECT p.id, p.property_name
                    FROM properties p
                    JOIN landlord_profiles lp
                        ON lp.id = p.landlord_id
                    WHERE p.id = $1
                    AND lp.user_id = $2
                
                    AND p.is_active = TRUE
                    FOR UPDATE OF p
                `;

                propertyValues = [
                    propertyId,
                    req.session.userId,
                ];

            } else if (req.session.role === "property_manager") {
                // A property manager may invite tenants only to a property
                // where they currently have an active manager assignment.
                propertyQuery = `
                    SELECT p.id, p.property_name
                    FROM properties p
                    JOIN property_managers pm
                        ON pm.property_id = p.id
                    WHERE p.id = $1
                    AND pm.manager_user_id = $2
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                    AND p.is_active = TRUE
                    FOR UPDATE OF p
                `;

                propertyValues = [
                    propertyId,
                    req.session.userId,
                ];

            } else {
                // Defensive fallback: this route must never allow other roles.
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "You are not permitted to invite tenants",
                });
            }

            const propertyResult = await client.query(
                propertyQuery,
                propertyValues
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found or access denied",
                });
            }

            const property = propertyResult.rows[0];

            // 2. Check existing user account.
            const userResult = await client.query(
                `
                    SELECT id, role, is_active
                    FROM users
                    WHERE LOWER(email) = $1
                    FOR UPDATE
                `,
                [email]
            );

            if (userResult.rows.length > 0) {
                const existingUser = userResult.rows[0];

                if (existingUser.role !== "tenant") {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This email belongs to an account that cannot be registered as a tenant",
                    });
                }

                if (!existingUser.is_active) {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This tenant account is inactive",
                    });
                }

                // 3. Check existing property association.
                const associationResult = await client.query(
                    `
                        SELECT pt.id, pt.status
                        FROM property_tenants pt
                        JOIN tenant_profiles tp
                            ON tp.id = pt.tenant_id
                        WHERE pt.property_id = $1
                        AND tp.user_id = $2
                        FOR UPDATE OF pt
                    `,
                    [
                        propertyId,
                        existingUser.id,
                    ]
                );

                if (associationResult.rows.length > 0) {
                    const association = associationResult.rows[0];

                    if (association.status === "active") {
                        await client.query("ROLLBACK");

                        return res.status(409).json({
                            message: "This tenant is already active in this property",
                        });
                    }

                    if (association.status === "pending") {
                        await client.query("ROLLBACK");

                        return res.status(409).json({
                            message: "This tenant already has a pending association with this property",
                        });
                    }
                }
            }

            // 4. Expire old invitations.
            await client.query(
                `
                    UPDATE tenant_invitations
                    SET status = 'expired'
                    WHERE property_id = $1
                    AND LOWER(invited_email) = $2
                    AND status = 'pending'
                    AND expires_at <= NOW()
                `,
                [propertyId, email]
            );

            // 5. Generate a secure token.
            const invitationToken = crypto
                .randomBytes(32)
                .toString("hex");

            const tokenHash = crypto
                .createHash("sha256")
                .update(invitationToken)
                .digest("hex");

            // 6. Set expiry.
            const expiresAt = new Date(
                Date.now() + 24 * 60 * 60 * 1000
            );

            // 7. Validate the frontend URL before saving the invitation.
            const frontendUrl = process.env.CLIENT_URL;

            if (!frontendUrl || !frontendUrl.trim()) {
                throw new Error(
                    "CLIENT_URL is missing from environment variables"
                );
            }

            const invitationLink =
                `${frontendUrl.replace(/\/+$/, "")}` +
                `/tenant-invitations/accept?token=${encodeURIComponent(invitationToken)}`;

            // 8. Check for an existing valid pending invitation.
            const existingInvitationResult = await client.query(
                `
                    SELECT id
                    FROM tenant_invitations
                    WHERE property_id = $1
                    AND LOWER(invited_email) = $2
                    AND status = 'pending'
                    AND expires_at > NOW()
                    FOR UPDATE
                `,
                [propertyId, email]
            );

            let invitation;
            let isResend = false;

            if (existingInvitationResult.rows.length > 0) {
                // Rotate the existing invitation token.
                // The previous invitation link will no longer be valid.
                isResend = true;

                const updateResult = await client.query(
                    `
                        UPDATE tenant_invitations
                        SET token_hash = $1,
                            expires_at = $2,
                            invited_by = $3
                        WHERE id = $4
                        RETURNING
                            id,
                            property_id,
                            invited_email,
                            status,
                            expires_at,
                            created_at
                    `,
                    [
                        tokenHash,
                        expiresAt,
                        req.session.userId,
                        existingInvitationResult.rows[0].id,
                    ]
                );

                invitation = updateResult.rows[0];

            } else {
                // Create a new invitation if no valid pending invitation exists.
                const insertResult = await client.query(
                    `
                        INSERT INTO tenant_invitations (
                            property_id,
                            invited_email,
                            invited_by,
                            token_hash,
                            expires_at
                        )
                        VALUES ($1, $2, $3, $4, $5)
                        RETURNING
                            id,
                            property_id,
                            invited_email,
                            status,
                            expires_at,
                            created_at
                    `,
                    [
                        propertyId,
                        email,
                        req.session.userId,
                        tokenHash,
                        expiresAt,
                    ]
                );

                invitation = insertResult.rows[0];
            }

            // 9. Commit the invitation before attempting email delivery.
            await client.query("COMMIT");
            transactionCommitted = true;

            // Release the database connection before making the SMTP request.
            client.release();
            client = null;

            // 10. Send the invitation email after the database commit.
            try {
                await sendTenantInvitationEmail(
                    email,
                    invitationLink,
                    property.property_name
                );

            } catch (emailError) {
                console.error(
                    "[TENANT INVITATION EMAIL ERROR]:",
                    {
                        requestId,
                        errorMessage: emailError.message,
                    }
                );

                return res.status(502).json({
                    message: "The tenant invitation was saved, but the email could not be delivered. Please retry the invitation.",
                    invitation,
                    requestId,
                });
            }

            // 11. Return success.
            return res.status(isResend ? 200 : 201).json({
                message: isResend
                    ? "Tenant invitation resent successfully"
                    : "Tenant invitation created and email sent successfully",
                invitation,
            });

        } catch (error) {
            // Only roll back if the transaction has not already committed.
            if (client && !transactionCommitted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Tenant invitation rollback error:",
                        rollbackError.message
                    );
                }
            }

            console.error("Tenant invitation failed:", {
                requestId,
                errorCode: error.code || "NOT_PROVIDED",
                errorMessage: error.message,
            });

            if (error.code === "23505") {
                return res.status(409).json({
                    message: "A pending invitation already exists for this email and property. Please retry the invitation.",
                    requestId,
                });
            }

            return res.status(500).json({
                message: "Failed to create tenant invitation",
                requestId,
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

module.exports = router;
