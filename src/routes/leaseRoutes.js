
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
        let transactionStarted = false;

        try {
            client = await pool.connect();

            // 2. Start transaction
            await client.query("BEGIN");
            transactionStarted = true;

            // 3. Find and lock the property and unit.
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
                transactionStarted = false;

                return res.status(404).json({
                    message: "Unit not found or you do not have access to its property.",
                });
            }

            // 4. Check property status
            if (!property.property_active) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "Cannot create a lease for an archived property.",
                });
            }

            // 5. Check unit status
            if (property.unit_status !== "active") {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "Cannot create a lease for an inactive, archived or maintenance unit.",
                });
            }

            // 6. Lock and verify tenant account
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
                transactionStarted = false;

                return res.status(404).json({
                    message: "Tenant not found.",
                });
            }

            if (tenant.role !== "tenant" || !tenant.is_active) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "This tenant account is inactive or invalid.",
                });
            }

            // 7. Lock and verify tenant's property association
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
                transactionStarted = false;

                return res.status(409).json({
                    message: "The tenant must have an active association with this property before a lease can be created.",
                });
            }

            // 8. Determine lease status on the server
            const dateResult = await client.query(
                `SELECT $1::date > CURRENT_DATE AS is_future`,
                [start_date]
            );

            const leaseStatus = dateResult.rows[0].is_future
                ? "scheduled"
                : "active";

            // 9. Create the lease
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
                    start_date::text AS start_date,
                    end_date::text AS end_date,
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

            // 10. Commit transaction
            await client.query("COMMIT");
            transactionStarted = false;

            return res.status(201).json({
                message: "Lease created successfully.",
                lease: leaseResult.rows[0],
            });

        } catch (error) {

            // 11. Safely rollback only if transaction started
            if (client && transactionStarted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Create lease rollback error:",
                        rollbackError.message
                    );
                }

                transactionStarted = false;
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

            // Database check constraint violation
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
                    l.start_date::text AS start_date,
                    l.end_date::text AS end_date,
                    l.monthly_rent,
                    l.deposit_amount,
                    l.status,
                    l.created_at,
                    l.updated_at,
                    l.cancelled_at,
                    l.cancelled_by,
                    l.cancellation_reason,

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

            // Format timestamps for display in Kenya time (EAT)
            const formattedLeases = result.rows.map((lease) => {
                const formatTimestamp = (timestamp) => {
                    if (!timestamp) {
                        return null;
                    }

                    return new Intl.DateTimeFormat("en-GB", {
                        timeZone: "Africa/Nairobi",
                        day: "2-digit",
                        month: "2-digit",
                        year: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: true,
                    }).format(new Date(timestamp));
                };

                return {
                    ...lease,
                    created_at: formatTimestamp(lease.created_at),
                    updated_at: formatTimestamp(lease.updated_at),
                    cancelled_at: formatTimestamp(lease.cancelled_at),
                };
            });

            return res.status(200).json({
                count: formattedLeases.length,
                leases: formattedLeases,
            });

        } catch (error) {
            console.error("Get leases error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve leases.",
            });
        }
    }
);


router.get(
    "/:id/history",
    requireAuth,
    requireRole("landlord", "property_manager", "tenant", "platform_admin"),
    async (req, res) => {
        const leaseId = req.params.id;

        // 1. Validate lease ID
        if (!z.uuid().safeParse(leaseId).success) {
            return res.status(400).json({
                message: "Invalid lease ID.",
            });
        }

        try {
            // 2. Check authorization BEFORE retrieving lease history
            const accessResult = await pool.query(
                `SELECT 1
                 FROM leases l

                 JOIN units un
                    ON un.id = l.unit_id

                 JOIN properties p
                    ON p.id = un.property_id

                 JOIN tenant_profiles tp
                    ON tp.id = l.tenant_id

                 WHERE l.id = (
                    WITH RECURSIVE ancestors AS (
                        SELECT id, renewal_of_lease_id
                        FROM leases
                        WHERE id = $1

                        UNION ALL

                        SELECT previous.id, previous.renewal_of_lease_id
                        FROM leases previous
                        JOIN ancestors child
                            ON child.renewal_of_lease_id = previous.id
                    )
                    SELECT id
                    FROM ancestors
                    WHERE renewal_of_lease_id IS NULL
                    LIMIT 1
                 )

                 AND (
                    $2 = 'platform_admin'

                    OR (
                        $2 = 'landlord'
                        AND EXISTS (
                            SELECT 1
                            FROM landlord_profiles lp
                            WHERE lp.user_id = $3
                            AND lp.id = p.landlord_id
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

                    OR (
                        $2 = 'tenant'
                        AND tp.user_id = $3
                    )
                 )`,
                [
                    leaseId,
                    req.session.role,
                    req.session.userId,
                ]
            );

            // 3. Stop if the user is not authorized
            if (accessResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Lease history not found.",
                });
            }

            // 4. Retrieve lease history only after authorization succeeds
            const result = await pool.query(
                `WITH RECURSIVE ancestors AS (

                    -- Start with the requested lease
                    SELECT
                        id,
                        renewal_of_lease_id,
                        0 AS depth
                    FROM leases
                    WHERE id = $1

                    UNION ALL

                    -- Walk backwards to find previous leases
                    SELECT
                        previous.id,
                        previous.renewal_of_lease_id,
                        child.depth + 1
                    FROM leases previous
                    JOIN ancestors child
                        ON child.renewal_of_lease_id = previous.id
                ),

                root_lease AS (

                    -- Find the original lease
                    SELECT id
                    FROM ancestors
                    ORDER BY depth DESC
                    LIMIT 1
                ),

                lease_history AS (

                    -- Start with the original lease
                    SELECT
                        l.*,
                        0 AS renewal_level
                    FROM leases l
                    JOIN root_lease r
                        ON r.id = l.id

                    UNION ALL

                    -- Follow all renewals forward
                    SELECT
                        next_lease.*,
                        previous_lease.renewal_level + 1
                    FROM leases next_lease
                    JOIN lease_history previous_lease
                        ON next_lease.renewal_of_lease_id = previous_lease.id
                )

                -- Return lease history with related information
                SELECT
                    lh.id AS lease_id,
                    lh.renewal_of_lease_id,
                    lh.renewal_level,
                    lh.start_date::text AS start_date,
                    lh.end_date::text AS end_date,
                    lh.monthly_rent,
                    lh.deposit_amount,
                    lh.status,
                    lh.created_at,
                    lh.updated_at,

                    u.full_name AS tenant_name,
                    u.email AS tenant_email,

                    un.unit_number,

                    p.id AS property_id,
                    p.property_name,
                    p.address AS property_address

                FROM lease_history lh

                JOIN tenant_profiles tp
                    ON tp.id = lh.tenant_id

                JOIN users u
                    ON u.id = tp.user_id

                JOIN units un
                    ON un.id = lh.unit_id

                JOIN properties p
                    ON p.id = un.property_id

                ORDER BY lh.renewal_level ASC`,
                [leaseId]
            );

            // 5. Return the complete history
            return res.status(200).json({
                message: "Lease history retrieved successfully.",
                requested_lease_id: leaseId,
                total_leases: result.rows.length,
                history: result.rows,
            });

        } catch (error) {
            console.error("Get lease history error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve lease history.",
            });
        }
    }
);


router.get(
    "/:id",
    requireAuth,
    requireRole("landlord", "property_manager", "tenant", "platform_admin"),
    async (req, res) => {
        const leaseId = req.params.id;

        // 1. Validate lease ID
        if (!z.uuid().safeParse(leaseId).success) {
            return res.status(400).json({
                message: "Invalid lease ID.",
            });
        }

        try {
            // 2. Retrieve lease with authorization checks
            const result = await pool.query(
                `SELECT
                    l.id AS lease_id,
                    l.tenant_id,
                    l.unit_id,
                    l.start_date::text AS start_date,
                    l.end_date::text AS end_date,
                    l.monthly_rent,
                    l.deposit_amount,
                    l.status,
                    l.created_at,
                    l.updated_at,
                    l.cancelled_at,
                    l.cancelled_by,
                    l.cancellation_reason,

                    u.full_name AS tenant_name,
                    u.email AS tenant_email,

                    un.unit_number,

                    p.id AS property_id,
                    p.property_name,
                    p.address AS property_address

                FROM leases l

                JOIN tenant_profiles tp
                    ON tp.id = l.tenant_id

                JOIN users u
                    ON u.id = tp.user_id

                JOIN units un
                    ON un.id = l.unit_id

                JOIN properties p
                    ON p.id = un.property_id

                WHERE l.id = $1

                AND (
                    $2 = 'platform_admin'

                    OR (
                        $2 = 'landlord'
                        AND EXISTS (
                            SELECT 1
                            FROM landlord_profiles lp
                            WHERE lp.user_id = $3
                            AND lp.id = p.landlord_id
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

                    OR (
                        $2 = 'tenant'
                        AND tp.user_id = $3
                    )
                )`,
                [
                    leaseId,
                    req.session.role,
                    req.session.userId,
                ]
            );

            // 3. Check whether the lease exists and is accessible
            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Lease not found.",
                });
            }

            // 4. Return lease
            return res.status(200).json({
                lease: result.rows[0],
            });

        } catch (error) {
            console.error("Get single lease error:", error.message);

            return res.status(500).json({
                message: "Failed to retrieve lease.",
            });
        }
    }
);


const updateLeaseSchema = z.object({
    start_date: z.iso.date().optional(),

    end_date: z.iso.date().nullable().optional(),

    monthly_rent: z.number().positive().finite().optional(),

    deposit_amount: z.number().nonnegative().finite().optional(),

}).strict().refine(
    (data) => Object.keys(data).length > 0,
    {
        message: "At least one field must be provided.",
    }
);

router.patch(
    "/:id",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const leaseId = req.params.id;

        // 1. Validate lease ID
        if (!z.uuid().safeParse(leaseId).success) {
            return res.status(400).json({
                message: "Invalid lease ID.",
            });
        }

        // 2. Validate request body
        const validation = updateLeaseSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Validation failed.",
                errors: validation.error.issues,
            });
        }

        const updates = validation.data;

        const client = await pool.connect();
        let transactionStarted = false;

        try {
            // 3. Start transaction
            await client.query("BEGIN");
            transactionStarted = true;

            // 4. Lock the lease and its related property
            const leaseResult = await client.query(
                `SELECT
                    l.*,
                    l.start_date::text AS start_date_text,
                    l.end_date::text AS end_date_text,
                    p.id AS property_id,
                    p.landlord_id,
                    p.is_active AS property_active
                 FROM leases l
                 JOIN units un
                    ON un.id = l.unit_id
                 JOIN properties p
                    ON p.id = un.property_id
                 WHERE l.id = $1
                 FOR UPDATE OF l, p`,
                [leaseId]
            );

            if (leaseResult.rows.length === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Lease not found.",
                });
            }

            const lease = leaseResult.rows[0];

            // 5. Verify landlord ownership
            if (req.session.role === "landlord") {
                const ownership = await client.query(
                    `SELECT 1
                     FROM landlord_profiles
                     WHERE user_id = $1
                     AND id = $2`,
                    [req.session.userId, lease.landlord_id]
                );

                if (ownership.rows.length === 0) {
                    await client.query("ROLLBACK");
                    transactionStarted = false;

                    return res.status(404).json({
                        message: "Lease not found.",
                    });
                }
            }

            // 6. Only scheduled leases can be edited
            if (lease.status !== "scheduled") {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "Only scheduled leases can be updated.",
                });
            }

            // 7. Calculate the new values.
            // Dates are consistently handled as YYYY-MM-DD strings.
            const startDate = updates.start_date ?? lease.start_date_text;

            const endDate = updates.end_date !== undefined
                ? updates.end_date
                : lease.end_date_text;

            const monthlyRent = updates.monthly_rent ?? lease.monthly_rent;

            const depositAmount = updates.deposit_amount
                ?? lease.deposit_amount;

            // 8. Validate date relationship
            if (endDate !== null && endDate <= startDate) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(400).json({
                    message: "End date must be later than start date.",
                });
            }

            // 9. A scheduled lease cannot start in the past
            const dateCheck = await client.query(
                `SELECT $1::date >= CURRENT_DATE AS valid_start_date`,
                [startDate]
            );

            if (!dateCheck.rows[0].valid_start_date) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(400).json({
                    message: "A scheduled lease cannot start in the past.",
                });
            }

            // 10. Update the lease
            const result = await client.query(
                `UPDATE leases
                 SET
                    start_date = $1,
                    end_date = $2,
                    monthly_rent = $3,
                    deposit_amount = $4,
                    updated_at = NOW()
                 WHERE id = $5
                 RETURNING
                    id,
                    tenant_id,
                    unit_id,
                    start_date::text AS start_date,
                    end_date::text AS end_date,
                    monthly_rent,
                    deposit_amount,
                    status,
                    renewal_of_lease_id,
                    created_at,
                    updated_at`,
                [
                    startDate,
                    endDate,
                    monthlyRent,
                    depositAmount,
                    leaseId,
                ]
            );

            // 11. Commit transaction
            await client.query("COMMIT");
            transactionStarted = false;

            return res.status(200).json({
                message: "Lease updated successfully.",
                lease: result.rows[0],
            });

        } catch (error) {
            if (transactionStarted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Update lease rollback error:",
                        rollbackError.message
                    );
                }

                transactionStarted = false;
            }

            // Prevent overlapping leases
            if (error.code === "23P01") {
                return res.status(409).json({
                    message: "This update creates an overlapping lease.",
                });
            }

            // Invalid lease dates or other check constraint violation
            if (error.code === "23514") {
                return res.status(400).json({
                    message: "Invalid lease dates or information.",
                });
            }

            console.error("Update lease error:", error.message);

            return res.status(500).json({
                message: "Failed to update lease.",
            });

        } finally {
            client.release();
        }
    }
);

const renewLeaseSchema = z.object({
    end_date: z.iso.date(),

    monthly_rent: z.number()
        .positive()
        .finite(),

    deposit_amount: z.number()
        .nonnegative()
        .finite()
        .default(0),

}).strict();

router.post(
    "/:id/renew",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const previousLeaseId = req.params.id;

        // 1. Validate lease ID
        if (!z.uuid().safeParse(previousLeaseId).success) {
            return res.status(400).json({
                message: "Invalid lease ID.",
            });
        }

        // 2. Validate request body
        const validation = renewLeaseSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid renewal information.",
                errors: validation.error.issues,
            });
        }

        const { end_date, monthly_rent, deposit_amount } = validation.data;

        const client = await pool.connect();
        let transactionStarted = false;

        try {
            // 3. Start transaction
            await client.query("BEGIN");
            transactionStarted = true;

            // 4. Find and lock the previous lease
            const leaseResult = await client.query(
                `SELECT
                    l.*,
                    l.end_date::text AS end_date_text,
                    p.landlord_id
                 FROM leases l
                 JOIN units un
                    ON un.id = l.unit_id
                 JOIN properties p
                    ON p.id = un.property_id
                 WHERE l.id = $1
                 FOR UPDATE OF l, p`,
                [previousLeaseId]
            );

            if (leaseResult.rows.length === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Previous lease not found.",
                });
            }

            const previousLease = leaseResult.rows[0];

            // 5. Verify landlord ownership
            if (req.session.role === "landlord") {
                const ownership = await client.query(
                    `SELECT 1
                     FROM landlord_profiles
                     WHERE user_id = $1
                     AND id = $2`,
                    [
                        req.session.userId,
                        previousLease.landlord_id,
                    ]
                );

                if (ownership.rows.length === 0) {
                    await client.query("ROLLBACK");
                    transactionStarted = false;

                    return res.status(404).json({
                        message: "Previous lease not found.",
                    });
                }
            }

            // 6. Only active leases can be renewed
            if (previousLease.status !== "active") {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "Only active leases can be renewed.",
                });
            }

            // 7. Previous lease must have a future end date
            const startDate = previousLease.end_date_text;

            if (startDate === null) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "The previous lease must have a future end date.",
                });
            }

            const dateCheck = await client.query(
                `SELECT
                    $1::date > CURRENT_DATE AS has_future_end_date`,
                [startDate]
            );

            if (!dateCheck.rows[0].has_future_end_date) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "The previous lease must have a future end date.",
                });
            }

            // 8. Validate new lease end date
            // Both values are YYYY-MM-DD strings.
            if (end_date <= startDate) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(400).json({
                    message: "The new lease end date must be later than its start date.",
                });
            }

            // 9. Create the renewed lease
            const renewalResult = await client.query(
                `INSERT INTO leases (
                    tenant_id,
                    unit_id,
                    start_date,
                    end_date,
                    monthly_rent,
                    deposit_amount,
                    status,
                    renewal_of_lease_id
                )
                VALUES (
                    $1, $2, $3, $4, $5, $6, 'scheduled', $7
                )
                RETURNING
                    id,
                    tenant_id,
                    unit_id,
                    start_date::text AS start_date,
                    end_date::text AS end_date,
                    monthly_rent,
                    deposit_amount,
                    status,
                    renewal_of_lease_id,
                    created_at,
                    updated_at`,
                [
                    previousLease.tenant_id,
                    previousLease.unit_id,
                    startDate,
                    end_date,
                    monthly_rent,
                    deposit_amount,
                    previousLease.id,
                ]
            );

            // 10. Commit transaction
            await client.query("COMMIT");
            transactionStarted = false;

            return res.status(201).json({
                message: "Lease renewed successfully.",
                previous_lease_id: previousLease.id,
                renewed_lease: renewalResult.rows[0],
            });

        } catch (error) {
            if (transactionStarted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error("Renew lease rollback error:", rollbackError.message);
                }

                transactionStarted = false;
            }

            // Duplicate renewal
            if (
                error.code === "23505" &&
                error.constraint === "leases_renewal_of_lease_id_key"
            ) {
                return res.status(409).json({
                    message: "This lease has already been renewed.",
                });
            }

            // Overlapping lease
            if (error.code === "23P01") {
                return res.status(409).json({
                    message: "The renewed lease overlaps another active or scheduled lease.",
                });
            }

            // Invalid lease dates or check constraint violation
            if (error.code === "23514") {
                return res.status(400).json({
                    message: "Invalid lease dates or renewal information.",
                });
            }

            console.error("Renew lease error:", error.message);

            return res.status(500).json({
                message: "Failed to renew lease.",
            });

        } finally {
            client.release();
        }
    }
);


router.patch(
    "/:id/cancel",
    requireAuth,
    requireRole("landlord", "platform_admin"),
    async (req, res) => {
        const leaseId = req.params.id;

        const cancellationSchema = z.object({
            reason: z.string().trim().min(5).max(500),
        }).strict();

        // 1. Validate lease ID
        if (!z.uuid().safeParse(leaseId).success) {
            return res.status(400).json({
                message: "Invalid lease ID.",
            });
        }

        // 2. Validate cancellation reason
        const validation = cancellationSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "A cancellation reason of 5 to 500 characters is required.",
                errors: validation.error.issues,
            });
        }

        let client;
        let transactionStarted = false;

        try {
            client = await pool.connect();

            // 3. Start transaction
            await client.query("BEGIN");
            transactionStarted = true;

            // 4. Lock lease and property
            const leaseResult = await client.query(
                `SELECT
                    l.*,
                    p.landlord_id
                 FROM leases l
                 JOIN units un
                    ON un.id = l.unit_id
                 JOIN properties p
                    ON p.id = un.property_id
                 WHERE l.id = $1
                 FOR UPDATE OF l, p`,
                [leaseId]
            );

            if (leaseResult.rows.length === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Lease not found.",
                });
            }

            const lease = leaseResult.rows[0];

            // 5. Verify landlord ownership
            if (req.session.role === "landlord") {
                const ownership = await client.query(
                    `SELECT 1
                     FROM landlord_profiles
                     WHERE user_id = $1
                     AND id = $2`,
                    [req.session.userId, lease.landlord_id]
                );

                if (ownership.rows.length === 0) {
                    await client.query("ROLLBACK");
                    transactionStarted = false;

                    return res.status(404).json({
                        message: "Lease not found.",
                    });
                }
            }

            // 6. Only scheduled leases can be cancelled
            if (lease.status !== "scheduled") {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "Only scheduled leases can be cancelled.",
                });
            }

            // 7. Cancel lease without deleting its history
            const result = await client.query(
                `UPDATE leases
                 SET
                    status = 'cancelled',
                    cancelled_at = NOW(),
                    cancelled_by = $1,
                    cancellation_reason = $2,
                    updated_at = NOW()
                 WHERE id = $3
                 RETURNING
                    id,
                    tenant_id,
                    unit_id,
                    start_date::text AS start_date,
                    end_date::text AS end_date,
                    monthly_rent,
                    deposit_amount,
                    status,
                    renewal_of_lease_id,
                    cancelled_at,
                    cancelled_by,
                    cancellation_reason,
                    created_at,
                    updated_at`,
                [
                    req.session.userId,
                    validation.data.reason,
                    leaseId,
                ]
            );

            // 8. Commit transaction
            await client.query("COMMIT");
            transactionStarted = false;

            return res.status(200).json({
                message: "Lease cancelled successfully.",
                lease: result.rows[0],
            });

        } catch (error) {
            if (client && transactionStarted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Cancellation rollback error:",
                        rollbackError.message
                    );
                }

                transactionStarted = false;
            }

            console.error(
                "Cancel lease error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to cancel lease.",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

module.exports = router;
