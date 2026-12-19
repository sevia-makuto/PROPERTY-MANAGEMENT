
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const { z } = require("zod");

const pool = require("../config/db");

const router = express.Router();

// 1. Validate invitation acceptance data
const acceptInvitationSchema = z.object({
    token: z.string().min(1, "Invitation token is required"),

    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name must not exceed 100 characters")
        .optional(),

    password: z.string()
        .min(8, "Password must have at least 8 characters")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Password must not exceed 72 bytes"
        )
        .optional(),
}).strict();

// 2. Accept manager invitation
router.post("/accept", async (req, res) => {

    const validation = acceptInvitationSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Validation failed",
            errors: validation.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
        });
    }

    const { token, full_name, password } = validation.data;

    // Hash the invitation token
    const tokenHash = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

    let client;

    try {
        client = await pool.connect();

        await client.query("BEGIN");

        // 3. Find and lock the invitation
        const invitationResult = await client.query(
            `SELECT
                id,
                property_id,
                invited_email,
                invited_by,
                status,
                expires_at,
                otp_verified_at
             FROM manager_invitations
             WHERE token_hash = $1
             FOR UPDATE`,
            [tokenHash]
        );

        if (invitationResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "Invalid invitation token"
            });
        }

        const invitation = invitationResult.rows[0];

        // 4. Check invitation status
        if (invitation.status !== "pending") {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "This invitation has already been used or is no longer valid"
            });
        }

        // 5. Check invitation expiry
        if (new Date(invitation.expires_at) <= new Date()) {
            await client.query(
                `UPDATE manager_invitations
                 SET status = 'expired'
                 WHERE id = $1`,
                [invitation.id]
            );

            await client.query("COMMIT");

            return res.status(410).json({
                message: "This invitation has expired. Ask the landlord to send a new invitation."
            });
        }

        // 6. Require successful invitation OTP verification
        if (!invitation.otp_verified_at) {
            await client.query("ROLLBACK");

            return res.status(403).json({
                message: "Please verify your invitation OTP before accepting this invitation."
            });
        }

        // 7. Check that the property is still active
        const propertyResult = await client.query(
            `SELECT id, is_active
             FROM properties
             WHERE id = $1
             FOR UPDATE`,
            [invitation.property_id]
        );

        if (
            propertyResult.rows.length === 0 ||
            !propertyResult.rows[0].is_active
        ) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "This property is no longer active"
            });
        }

        // 8. Find an existing account using the invited email
        const userResult = await client.query(
            `SELECT id, full_name, email, role, is_active
             FROM users
             WHERE email = $1`,
            [invitation.invited_email]
        );

        const existingUser = userResult.rows[0];

        // 9. Reject accounts with a different role
        if (existingUser && existingUser.role !== "property_manager") {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "This email belongs to an account with a different role. Contact the platform administrator."
            });
        }

        // 10. Reject inactive manager accounts
        if (existingUser && !existingUser.is_active) {
            await client.query("ROLLBACK");

            return res.status(403).json({
                message: "This manager account is inactive. Contact the platform administrator."
            });
        }

        // 11. Require authentication for existing manager accounts
        if (existingUser) {
            if (!req.session || !req.session.userId) {
                await client.query("ROLLBACK");

                return res.status(401).json({
                    message: "Please log in to your existing manager account before accepting this invitation."
                });
            }

            if (
                req.session.userId !== existingUser.id ||
                req.session.role !== "property_manager"
            ) {
                await client.query("ROLLBACK");

                return res.status(403).json({
                    message: "You must be logged in to the manager account associated with this invitation."
                });
            }
        }

        // 12. Require account details for new managers
        if (!existingUser && (!full_name || !password)) {
            await client.query("ROLLBACK");

            return res.status(400).json({
                message: "Full name and password are required to create your manager account."
            });
        }

        // 13. Create a new manager account when necessary
        let managerUser = existingUser;

        if (!existingUser) {
            const passwordHash = await bcrypt.hash(password, 12);

            const newUserResult = await client.query(
                `INSERT INTO users (
                    full_name,
                    email,
                    password_hash,
                    role
                )
                VALUES ($1, $2, $3, 'property_manager')
                RETURNING id, full_name, email, role, is_active`,
                [
                    full_name,
                    invitation.invited_email,
                    passwordHash
                ]
            );

            managerUser = newUserResult.rows[0];
        }

        // 14. Check for an existing non-revoked assignment
        const assignmentResult = await client.query(
            `SELECT id, status
             FROM property_managers
             WHERE manager_user_id = $1
             AND property_id = $2
             
             AND revoked_at IS NULL`,
            [managerUser.id, invitation.property_id]
        );

        if (assignmentResult.rows.length > 0) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "This manager already has an active or pending assignment for this property."
            });
        }

        // 15. Create a pending property-manager assignment
        // The manager cannot access this property until the landlord approves.
        const assignmentInsert = await client.query(
            `INSERT INTO property_managers (
                manager_user_id,
                property_id,
                assigned_by,
                status
            )
            VALUES ($1, $2, $3, 'pending')
            RETURNING
                id,
                manager_user_id,
                property_id,
                assigned_by,
                assigned_at,
                status`,
            [
                managerUser.id,
                invitation.property_id,
                invitation.invited_by
            ]
        );

        const assignment = assignmentInsert.rows[0];

        // 16. Mark invitation as accepted
        await client.query(
            `UPDATE manager_invitations
             SET status = 'accepted',
                 accepted_at = NOW()
             WHERE id = $1`,
            [invitation.id]
        );

        // 17. Commit the transaction
        await client.query("COMMIT");

        return res.status(200).json({
            message: "Manager invitation accepted. Your property assignment is awaiting landlord approval.",
            manager: {
                id: managerUser.id,
                full_name: managerUser.full_name,
                email: managerUser.email,
                role: managerUser.role
            },
            assignment: {
                ...assignment,
                status: "pending",
                approval_message: "Awaiting landlord approval"
            }
        });

    } catch (error) {
        if (client) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("Rollback error:", rollbackError.message);
            }
        }

        console.error("Invitation acceptance error:", error.message);

        return res.status(500).json({
            message: "An unexpected error occurred"
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

module.exports = router;
