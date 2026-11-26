
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const router = express.Router();

router.get(
    "/properties/:id/tenants",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {

        // 1. Validate property ID
        const propertyIdSchema = z.string().uuid();

        const validation = propertyIdSchema.safeParse(req.params.id);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid property ID",
            });
        }

        const propertyId = validation.data;

        try {
            // 2. Check property access based on user role
            let accessQuery;
            let accessValues;

            if (req.session.role === "landlord") {

                accessQuery = `
                    SELECT id
                    FROM properties
                    WHERE id = $1
                    AND landlord_id = (
                        SELECT id
                        FROM landlord_profiles
                        WHERE user_id = $2
                    )
                    AND is_active = true
                `;

                accessValues = [propertyId, req.session.userId];

            } else if (req.session.role === "property_manager") {

                accessQuery = `
                    SELECT p.id
                    FROM properties p
                    JOIN property_managers pm
                        ON pm.property_id = p.id
                    WHERE p.id = $1
                    AND pm.manager_user_id = $2
                    AND pm.revoked_at IS NULL
                    AND p.is_active = true
                `;

                accessValues = [propertyId, req.session.userId];

            } else {

                accessQuery = `
                    SELECT id
                    FROM properties
                    WHERE id = $1
                    AND is_active = true
                `;

                accessValues = [propertyId];
            }

            const accessResult = await pool.query(
                accessQuery,
                accessValues
            );

            if (accessResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Property not found or you do not have access to it.",
                });
            }

            // 3. Retrieve tenants associated with the property
            const tenantsResult = await pool.query(
                `
                SELECT
                    pt.id AS association_id,
                    pt.status AS association_status,
                    pt.created_at AS associated_at,

                    tp.id AS tenant_profile_id,
                    tp.phone,
                    tp.national_id,
                    tp.emergency_contact,

                    u.id AS user_id,
                    u.full_name,
                    u.email

                FROM property_tenants pt

                JOIN tenant_profiles tp
                    ON tp.id = pt.tenant_id

                JOIN users u
                    ON u.id = tp.user_id

                WHERE pt.property_id = $1

                ORDER BY pt.created_at DESC
                `,
                [propertyId]
            );

            return res.status(200).json({
                property_id: propertyId,
                count: tenantsResult.rows.length,
                tenants: tenantsResult.rows,
            });

        } catch (error) {

            console.error(
                "Get property tenants error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred.",
            });
        }
    }
);


router.get(
    "/:id",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {

        // 1. Validate tenant profile ID
        const validation = z.string().uuid().safeParse(req.params.id);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid tenant ID",
            });
        }

        const tenantId = validation.data;

        try {
            // 2. Retrieve tenant and only the property associations
            // that the authenticated user is allowed to see.
            const result = await pool.query(
                `
                SELECT
                    tp.id AS tenant_profile_id,
                    tp.phone,
                    tp.national_id,
                    tp.emergency_contact,
                    tp.created_at AS profile_created_at,

                    u.id AS user_id,
                    u.full_name,
                    u.email,

                    pt.id AS association_id,
                    pt.status AS association_status,
                    pt.created_at AS associated_at,

                    p.id AS property_id,
                    p.property_name,
                    p.address,
                    p.county,
                    p.town

                FROM tenant_profiles tp

                JOIN users u
                    ON u.id = tp.user_id

                JOIN property_tenants pt
                    ON pt.tenant_id = tp.id

                JOIN properties p
                    ON p.id = pt.property_id

                WHERE tp.id = $1

                AND (
                    $2 = 'platform_admin'

                    OR (
                        $2 = 'landlord'
                        AND p.landlord_id = (
                            SELECT id
                            FROM landlord_profiles
                            WHERE user_id = $3
                        )
                    )

                    OR (
                        $2 = 'property_manager'
                        AND EXISTS (
                            SELECT 1
                            FROM property_managers pm
                            WHERE pm.property_id = p.id
                            AND pm.manager_user_id = $3
                            AND pm.revoked_at IS NULL
                        )
                    )
                )

                ORDER BY pt.created_at DESC
                `,
                [
                    tenantId,
                    req.session.role,
                    req.session.userId,
                ]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Tenant not found or you do not have access to this tenant.",
                });
            }

            // 3. Separate tenant details from property associations
            const firstRow = result.rows[0];

            const tenant = {
                tenant_profile_id: firstRow.tenant_profile_id,
                user_id: firstRow.user_id,
                full_name: firstRow.full_name,
                email: firstRow.email,
                phone: firstRow.phone,
                national_id: firstRow.national_id,
                emergency_contact: firstRow.emergency_contact,
                profile_created_at: firstRow.profile_created_at,
            };

            const properties = result.rows.map((row) => ({
                association_id: row.association_id,
                association_status: row.association_status,
                associated_at: row.associated_at,
                property_id: row.property_id,
                property_name: row.property_name,
                address: row.address,
                county: row.county,
                town: row.town,
            }));

            return res.status(200).json({
                tenant,
                properties,
            });

        } catch (error) {

            console.error(
                "Get individual tenant error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred.",
            });
        }
    }
);

router.patch(
    "/properties/:id/tenants/:tenantId/deactivate",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {

        const propertyIdValidation = z.string()
            .uuid()
            .safeParse(req.params.id);

        const tenantIdValidation = z.string()
            .uuid()
            .safeParse(req.params.tenantId);

        if (!propertyIdValidation.success || !tenantIdValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID or tenant profile ID.",
            });
        }

        const propertyId = propertyIdValidation.data;
        const tenantId = tenantIdValidation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 1. Lock the property and verify ownership
            let propertyQuery;
            let propertyValues;

            if (req.session.role === "landlord") {
                propertyQuery = `
                    SELECT p.id
                    FROM properties p
                    WHERE p.id = $1
                    AND p.landlord_id = (
                        SELECT id
                        FROM landlord_profiles
                        WHERE user_id = $2
                    )
                    AND p.is_active = true
                    FOR UPDATE
                `;

                propertyValues = [propertyId, req.session.userId];

            } else {
                propertyQuery = `
                    SELECT id
                    FROM properties
                    WHERE id = $1
                    AND is_active = true
                    FOR UPDATE
                `;

                propertyValues = [propertyId];
            }

            const propertyResult = await client.query(
                propertyQuery,
                propertyValues
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found or you do not have access.",
                });
            }

            // 2. Lock the tenant association
            const associationResult = await client.query(
                `
                SELECT id, status
                FROM property_tenants
                WHERE property_id = $1
                AND tenant_id = $2
                FOR UPDATE
                `,
                [propertyId, tenantId]
            );

            const association = associationResult.rows[0];

            if (!association) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Tenant association not found.",
                });
            }

            if (association.status === "inactive") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This tenant association is already inactive.",
                });
            }

            // 3. Prevent deactivation if active or scheduled leases exist
            const leaseResult = await client.query(
                `
                SELECT id, status
                FROM leases
                WHERE tenant_id = $1
                AND unit_id IN (
                    SELECT id
                    FROM units
                    WHERE property_id = $2
                )
                AND status IN ('active', 'scheduled')
                LIMIT 1
                `,
                [tenantId, propertyId]
            );

            if (leaseResult.rows.length > 0) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This tenant cannot be deactivated while active or scheduled leases exist. Resolve the lease first.",
                });
            }

            // 4. Deactivate the property association
            const updateResult = await client.query(
                `
                UPDATE property_tenants
                SET status = 'inactive'
                WHERE id = $1
                RETURNING id, property_id, tenant_id, status, created_at
                `,
                [association.id]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Tenant association deactivated successfully.",
                association: updateResult.rows[0],
            });

        } catch (error) {

            if (client) {
                await client.query("ROLLBACK");
            }

            console.error(
                "Deactivate tenant association error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred.",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);




router.patch(
    "/properties/:id/tenants/:tenantId/activate",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {

        const propertyValidation = z.string()
            .uuid()
            .safeParse(req.params.id);

        const tenantValidation = z.string()
            .uuid()
            .safeParse(req.params.tenantId);

        if (!propertyValidation.success || !tenantValidation.success) {
            return res.status(400).json({
                message: "Invalid property ID or tenant profile ID.",
            });
        }

        const propertyId = propertyValidation.data;
        const tenantId = tenantValidation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 1. Lock property and verify access
            let propertyQuery;
            let propertyValues;

            if (req.session.role === "landlord") {
                propertyQuery = `
                    SELECT p.id
                    FROM properties p
                    WHERE p.id = $1
                    AND p.landlord_id = (
                        SELECT id
                        FROM landlord_profiles
                        WHERE user_id = $2
                    )
                    AND p.is_active = true
                    FOR UPDATE
                `;

                propertyValues = [propertyId, req.session.userId];

            } else {
                propertyQuery = `
                    SELECT id
                    FROM properties
                    WHERE id = $1
                    AND is_active = true
                    FOR UPDATE
                `;

                propertyValues = [propertyId];
            }

            const propertyResult = await client.query(
                propertyQuery,
                propertyValues
            );

            if (propertyResult.rows.length === 0) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Property not found or you do not have access.",
                });
            }

            // 2. Lock and retrieve tenant account and association
            const associationResult = await client.query(
                `
                SELECT
                    pt.id,
                    pt.status,
                    tp.user_id,
                    u.is_active
                FROM property_tenants pt
                JOIN tenant_profiles tp
                    ON tp.id = pt.tenant_id
                JOIN users u
                    ON u.id = tp.user_id
                WHERE pt.property_id = $1
                AND pt.tenant_id = $2
                FOR UPDATE OF pt, u
                `,
                [propertyId, tenantId]
            );

            const association = associationResult.rows[0];

            if (!association) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Tenant association not found.",
                });
            }

            // 3. Check tenant account status
            if (!association.is_active) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "This tenant account is inactive and cannot be reactivated.",
                });
            }

            // 4. Check association status
            if (association.status === "active") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This tenant association is already active.",
                });
            }

            // 5. Reactivate the existing association
            const updateResult = await client.query(
                `
                UPDATE property_tenants
                SET status = 'active'
                WHERE id = $1
                RETURNING id, property_id, tenant_id, status, created_at
                `,
                [association.id]
            );

            await client.query("COMMIT");

            return res.status(200).json({
                message: "Tenant association reactivated successfully.",
                association: updateResult.rows[0],
            });

        } catch (error) {

            if (client) {
                await client.query("ROLLBACK");
            }

            console.error(
                "Reactivate tenant association error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred.",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);






module.exports = router;
