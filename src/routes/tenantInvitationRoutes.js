
const express = require("express");
const { z } = require("zod");
const crypto = require("crypto");
const bcrypt = require("bcrypt");

const pool = require("../config/db");

const requireAuth = require("../middleware/requireAuth");

const router = express.Router();

const acceptTenantInvitationSchema = z.object({
    token: z.string()
        .regex(/^[a-f0-9]{64}$/i, "Invalid invitation token"),

    // Required when creating a new tenant account
    full_name: z.string()
        .trim()
        .min(3)
        .max(100)
        .optional(),

    password: z.string()
        .min(8)
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Password must not exceed 72 bytes"
        )
        .optional(),

    phone: z.string()
        .trim()
        .max(20)
        .optional(),

    national_id: z.string()
        .trim()
        .max(30)
        .optional(),

    emergency_contact: z.string()
        .trim()
        .max(100)
        .optional(),

}).strict().refine(
    (data) =>
        Boolean(data.full_name) === Boolean(data.password),
    {
        message: "Full name and password must be provided together",
    }
);

router.post("/accept", async (req, res) => {
    // 1. Validate request data
    const validation = acceptTenantInvitationSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid invitation acceptance data",
            errors: validation.error.issues,
        });
    }

    const {
        token,
        full_name,
        password,
        phone,
        national_id,
        emergency_contact,
    } = validation.data;

    let client;
    let transactionOpen = false;

    try {
        client = await pool.connect();

        // 2. Start database transaction
        await client.query("BEGIN");
        transactionOpen = true;

        // Helper for safely returning an error after rollback
        const fail = async (status, message) => {
            await client.query("ROLLBACK");
            transactionOpen = false;

            return res.status(status).json({ message });
        };

        // 3. Hash the invitation token before searching
        const tokenHash = crypto
            .createHash("sha256")
            .update(token)
            .digest("hex");

        // 4. Find and lock the invitation
        const invitationResult = await client.query(
            `SELECT
                ti.id,
                ti.property_id,
                ti.invited_email,
                ti.invited_by,
                ti.status,
                ti.expires_at,
                p.is_active AS property_is_active
             FROM tenant_invitations ti
             JOIN properties p
                ON p.id = ti.property_id
             WHERE ti.token_hash = $1
             FOR UPDATE OF ti, p`,
            [tokenHash]
        );

        const invitation = invitationResult.rows[0];

        if (!invitation) {
            return await fail(404, "Invalid invitation.");
        }

        // 5. Check invitation status
        if (invitation.status !== "pending") {
            return await fail(
                409,
                "This invitation is no longer available."
            );
        }

        // 6. Check invitation expiry
        if (new Date(invitation.expires_at) <= new Date()) {
            await client.query(
                `UPDATE tenant_invitations
                 SET status = 'expired'
                 WHERE id = $1`,
                [invitation.id]
            );

            await client.query("COMMIT");
            transactionOpen = false;

            return res.status(410).json({
                message: "This invitation has expired. Request a new invitation.",
            });
        }

        // 7. Ensure the property is still active
        if (!invitation.property_is_active) {
            return await fail(
                409,
                "This property is no longer active."
            );
        }

        // 8. Find the account belonging to the invited email
        const userResult = await client.query(
            `SELECT id, email, role, is_active
             FROM users
             WHERE email = $1
             FOR UPDATE`,
            [invitation.invited_email]
        );

        let user = userResult.rows[0];
        let tenantProfile;

        // 9. Handle an existing account
        if (user) {

            // Never convert another role into a tenant
            if (user.role !== "tenant") {
                return await fail(
                    409,
                    "This email belongs to an account that cannot accept a tenant invitation."
                );
            }

            if (!user.is_active) {
                return await fail(
                    403,
                    "This account is inactive."
                );
            }

            // Existing tenants must already be authenticated
            if (!req.session || !req.session.userId) {
                return await fail(
                    401,
                    "Please log in using the invited tenant account before accepting this invitation."
                );
            }

            // Verify that the logged-in account is the invited account
            if (
                String(req.session.userId) !== String(user.id) ||
                req.session.role !== "tenant"
            ) {
                return await fail(
                    403,
                    "You are logged in with a different account. Log in using the invited email."
                );
            }

            // Find the tenant profile
            const profileResult = await client.query(
                `SELECT id, user_id, phone, national_id, emergency_contact
                 FROM tenant_profiles
                 WHERE user_id = $1
                 FOR UPDATE`,
                [user.id]
            );

            tenantProfile = profileResult.rows[0];

            // Create a profile if this tenant does not have one
            if (!tenantProfile) {
                const newProfileResult = await client.query(
                    `INSERT INTO tenant_profiles (
                        user_id,
                        phone,
                        national_id,
                        emergency_contact
                     )
                     VALUES ($1, $2, $3, $4)
                     RETURNING id, user_id, phone, national_id, emergency_contact`,
                    [
                        user.id,
                        phone || null,
                        national_id || null,
                        emergency_contact || null,
                    ]
                );

                tenantProfile = newProfileResult.rows[0];
            }

        } else {

            // 10. Handle a new tenant account
            // Do not create a new account inside someone else's session
            if (req.session && req.session.userId) {
                return await fail(
                    403,
                    "Please log out before creating a new tenant account."
                );
            }

            if (!full_name || !password) {
                return await fail(
                    400,
                    "Full name and password are required to create a tenant account."
                );
            }

            // Hash the password before saving it
            const passwordHash = await bcrypt.hash(password, 12);

            const newUserResult = await client.query(
                `INSERT INTO users (
                    full_name,
                    email,
                    password_hash,
                    role
                 )
                 VALUES ($1, $2, $3, 'tenant')
                 RETURNING id, full_name, email, role, is_active`,
                [
                    full_name,
                    invitation.invited_email,
                    passwordHash,
                ]
            );

            user = newUserResult.rows[0];

            // Create the tenant profile
            const newProfileResult = await client.query(
                `INSERT INTO tenant_profiles (
                    user_id,
                    phone,
                    national_id,
                    emergency_contact
                 )
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, user_id, phone, national_id, emergency_contact`,
                [
                    user.id,
                    phone || null,
                    national_id || null,
                    emergency_contact || null,
                ]
            );

            tenantProfile = newProfileResult.rows[0];
        }

        // 11. Check whether the tenant is already associated
        const associationResult = await client.query(
            `SELECT id, status
             FROM property_tenants
             WHERE property_id = $1
             AND tenant_id = $2
             FOR UPDATE`,
            [
                invitation.property_id,
                tenantProfile.id,
            ]
        );

        const existingAssociation = associationResult.rows[0];

        if (existingAssociation?.status === "active") {
            return await fail(
                409,
                "This tenant is already associated with this property."
            );
        }

        let association;

        if (existingAssociation) {

            // Reactivate an existing inactive or pending association
            const updateAssociationResult = await client.query(
                `UPDATE property_tenants
                 SET status = 'active'
                 WHERE id = $1
                 RETURNING id, property_id, tenant_id, status, created_at`,
                [existingAssociation.id]
            );

            association = updateAssociationResult.rows[0];

        } else {

            // Create a new property-tenant association
            const newAssociationResult = await client.query(
                `INSERT INTO property_tenants (
                    property_id,
                    tenant_id,
                    added_by,
                    status
                 )
                 VALUES ($1, $2, $3, 'active')
                 RETURNING id, property_id, tenant_id, status, created_at`,
                [
                    invitation.property_id,
                    tenantProfile.id,
                    invitation.invited_by,
                ]
            );

            association = newAssociationResult.rows[0];
        }

        // 12. Mark the invitation as accepted
        await client.query(
            `UPDATE tenant_invitations
             SET status = 'accepted',
                 accepted_at = NOW()
             WHERE id = $1`,
            [invitation.id]
        );

        // 13. Commit all changes
        await client.query("COMMIT");
        transactionOpen = false;

        // 14. Return successful response
        return res.status(201).json({
            message: "Tenant invitation accepted successfully.",
            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                role: user.role,
            },
            tenant_profile: tenantProfile,
            association,
        });

    } catch (error) {
        if (client && transactionOpen) {
            await client.query("ROLLBACK");
            transactionOpen = false;
        }

        console.error("Tenant invitation acceptance error:", error.message);

        if (error.code === "23505") {
            return res.status(409).json({
                message: "A record with this information already exists.",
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
});



module.exports = router;
