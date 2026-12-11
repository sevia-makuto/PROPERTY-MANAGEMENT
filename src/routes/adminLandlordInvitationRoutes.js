
const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const { createAuditLog } = require("../services/auditLogService");
const {
    sendLandlordInvitationEmail,
} = require("../utils/emailService");

const router = express.Router();

const INVITATION_EXPIRY_HOURS = 24;

const invitationSchema = z.object({
    email: z.string().trim().email().max(254),
});

// Generate a cryptographically secure token.
function generateInvitationToken() {
    return crypto.randomBytes(32).toString("hex");
}

// Store only the SHA-256 hash in the database.
function hashInvitationToken(token) {
    return crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");
}

// Mark expired pending invitations and audit each transition.
// The caller supplies a transaction client.
async function expirePendingInvitations(client, email = null) {
    const values = [];
    let emailCondition = "";

    if (email) {
        values.push(email);
        emailCondition = `AND LOWER(invited_email) = LOWER($1)`;
    }

    const result = await client.query(
        `UPDATE landlord_invitations
         SET status = 'expired'
         WHERE status = 'pending'
           AND expires_at <= NOW()
           ${emailCondition}
         RETURNING id, invited_email, invited_by`,
        values
    );

    for (const invitation of result.rows) {
        await createAuditLog(
            {
                userId: invitation.invited_by,
                action: "landlord_invitation_expired",
                entityType: "landlord_invitation",
                entityId: invitation.id,
                details: {
                    invited_email: invitation.invited_email,
                },
            },
            client
        );
    }

    return result.rows;
}

// All routes require an authenticated platform administrator.
router.use(requireAuth);
router.use(requireRole("platform_admin"));

// ==========================================
// GET ALL LANDLORD INVITATIONS
// GET /api/admin/landlord-invitations
// ==========================================

router.get("/", async (req, res) => {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        await expirePendingInvitations(client);

        const result = await client.query(
            `SELECT
                li.id,
                li.invited_email,
                li.status,
                li.expires_at,
                li.accepted_at,
                li.revoked_at,
                li.created_at,
                li.invited_by,
                u.full_name AS invited_by_name,
                u.email AS invited_by_email
             FROM landlord_invitations li
             LEFT JOIN users u ON u.id = li.invited_by
             ORDER BY li.created_at DESC
             LIMIT 100`
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: "Landlord invitations retrieved successfully.",
            invitations: result.rows,
        });
    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Get landlord invitations error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to retrieve landlord invitations.",
        });
    } finally {
        client.release();
    }
});

// ==========================================
// ISSUE LANDLORD INVITATION
// POST /api/admin/landlord-invitations
// ==========================================

router.post("/", async (req, res) => {
    const validation = invitationSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Please provide a valid email address.",
            errors: validation.error.flatten(),
        });
    }

    const email = validation.data.email.toLowerCase();
    const adminId = req.session.userId;

    const token = generateInvitationToken();
    const tokenHash = hashInvitationToken(token);

    const clientUrl = (
        process.env.CLIENT_URL || "http://localhost:5173"
    ).replace(/\/+$/, "");

    const invitationLink =
        `${clientUrl}/landlord-invitations/accept?token=${token}`;

    const client = await pool.connect();

    let invitation;

    try {
        await client.query("BEGIN");

        // Expire any old invitation for this email first.
        await expirePendingInvitations(client, email);

        // Do not invite an email that already has an account.
        const existingUser = await client.query(
            `SELECT id
             FROM users
             WHERE LOWER(email) = LOWER($1)
             LIMIT 1`,
            [email]
        );

        if (existingUser.rows.length > 0) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "An account with this email address already exists.",
            });
        }

        const pendingInvitation = await client.query(
            `SELECT id
             FROM landlord_invitations
             WHERE LOWER(invited_email) = LOWER($1)
               AND status = 'pending'
             LIMIT 1`,
            [email]
        );

        if (pendingInvitation.rows.length > 0) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "A pending invitation already exists for this email.",
            });
        }

        const result = await client.query(
            `INSERT INTO landlord_invitations (
                invited_email,
                invited_by,
                token_hash,
                expires_at
             )
             VALUES (
                $1,
                $2,
                $3,
                NOW() + INTERVAL '24 hours'
             )
             RETURNING
                id,
                invited_email,
                status,
                expires_at,
                created_at`,
            [email, adminId, tokenHash]
        );

        invitation = result.rows[0];

        await createAuditLog(
            {
                userId: adminId,
                action: "landlord_invitation_created",
                entityType: "landlord_invitation",
                entityId: invitation.id,
                details: {
                    invited_email: email,
                    expires_at: invitation.expires_at,
                },
            },
            client
        );

        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Create landlord invitation error:",
            error.message
        );

        if (error.code === "23505") {
            return res.status(409).json({
                message: "A pending invitation already exists for this email.",
            });
        }

        return res.status(500).json({
            message: "Unable to create landlord invitation.",
        });
    } finally {
        client.release();
    }

    // Send the email only after the invitation is committed.
    try {
        await sendLandlordInvitationEmail(
            email,
            invitationLink
        );

        return res.status(201).json({
            message: "Landlord invitation created and email sent successfully.",
            invitation,
        });
    } catch (error) {
        console.error(
            "Landlord invitation email failed:",
            error.message
        );

        // Do not leave a usable invitation when delivery fails.
        const revokeClient = await pool.connect();

        try {
            await revokeClient.query("BEGIN");

            const revoked = await revokeClient.query(
                `UPDATE landlord_invitations
                 SET status = 'revoked',
                     revoked_at = NOW()
                 WHERE id = $1
                   AND status = 'pending'
                 RETURNING id`,
                [invitation.id]
            );

            if (revoked.rows.length > 0) {
                await createAuditLog(
                    {
                        userId: adminId,
                        action: "landlord_invitation_revoked",
                        entityType: "landlord_invitation",
                        entityId: invitation.id,
                        details: {
                            invited_email: email,
                            reason: "email_delivery_failed",
                        },
                    },
                    revokeClient
                );
            }

            await revokeClient.query("COMMIT");
        } catch (revokeError) {
            await revokeClient.query("ROLLBACK");

            console.error(
                "Failed to revoke undelivered invitation:",
                revokeError.message
            );
        } finally {
            revokeClient.release();
        }

        return res.status(502).json({
            message: "The invitation could not be emailed. Please try again.",
        });
    }
});

// ==========================================
// REVOKE LANDLORD INVITATION
// PATCH /api/admin/landlord-invitations/:id/revoke
// ==========================================

router.patch("/:id/revoke", async (req, res) => {
    const idSchema = z.string().uuid().safeParse(req.params.id);

    if (!idSchema.success) {
        return res.status(400).json({
            message: "Invalid invitation ID.",
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // First expire invitations whose expiry time has passed.
        await expirePendingInvitations(client);

        const result = await client.query(
            `UPDATE landlord_invitations
             SET status = 'revoked',
                 revoked_at = NOW()
             WHERE id = $1
               AND status = 'pending'
               AND expires_at > NOW()
             RETURNING id, invited_email, status, revoked_at`,
            [req.params.id]
        );

        if (result.rows.length === 0) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "Pending invitation not found. It may already be accepted, expired or revoked.",
            });
        }

        const invitation = result.rows[0];

        await createAuditLog(
            {
                userId: req.session.userId,
                action: "landlord_invitation_revoked",
                entityType: "landlord_invitation",
                entityId: invitation.id,
                details: {
                    invited_email: invitation.invited_email,
                },
            },
            client
        );

        await client.query("COMMIT");

        return res.status(200).json({
            message: "Landlord invitation revoked successfully.",
            invitation,
        });
    } catch (error) {
        await client.query("ROLLBACK");

        console.error(
            "Revoke landlord invitation error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to revoke landlord invitation.",
        });
    } finally {
        client.release();
    }
});

module.exports = router;

