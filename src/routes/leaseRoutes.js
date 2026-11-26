
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const router = express.Router();

const createLeaseSchema = z.object({
    tenant_id: z.string().uuid(),

    unit_id: z.string().uuid(),

    start_date: z.iso.date(),

    end_date: z.iso.date().optional(),

    monthly_rent: z.number()
        .positive()
        .finite(),

    deposit_amount: z.number()
        .nonnegative()
        .finite()
        .default(0),

}).strict().refine(
    (data) => {
        if (!data.end_date) {
            return true;
        }

        return data.end_date > data.start_date;
    },
    {
        message: "End date must be later than start date.",
        path: ["end_date"],
    }
);

router.post(
    "/",
    requireAuth,
    requireRole("landlord", "property_manager", "platform_admin"),
    async (req, res) => {

        // 1. Validate request body
        const validation = createLeaseSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid lease information.",
                errors: validation.error.issues,
            });
        }

        const {
            tenant_id,
            unit_id,
            start_date,
            end_date,
            monthly_rent,
            deposit_amount,
        } = validation.data;

        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            // 2. Find and lock the property and unit.
            // Also verify that the logged-in user can manage this property.

            let propertyQuery;
            let propertyValues;

            if (req.session.role === "landlord") {

                propertyQuery = `
                    SELECT
                        p.id AS property_id,
                        p.is_active AS property_active,
                        u.id AS unit_id,
                        u.status AS unit_status

                    FROM properties p

                    JOIN landlord_profiles lp
                        ON lp.id = p.landlord_id

                    JOIN units u
                        ON u.property_id = p.id

                    WHERE u.id = $1
                    AND lp.user_id = $2

                    FOR UPDATE OF p, u
                `;

                propertyValues = [unit_id, req.session.userId];

            } else if (req.session.role === "property_manager") {

                propertyQuery = `
                    SELECT
                        p.id AS property_id,
                        p.is_active AS property_active,
                        u.id AS unit_id,
                        u.status AS unit_status

                    FROM properties p

                    JOIN property_managers pm
                        ON pm.property_id = p.id

                    JOIN units u
                        ON u.property_id = p.id

                    WHERE u.id = $1
                    AND pm.manager_user_id = $2
                    AND pm.revoked_at IS NULL

                    FOR UPDATE OF p, u, pm
                `;

                propertyValues = [unit_id, req.session.userId];

            } else {

                propertyQuery = `
                    SELECT
                        p.id AS property_id,
                        p.is_active AS property_active,
                        u.id AS unit_id,
                        u.status AS unit_status

                    FROM properties p

                    JOIN units u
                        ON u.property_id = p.id

                    WHERE u.id = $1

                    FOR UPDATE OF p, u
                `;

                propertyValues = [unit_id];
            }

            const propertyResult = await client.query(
                propertyQuery,
                propertyValues
            );

            const property = propertyResult.rows[0];

            if (!property) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Unit not found or you do not have access to its property.",
                });
            }

            // 3. Check property status
            if (!property.property_active) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot create a lease for an archived property.",
                });
            }

            // 4. Check unit status
            if (property.unit_status !== "active") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "Cannot create a lease for an inactive, archived or maintenance unit.",
                });
            }

            // 5. Lock and verify tenant account
            const tenantResult = await client.query(
                `
                SELECT
                    tp.id,
                    tp.user_id,
                    u.role,
                    u.is_active

                FROM tenant_profiles tp

                JOIN users u
                    ON u.id = tp.user_id

                WHERE tp.id = $1

                FOR UPDATE OF tp, u
                `,
                [tenant_id]
            );

            const tenant = tenantResult.rows[0];

            if (!tenant) {
                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Tenant not found.",
                });
            }

            if (tenant.role !== "tenant" || !tenant.is_active) {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This tenant account is inactive or invalid.",
                });
            }

            // 6. Lock and verify tenant's property association
            const associationResult = await client.query(
                `
                SELECT id, status
                FROM property_tenants
                WHERE property_id = $1
                AND tenant_id = $2
                FOR UPDATE
                `,
                [
                    property.property_id,
                    tenant_id,
                ]
            );

            const association = associationResult.rows[0];

            if (!association || association.status !== "active") {
                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "The tenant must have an active association with this property before a lease can be created.",
                });
            }

            // 7. Determine lease status on the server
            const leaseStatus = start_date >
                new Date().toISOString().slice(0, 10)
                    ? "scheduled"
                    : "active";

            // 8. Create the lease
            const leaseResult = await client.query(
                `
                INSERT INTO leases (
                    tenant_id,
                    unit_id,
                    start_date,
                    end_date,
                    monthly_rent,
                    deposit_amount,
                    status
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7)

                RETURNING
                    id,
                    tenant_id,
                    unit_id,
                    start_date,
                    end_date,
                    monthly_rent,
                    deposit_amount,
                    status,
                    created_at
                `,
                [
                    tenant_id,
                    unit_id,
                    start_date,
                    end_date || null,
                    monthly_rent,
                    deposit_amount,
                    leaseStatus,
                ]
            );

            // 9. Commit transaction
            await client.query("COMMIT");

            return res.status(201).json({
                message: "Lease created successfully.",
                lease: leaseResult.rows[0],
            });

        } catch (error) {

            if (client) {
                await client.query("ROLLBACK");
            }

            console.error(
                "Create lease error:",
                error.message
            );

            // PostgreSQL exclusion constraint violation
            if (error.code === "23P01") {
                return res.status(409).json({
                    message: "This unit already has an overlapping active or scheduled lease.",
                });
            }

            if (error.code === "23514") {
                return res.status(400).json({
                    message: "Lease information violates a database constraint.",
                });
            }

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

router.get(
    "/",
    requireAuth,
    requireRole("landlord", "property_manager", "tenant", "platform_admin"),
    async (req, res) => {
        const status = req.query.status || "all";

        const allowedStatuses = [
            "all",
            "scheduled",
            "active",
            "ended",
            "cancelled",
        ];

        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({
                message: "Invalid lease status filter.",
            });
        }

        try {
            const result = await pool.query(
                `SELECT
                    l.id AS lease_id,
                    l.tenant_id,
                    l.unit_id,
                    l.start_date,
                    l.end_date,
                    l.monthly_rent,
                    l.deposit_amount,
                    l.status,
                    l.created_at,
                    l.updated_at,

                    u.full_name AS tenant_name,
                    u.email AS tenant_email,

                    un.unit_number,

                    p.id AS property_id,
                    p.property_name

                FROM leases l

                JOIN tenant_profiles tp
                    ON tp.id = l.tenant_id

                JOIN users u
                    ON u.id = tp.user_id

                JOIN units un
                    ON un.id = l.unit_id

                JOIN properties p
                    ON p.id = un.property_id

                WHERE
                    (
                        $1 = 'platform_admin'

                        OR (
                            $1 = 'landlord'
                            AND EXISTS (
                                SELECT 1
                                FROM landlord_profiles lp
                                WHERE lp.user_id = $2
                                AND lp.id = p.landlord_id
                            )
                        )

                        OR (
                            $1 = 'property_manager'
                            AND EXISTS (
                                SELECT 1
                                FROM property_managers pm
                                WHERE pm.property_id = p.id
                                AND pm.manager_user_id = $2
                                AND pm.revoked_at IS NULL
                            )
                        )

                        OR (
                            $1 = 'tenant'
                            AND tp.user_id = $2
                        )
                    )

                    AND (
                        $3 = 'all'
                        OR l.status = $3
                    )

                ORDER BY l.start_date DESC, l.created_at DESC`,
                [
                    req.session.role,
                    req.session.userId,
                    status,
                ]
            );

            return res.status(200).json({
                count: result.rows.length,
                leases: result.rows,
            });

        } catch (error) {
            console.error("Get leases error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve leases.",
            });
        }
    }
);


module.exports = router;
