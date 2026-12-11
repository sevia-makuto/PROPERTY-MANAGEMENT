
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const { z } = require("zod");

const pool = require("../config/db");
const { createAuditLog } = require("../services/auditLogService");

const router = express.Router();

const acceptanceSchema = z.object({
    token: z.string().regex(/^[a-f0-9]{64}$/i, "Invalid invitation token."),
    full_name: z.string().trim().min(3).max(100),
    phone: z.string().trim().min(7).max(20),
    address: z.string().trim().max(255).optional().default(""),
    password: z.string().min(8).refine(
        (value) => Buffer.byteLength(value, "utf8") <= 72,
        "Password cannot exceed 72 UTF-8 bytes."
    ),
});

function hashInvitationToken(token) {
    return crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");
}

// ==========================================
// ACCEPT LANDLORD INVITATION
// POST /api/landlord-invitations/accept
// ==========================================

router.post("/accept", async (req, res) => {
    const validation = acceptanceSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Please check the registration details.",
            errors: validation.error.flatten(),
        });
    }

    const {
        token,
        full_name,
        phone,
        address,
        password,
    } = validation.data;

    const tokenHash = hashInvitationToken(token);
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // Lock the invitation so two requests cannot accept it
        // at the same time.
        const invitationResult = await client.query(
            `SELECT
                id,
                invited_email,
                invited_by,
                status,
                expires_at
             FROM landlord_invitations
             WHERE token_hash = $1
             FOR UPDATE`,
            [tokenHash]
        );

        if (invitationResult.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(400).json({
                message: "This invitation is invalid.",
            });
        }

        const invitation = invitationResult.rows[0];

        if (invitation.status !== "pending") {
            await client.query("ROLLBACK");

            return res.status(410).json({
                message: "This invitation has already been used or is no longer valid.",
            });
        }

        if (new Date(invitation.expires_at).getTime() <= Date.now()) {
            await client.query(
                `UPDATE landlord_invitations
                 SET status = 'expired'
                 WHERE id = $1
                   AND status = 'pending'`,
                [invitation.id]
            );

            await createAuditLog(
                {
                    userId: invitation.invited_by,
                    action: "landlord_invitation_expired",
                    entityType: "landlord_invitation",
                    entityId: invitation.id,
                    details: {
                        invited_email: invitation.invited_email,
                        reason: "expired_during_acceptance",
                    },
                },
                client
            );

            await client.query("COMMIT");

            return res.status(410).json({
                message: "This invitation has expired. Please request a new invitation.",
            });
        }

        // The invitation email determines the account email.
        // The client cannot choose a different email.
        const existingUser = await client.query(
            `SELECT id
             FROM users
             WHERE LOWER(email) = LOWER($1)
             LIMIT 1`,
            [invitation.invited_email]
        );

        if (existingUser.rows.length > 0) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "An account with this invitation email already exists. Please contact the administrator.",
            });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        // Create the landlord's user account.
        const userResult = await client.query(
            `INSERT INTO users (
                full_name,
                email,
                password_hash,
                role,
                phone,
                is_active
             )
             VALUES ($1, LOWER($2), $3, 'landlord', $4, TRUE)
             RETURNING id, full_name, email, role, phone, created_at`,
            [
                full_name,
                invitation.invited_email,
                passwordHash,
                phone,
            ]
        );

        const user = userResult.rows[0];

        // Create the landlord profile.
        await client.query(
            `INSERT INTO landlord_profiles (
                user_id,
                phone,
                address
             )
             VALUES ($1, $2, $3)`,
            [
                user.id,
                phone,
                address || null,
            ]
        );

        // Mark the invitation as accepted.
        await client.query(
            `UPDATE landlord_invitations
             SET status = 'accepted',
                 accepted_at = NOW()
             WHERE id = $1`,
            [invitation.id]
        );

        // Record the acceptance in the audit log.
        await createAuditLog(
            {
                userId: user.id,
                action: "landlord_invitation_accepted",
                entityType: "landlord_invitation",
                entityId: invitation.id,
                details: {
                    invited_email: invitation.invited_email,
                    invited_by: invitation.invited_by,
                    new_user_id: user.id,
                },
            },
            client
        );

        await client.query("COMMIT");

        return res.status(201).json({
            message: "Your landlord account has been created successfully. You can now sign in.",
            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                role: user.role,
            },
        });

    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Landlord invitation acceptance error:",
            error.message
        );

        if (error.code === "23505") {
            return res.status(409).json({
                message: "An account or invitation with this information already exists.",
            });
        }

        return res.status(500).json({
            message: "Unable to complete landlord registration. Please try again.",
        });

    } finally {
        client.release();
    }
});

module.exports = router;
