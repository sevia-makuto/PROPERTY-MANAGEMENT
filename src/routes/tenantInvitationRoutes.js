
const express = require("express");
const { z } = require("zod");
const crypto = require("crypto");
const bcrypt = require("bcrypt");

const pool = require("../config/db");

const router = express.Router();


// ==========================================
// ACCEPT TENANT INVITATION VALIDATION
// ==========================================

const acceptTenantInvitationSchema = z.object({

    token: z.string()
        .regex(
            /^[a-f0-9]{64}$/,
            "Invalid invitation token"
        ),

    // Required when creating a new tenant account
    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name cannot exceed 100 characters")
        .optional(),

    password: z.string()
        .min(8, "Password must have at least 8 characters")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Password must not exceed 72 bytes"
        )
        .optional(),

    phone: z.string()
        .trim()
        .max(20, "Phone number cannot exceed 20 characters")
        .optional(),

    national_id: z.string()
        .trim()
        .max(30, "National ID cannot exceed 30 characters")
        .optional(),

    emergency_contact: z.string()
        .trim()
        .max(100, "Emergency contact cannot exceed 100 characters")
        .optional(),

}).strict().refine(
    (data) =>
        Boolean(data.full_name) === Boolean(data.password),
    {
        message: "Full name and password must be provided together",
    }
);


// ==========================================
// ACCEPT TENANT INVITATION
// ==========================================

router.post("/accept", async (req, res) => {

    // --------------------------------------
    // 1. Validate request data
    // --------------------------------------

    const validation = acceptTenantInvitationSchema.safeParse(
        req.body
    );

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid invitation acceptance data",
            errors: validation.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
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

        // ----------------------------------
        // 2. Connect to database
        // ----------------------------------

        client = await pool.connect();


        // ----------------------------------
        // 3. Start transaction
        // ----------------------------------

        await client.query("BEGIN");
        transactionOpen = true;


        // ----------------------------------
        // 4. Transaction rollback helper
        // ----------------------------------

        const rollback = async () => {

            if (client && transactionOpen) {

                try {
                    await client.query("ROLLBACK");

                } catch (rollbackError) {

                    console.error(
                        "Tenant invitation rollback failed:",
                        rollbackError.message
                    );

                } finally {
                    transactionOpen = false;
                }
            }
        };


        // Helper for returning errors safely
        const fail = async (status, message) => {

            await rollback();

            return res.status(status).json({
                message,
            });
        };


        // ----------------------------------
        // 5. Hash invitation token
        // ----------------------------------

        const tokenHash = crypto
            .createHash("sha256")
            .update(token)
            .digest("hex");


        // ----------------------------------
        // 6. Find and lock invitation
        // ----------------------------------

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
            return await fail(
                404,
                "Invalid invitation."
            );
        }


        // ----------------------------------
        // 7. Check invitation status
        // ----------------------------------

        if (invitation.status !== "pending") {

            return await fail(
                409,
                "This invitation is no longer available."
            );
        }


        // ----------------------------------
        // 8. Check invitation expiry
        // ----------------------------------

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
                message:
                    "This invitation has expired. Request a new invitation.",
            });
        }


        // ----------------------------------
        // 9. Check property status
        // ----------------------------------

        if (!invitation.property_is_active) {

            return await fail(
                409,
                "This property is no longer active."
            );
        }


        // ----------------------------------
        // 10. Find existing user account
        // ----------------------------------

        const userResult = await client.query(
            `SELECT
                id,
                full_name,
                email,
                role,
                is_active

             FROM users

             WHERE email = $1

             FOR UPDATE`,
            [invitation.invited_email]
        );


        let user = userResult.rows[0];
        let tenantProfile;

        let isNewTenant = false;


        // ==================================
        // EXISTING TENANT ACCOUNT
        // ==================================

        if (user) {

            // ----------------------------------
            // 11. Verify account role
            // ----------------------------------

            if (user.role !== "tenant") {

                return await fail(
                    409,
                    "This email belongs to an account that cannot accept a tenant invitation."
                );
            }


            // ----------------------------------
            // 12. Verify account status
            // ----------------------------------

            if (!user.is_active) {

                return await fail(
                    403,
                    "This account is inactive."
                );
            }


            // ----------------------------------
            // 13. Prevent new-account registration
            //     for an existing account
            // ----------------------------------

            if (full_name || password) {

                return await fail(
                    409,
                    "An account already exists with this email. Please log in instead."
                );
            }


            // ----------------------------------
            // 14. Require authentication
            // ----------------------------------

            if (!req.session || !req.session.userId) {

                return await fail(
                    401,
                    "Please log in using the invited tenant account before accepting this invitation."
                );
            }


            // ----------------------------------
            // 15. Verify authenticated user
            // ----------------------------------

            if (
                String(req.session.userId) !== String(user.id) ||
                req.session.role !== "tenant"
            ) {

                return await fail(
                    403,
                    "You are logged in with a different account. Log in using the invited email."
                );
            }


            // ----------------------------------
            // 16. Find tenant profile
            // ----------------------------------

            const profileResult = await client.query(
                `SELECT
                    id,
                    user_id,
                    phone,
                    national_id,
                    emergency_contact

                 FROM tenant_profiles

                 WHERE user_id = $1

                 FOR UPDATE`,
                [user.id]
            );


            tenantProfile = profileResult.rows[0];


            // ----------------------------------
            // 17. Create missing tenant profile
            // ----------------------------------

            if (!tenantProfile) {

                const newProfileResult = await client.query(
                    `INSERT INTO tenant_profiles (
                        user_id,
                        phone,
                        national_id,
                        emergency_contact
                     )

                     VALUES ($1, $2, $3, $4)

                     RETURNING
                        id,
                        user_id,
                        phone,
                        national_id,
                        emergency_contact`,
                    [
                        user.id,
                        phone || null,
                        national_id || null,
                        emergency_contact || null,
                    ]
                );

                tenantProfile = newProfileResult.rows[0];
            }

        }


        // ==================================
        // NEW TENANT ACCOUNT
        // ==================================

        else {

            // ----------------------------------
            // 18. Prevent account creation
            //     inside another user's session
            // ----------------------------------

            if (req.session && req.session.userId) {

                return await fail(
                    403,
                    "Please log out before creating a new tenant account."
                );
            }


            // ----------------------------------
            // 19. Validate required information
            // ----------------------------------

            if (!full_name || !password) {

                return await fail(
                    400,
                    "Full name and password are required to create a tenant account."
                );
            }


            // ----------------------------------
            // 20. Hash password
            // ----------------------------------

            const passwordHash = await bcrypt.hash(
                password,
                12
            );


            // ----------------------------------
            // 21. Create tenant user account
            // ----------------------------------

            const newUserResult = await client.query(
                `INSERT INTO users (
                    full_name,
                    email,
                    password_hash,
                    role
                 )

                 VALUES ($1, $2, $3, 'tenant')

                 RETURNING
                    id,
                    full_name,
                    email,
                    role,
                    is_active`,
                [
                    full_name,
                    invitation.invited_email,
                    passwordHash,
                ]
            );


            user = newUserResult.rows[0];

            isNewTenant = true;


            // ----------------------------------
            // 22. Create tenant profile
            // ----------------------------------

            const newProfileResult = await client.query(
                `INSERT INTO tenant_profiles (
                    user_id,
                    phone,
                    national_id,
                    emergency_contact
                 )

                 VALUES ($1, $2, $3, $4)

                 RETURNING
                    id,
                    user_id,
                    phone,
                    national_id,
                    emergency_contact`,
                [
                    user.id,
                    phone || null,
                    national_id || null,
                    emergency_contact || null,
                ]
            );


            tenantProfile = newProfileResult.rows[0];

        }


        // ==================================
        // PROPERTY-TENANT ASSOCIATION
        // ==================================


        // ----------------------------------
        // 23. Find existing association
        // ----------------------------------

        const associationResult = await client.query(
            `SELECT
                id,
                status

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


        // ----------------------------------
        // 24. Reject already active association
        // ----------------------------------

        if (existingAssociation?.status === "active") {

            return await fail(
                409,
                "This tenant is already associated with this property."
            );
        }


        let association;
        let associationWasCreated = false;


        // ----------------------------------
        // 25. Reactivate existing association
        // ----------------------------------

        if (existingAssociation) {

            const updateAssociationResult = await client.query(
                `UPDATE property_tenants

                 SET status = 'active'

                 WHERE id = $1

                 RETURNING
                    id,
                    property_id,
                    tenant_id,
                    added_by,
                    status,
                    created_at`,
                [existingAssociation.id]
            );


            association = updateAssociationResult.rows[0];

        }


        // ----------------------------------
        // 26. Create new association
        // ----------------------------------

        else {

            const newAssociationResult = await client.query(
                `INSERT INTO property_tenants (
                    property_id,
                    tenant_id,
                    added_by,
                    status
                 )

                 VALUES ($1, $2, $3, 'active')

                 RETURNING
                    id,
                    property_id,
                    tenant_id,
                    added_by,
                    status,
                    created_at`,
                [
                    invitation.property_id,
                    tenantProfile.id,
                    invitation.invited_by,
                ]
            );


            association = newAssociationResult.rows[0];

            associationWasCreated = true;

        }


        // ----------------------------------
        // 27. Mark invitation as accepted
        // ----------------------------------

        await client.query(
            `UPDATE tenant_invitations

             SET status = 'accepted',
                 accepted_at = NOW()

             WHERE id = $1`,
            [invitation.id]
        );


        // ----------------------------------
        // 28. Commit transaction
        // ----------------------------------

        await client.query("COMMIT");
        transactionOpen = false;


        // ----------------------------------
        // 29. Return successful response
        // ----------------------------------

        return res.status(
            associationWasCreated ? 201 : 200
        ).json({

            message: "Tenant invitation accepted successfully.",

            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                role: user.role,
            },

            tenant_profile: tenantProfile,

            association,

            is_new_tenant: isNewTenant,

        });


    } catch (error) {

        // ----------------------------------
        // 30. Rollback failed transaction
        // ----------------------------------

        if (client && transactionOpen) {

            try {
                await client.query("ROLLBACK");

            } catch (rollbackError) {

                console.error(
                    "Tenant invitation rollback failed:",
                    rollbackError.message
                );

            } finally {
                transactionOpen = false;
            }
        }


        console.error(
            "Tenant invitation acceptance error:",
            error.message
        );


        // ----------------------------------
        // 31. Handle database conflicts
        // ----------------------------------

        if (error.code === "23505") {

            return res.status(409).json({
                message:
                    "A record with this information already exists.",
            });
        }


        // ----------------------------------
        // 32. General server error
        // ----------------------------------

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
