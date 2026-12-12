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

            // Case 1: Landlord creates their own property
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

                ownerProfileId = landlordResult.rows[0].id;
            }

            // Case 2: Platform administrator creates property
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

// Record the property creation in the audit log.
// This uses the same transaction as property creation.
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
                property: propertyResult.rows[0],
            });

        } catch (error) {

            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Rollback error:", rollbackError.message);
                }
            }

            console.error("Property creation error:", error.message);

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
    requireRole("landlord", "platform_admin"),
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

            // 2. Verify property ownership and lock the property.
            const propertyResult = await client.query(
                `SELECT id, property_name
                 FROM properties
                 WHERE id = $1
                 AND is_active = TRUE
                 AND ($2::uuid IS NULL OR landlord_id = $2)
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
    requireRole("landlord", "platform_admin"),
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

            let propertyResult;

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

                const landlordId = landlordResult.rows[0].id;

                propertyResult = await client.query(
                    `SELECT id, property_name
                     FROM properties
                     WHERE id = $1
                     AND landlord_id = $2
                     FOR UPDATE`,
                    [propertyId, landlordId]
                );

            } else {
                propertyResult = await client.query(
                    `SELECT id, property_name
                     FROM properties
                     WHERE id = $1
                     FOR UPDATE`,
                    [propertyId]
                );
            }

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
                 WHERE id = $1`,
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
    requireRole("landlord", "platform_admin"),
    async (req, res) => {

        const { id: propertyId, managerId } = req.params;

        // 1. Validate UUIDs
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

            // 2. Verify property ownership and lock the property
            let propertyResult;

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

                const landlordId = landlordResult.rows[0].id;

                propertyResult = await client.query(
                    `SELECT id, is_active
                     FROM properties
                     WHERE id = $1
                     AND landlord_id = $2
                     FOR UPDATE`,
                    [propertyId, landlordId]
                );

            } else {

                propertyResult = await client.query(
                    `SELECT id, is_active
                     FROM properties
                     WHERE id = $1
                     FOR UPDATE`,
                    [propertyId]
                );
            }

            // 3. Check whether the property exists
            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found",
                });
            }

            // 4. Check whether the property is active
            if (!propertyResult.rows[0].is_active) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot assign a manager to an archived property",
                });
            }

            // 5. Find and lock the manager account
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

            // 6. Verify manager role
            if (manager.role !== "property_manager") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This user is not a property manager",
                });
            }

            // 7. Verify manager account is active
            if (!manager.is_active) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "Cannot assign an inactive manager",
                });
            }

            // 8. Create the assignment
           const assignmentResult = await client.query(
    `INSERT INTO property_managers (
        manager_user_id,
        property_id,
        assigned_by
     )
     VALUES ($1, $2, $3)
     ON CONFLICT (manager_user_id, property_id)
     WHERE revoked_at IS NULL
     DO NOTHING
     RETURNING
        id,
        manager_user_id,
        property_id,
        assigned_by,
        assigned_at,
        revoked_at,
        revoked_by`,
    [
        managerId,
        propertyId,
        req.session.userId,
    ]
);

            // 9. Check for an existing assignment
            if (assignmentResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This manager is already assigned to this property",
                });
            }

            const assignment = assignmentResult.rows[0];

// 10. Record the manager assignment in the audit log.
await createAuditLog(
    {
        userId: req.session.userId,
        action: "MANAGER_ASSIGNED",
        entityType: "property_manager_assignment",
        entityId: assignment.id,
        details: {
            propertyId: propertyId,
            managerUserId: manager.id,
            managerName: manager.full_name,
            managerEmail: manager.email,
            assignedByRole: req.session.role,
        },
    },
    client
);

// 11. Commit transaction
await client.query("COMMIT");


           

            return res.status(201).json({
                message: "Property manager assigned successfully",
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
                message: "Failed to assign property manager",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);


router.get(
    "/:id/managers",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {

        const propertyId = req.params.id;
        const status = req.query.status || "active";

        // 1. Validate property ID
        const idValidation = z.uuid().safeParse(propertyId);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        // 2. Validate status filter
        if (!["active", "all"].includes(status)) {
            return res.status(400).json({
                message: "Invalid manager status filter",
            });
        }

        try {
            let propertyResult;

            // 3. Verify property access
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

                propertyResult = await pool.query(
                    `SELECT id
                     FROM properties
                     WHERE id = $1
                     AND landlord_id = $2`,
                    [propertyId, landlordId]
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

            // 4. Retrieve manager assignments
            let query = `
                SELECT
                    pm.id AS assignment_id,
                    u.id AS manager_id,
                    u.full_name,
                    u.email,
                    u.is_active AS manager_account_active,
                    pm.assigned_at,
                    pm.revoked_at,
                    assigner.full_name AS assigned_by_name,
                    revoker.full_name AS revoked_by_name,
                    CASE
                        WHEN pm.revoked_at IS NULL THEN 'active'
                        ELSE 'revoked'
                    END AS assignment_status
                FROM property_managers pm
                JOIN users u
                    ON pm.manager_user_id = u.id
                JOIN users assigner
                    ON pm.assigned_by = assigner.id
                LEFT JOIN users revoker
                    ON pm.revoked_by = revoker.id
                WHERE pm.property_id = $1
            `;

            const values = [propertyId];

            // 5. Apply active filter when requested
            if (status === "active") {
                query += " AND pm.revoked_at IS NULL";
            }

            query += " ORDER BY pm.assigned_at DESC";

            const result = await pool.query(query, values);

            // 6. Return results
            return res.status(200).json({
                message: "Property manager assignments retrieved successfully",
                property_id: propertyId,
                filter: status,
                count: result.rows.length,
                managers: result.rows,
            });

        } catch (error) {

            console.error("Get property managers error:", error.message);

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
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const requestId = crypto.randomUUID();
        const propertyId = req.params.id;

        console.log("\n========================================");
        console.log("[TENANT INVITATION] New request");
        console.log("[REQUEST ID]", requestId);
        console.log("[PROPERTY ID]", propertyId);
        console.log("[USER ID]", req.session.userId);
        console.log("[ROLE]", req.session.role);
        console.log("========================================");

        if (!z.uuid().safeParse(propertyId).success) {
            console.error("[INVITATION ERROR] Invalid property ID");

            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const validation = inviteTenantSchema.safeParse(req.body);

        if (!validation.success) {
            console.error("[INVITATION ERROR] Email validation failed");

            return res.status(400).json({
                message: "Invalid tenant email",
                errors: validation.error.issues,
            });
        }

        const email = validation.data.email;

        let client;

        try {
            console.log("[DATABASE] Connecting to PostgreSQL...");

            client = await pool.connect();

            console.log("[DATABASE SUCCESS] Connected");

            await client.query("BEGIN");

            console.log("[DATABASE] Transaction started");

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
            } else {
                propertyQuery = `
                    SELECT id, property_name
                    FROM properties
                    WHERE id = $1
                    AND is_active = TRUE
                    FOR UPDATE
                `;

                propertyValues = [propertyId];
            }

            console.log("[DATABASE] Checking property ownership...");

            const propertyResult = await client.query(
                propertyQuery,
                propertyValues
            );

            if (propertyResult.rows.length === 0) {
                console.error("[INVITATION ERROR] Property not found or access denied");

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found or access denied",
                });
            }

            const property = propertyResult.rows[0];

            console.log("[INVITATION] Property verified:", property.property_name);

            // 2. Check existing user account.
            console.log("[DATABASE] Checking existing tenant account...");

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

                console.log("[INVITATION] Existing account found");

                if (existingUser.role !== "tenant") {
                    console.error("[INVITATION ERROR] Account has another role");

                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This email belongs to an account that cannot be registered as a tenant",
                    });
                }

                if (!existingUser.is_active) {
                    console.error("[INVITATION ERROR] Tenant account is inactive");

                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "This tenant account is inactive",
                    });
                }

                // 3. Check existing property association.
                console.log("[DATABASE] Checking tenant-property association...");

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
                        console.error("[INVITATION ERROR] Tenant already active");

                        await client.query("ROLLBACK");

                        return res.status(409).json({
                            message: "This tenant is already active in this property",
                        });
                    }

                    if (association.status === "pending") {
                        console.error("[INVITATION ERROR] Association already pending");

                        await client.query("ROLLBACK");

                        return res.status(409).json({
                            message: "This tenant already has a pending association with this property",
                        });
                    }
                }
            } else {
                console.log("[INVITATION] No existing account. New tenant will register.");
            }

            // 4. Expire old invitations.
            console.log("[DATABASE] Expiring old invitations...");

            const expiredResult = await client.query(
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

            console.log(
                "[DATABASE] Old invitations expired:",
                expiredResult.rowCount
            );

            // 5. Generate secure token.
            console.log("[INVITATION] Generating secure token...");

            const invitationToken = crypto
                .randomBytes(32)
                .toString("hex");

            const tokenHash = crypto
                .createHash("sha256")
                .update(invitationToken)
                .digest("hex");

            console.log("[INVITATION SUCCESS] Token generated (value hidden)");

            // 6. Set expiry.
            const expiresAt = new Date(
                Date.now() + 24 * 60 * 60 * 1000
            );

            // 7. Save invitation.
            console.log("[DATABASE] Saving invitation...");

            const invitationResult = await client.query(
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

            console.log(
                "[DATABASE SUCCESS] Invitation saved:",
                invitationResult.rows[0].id
            );

            // 8. Build invitation link.
            const frontendUrl = process.env.CLIENT_URL;

            if (!frontendUrl) {
                throw new Error("CLIENT_URL is missing from environment variables");
            }

            const invitationLink =
                `${frontendUrl.replace(/\/+$/, "")}` +
                `/tenant-invitations/accept?token=${encodeURIComponent(invitationToken)}`;

            // 9. Send email.
            console.log("[EMAIL] Starting tenant invitation email...");
            console.log("[EMAIL] Recipient:", email);
            console.log("[EMAIL] Property:", property.property_name);

            const emailResult = await sendTenantInvitationEmail(
                email,
                invitationLink,
                property.property_name
            );

            console.log("[EMAIL SUCCESS] Resend accepted invitation");
            console.log("[EMAIL ID]", emailResult?.id || "Not provided");

            // 10. Commit transaction.
            console.log("[DATABASE] Committing invitation transaction...");

            await client.query("COMMIT");

            console.log("[INVITATION COMPLETE] Tenant invitation successful");
            console.log("[REQUEST ID]", requestId);
            console.log("========================================\n");

            return res.status(201).json({
                message: "Tenant invitation email sent successfully",
                invitation: invitationResult.rows[0],
            });

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                    console.error("[DATABASE] Transaction rolled back");
                } catch (rollbackError) {
                    console.error("[DATABASE ROLLBACK ERROR]", rollbackError.message);
                }
            }

            console.error("\n[TENANT INVITATION FAILED]");
            console.error("[REQUEST ID]", requestId);
            console.error("[ERROR MESSAGE]", error.message);
            console.error("[ERROR CODE]", error.code || "Not provided");
            console.error("[ERROR STACK]", error.stack);
            console.error("========================================\n");

            if (error.code === "23505") {
                return res.status(409).json({
                    message: "A pending invitation already exists for this email and property",
                });
            }

            return res.status(500).json({
                message: "Failed to send tenant invitation email",
                requestId,
            });

        } finally {
            if (client) {
                client.release();
                console.log("[DATABASE] Connection released");
            }
        }
    }
);




module.exports = router;