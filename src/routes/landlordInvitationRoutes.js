
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const { z } = require("zod");

const pool = require("../config/db");
const { createAuditLog } = require("../services/auditLogService");
const { sendEmailOtp } = require("../utils/emailService");

const router = express.Router();

const OTP_EXPIRY_MINUTES = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const OTP_MAX_SENDS_PER_WINDOW = 5;
const OTP_SEND_WINDOW_MINUTES = 60;
const OTP_MAX_ATTEMPTS = 5;

const tokenSchema = z.object({
    token: z.string().regex(
        /^[a-f0-9]{64}$/i,
        "Invalid invitation token."
    ),
});

const otpSchema = tokenSchema.extend({
    otp: z.string().regex(
        /^\d{6}$/,
        "Please enter a valid six-digit verification code."
    ),
});

const completionSchema = tokenSchema.extend({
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

function generateOtp() {
    return crypto.randomInt(100000, 1000000).toString();
}

async function rollbackQuietly(client) {
    try {
        await client.query("ROLLBACK");
    } catch (error) {
        console.error("Transaction rollback error:", error.message);
    }
}

async function lockInvitation(client, tokenHash) {
    const result = await client.query(
        `SELECT
            id,
            invited_email,
            invited_by,
            status,
            expires_at,
            otp_hash,
            otp_expires_at,
            otp_attempts,
            otp_verified_at,
            otp_last_sent_at,
            otp_window_started_at,
            otp_send_count
         FROM landlord_invitations
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash]
    );

    return result.rows[0] || null;
}

async function checkInvitationValidity(client, invitation) {
    if (!invitation) {
        return {
            valid: false,
            status: 400,
            message: "This invitation is invalid.",
        };
    }

    if (invitation.status !== "pending") {
        return {
            valid: false,
            status: 410,
            message: "This invitation has already been used or is no longer valid.",
        };
    }

    if (new Date(invitation.expires_at).getTime() <= Date.now()) {
        await client.query(
            `UPDATE landlord_invitations
             SET status = 'expired',
                 otp_hash = NULL,
                 otp_expires_at = NULL,
                 otp_verified_at = NULL
             WHERE id = $1`,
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
                    reason: "expired_during_otp_process",
                },
            },
            client
        );

        return {
            valid: false,
            status: 410,
            message: "This invitation has expired. Please request a new invitation.",
            expired: true,
        };
    }

    return { valid: true };
}

// ==========================================
// REQUEST LANDLORD EMAIL OTP
// POST /api/landlord-invitations/request-otp
// ==========================================

router.post("/request-otp", async (req, res) => {
    const validation = tokenSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "A valid invitation token is required.",
        });
    }

    const tokenHash = hashInvitationToken(validation.data.token);
    const otp = generateOtp();

    let otpHash;

    try {
        otpHash = await bcrypt.hash(otp, 10);
    } catch (error) {
        console.error("Landlord OTP hashing error:", error.message);

        return res.status(500).json({
            message: "Unable to prepare email verification. Please try again.",
        });
    }

    const client = await pool.connect();

    let invitation;

    try {
        await client.query("BEGIN");

        invitation = await lockInvitation(client, tokenHash);

        const validity = await checkInvitationValidity(client, invitation);

        if (!validity.valid) {
            if (validity.expired) {
                await client.query("COMMIT");
            } else {
                await client.query("ROLLBACK");
            }

            return res.status(validity.status).json({
                message: validity.message,
            });
        }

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

        const now = Date.now();

        let windowStartedAt = invitation.otp_window_started_at
            ? new Date(invitation.otp_window_started_at).getTime()
            : null;

        let sendCount = Number(invitation.otp_send_count || 0);

        if (
            !windowStartedAt ||
            now - windowStartedAt >= OTP_SEND_WINDOW_MINUTES * 60 * 1000
        ) {
            windowStartedAt = now;
            sendCount = 0;
        }

        if (
            invitation.otp_last_sent_at &&
            now - new Date(invitation.otp_last_sent_at).getTime() <
                OTP_RESEND_COOLDOWN_SECONDS * 1000
        ) {
            await client.query("ROLLBACK");

            return res.status(429).json({
                message: "Please wait 60 seconds before requesting another verification code.",
            });
        }

        if (sendCount >= OTP_MAX_SENDS_PER_WINDOW) {
            await client.query("ROLLBACK");

            return res.status(429).json({
                message: "You have reached the maximum number of verification codes. Please try again after the hourly limit resets.",
            });
        }

        await client.query(
            `UPDATE landlord_invitations
             SET otp_hash = $1,
                 otp_expires_at = NOW() + INTERVAL '5 minutes',
                 otp_attempts = 0,
                 otp_verified_at = NULL,
                 otp_last_sent_at = NOW(),
                 otp_window_started_at = $2,
                 otp_send_count = $3
             WHERE id = $4`,
            [
                otpHash,
                new Date(windowStartedAt),
                sendCount + 1,
                invitation.id,
            ]
        );

        await client.query("COMMIT");

    } catch (error) {
        await rollbackQuietly(client);

        console.error(
            "Landlord OTP request database error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to request email verification. Please try again.",
        });

    } finally {
        client.release();
    }

    // Send the email after committing the OTP.
    // This avoids holding a database transaction open during SMTP delivery.
    try {
        await sendEmailOtp(
            invitation.invited_email,
            otp,
            "landlord account verification"
        );

        await createAuditLog({
            userId: invitation.invited_by,
            action: "landlord_invitation_otp_sent",
            entityType: "landlord_invitation",
            entityId: invitation.id,
            details: {
                invited_email: invitation.invited_email,
            },
        });

        return res.status(200).json({
            message: "A verification code has been sent to your invitation email address.",
            expires_in_seconds: OTP_EXPIRY_MINUTES * 60,
        });

    } catch (error) {
        console.error(
            "Landlord OTP email delivery error:",
            error.message
        );

        // Clear only the OTP generated by this request.
        // A newer concurrent resend must not be cleared.
        try {
            await pool.query(
                `UPDATE landlord_invitations
                 SET otp_hash = NULL,
                     otp_expires_at = NULL,
                     otp_verified_at = NULL
                 WHERE id = $1
                   AND otp_hash = $2
                   AND status = 'pending'`,
                [invitation.id, otpHash]
            );
        } catch (cleanupError) {
            console.error(
                "Landlord OTP cleanup error:",
                cleanupError.message
            );
        }

        return res.status(502).json({
            message: "We could not deliver your verification email. Please try again after the resend cooldown.",
        });
    }
});

// ==========================================
// VERIFY LANDLORD EMAIL OTP
// POST /api/landlord-invitations/verify-otp
// ==========================================

router.post("/verify-otp", async (req, res) => {
    const validation = otpSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Please enter a valid six-digit verification code.",
        });
    }

    const { token, otp } = validation.data;
    const tokenHash = hashInvitationToken(token);

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const invitation = await lockInvitation(client, tokenHash);

        const validity = await checkInvitationValidity(client, invitation);

        if (!validity.valid) {
            if (validity.expired) {
                await client.query("COMMIT");
            } else {
                await client.query("ROLLBACK");
            }

            return res.status(validity.status).json({
                message: validity.message,
            });
        }

        if (invitation.otp_verified_at) {
            await client.query("COMMIT");

            return res.status(200).json({
                message: "Your email address has already been verified.",
                verified: true,
            });
        }

        if (!invitation.otp_hash || !invitation.otp_expires_at) {
            await client.query("ROLLBACK");

            return res.status(400).json({
                message: "Please request a new verification code.",
            });
        }

        if (
            new Date(invitation.otp_expires_at).getTime() <= Date.now()
        ) {
            await client.query(
                `UPDATE landlord_invitations
                 SET otp_hash = NULL,
                     otp_expires_at = NULL,
                     otp_attempts = 0,
                     otp_verified_at = NULL
                 WHERE id = $1`,
                [invitation.id]
            );

            await client.query("COMMIT");

            return res.status(410).json({
                message: "Your verification code has expired. Please request another code.",
            });
        }

        const attempts = Number(invitation.otp_attempts || 0);

        if (attempts >= OTP_MAX_ATTEMPTS) {
            await client.query("ROLLBACK");

            return res.status(429).json({
                message: "You have exceeded the maximum number of attempts. Please request a new verification code.",
            });
        }

        const matches = await bcrypt.compare(otp, invitation.otp_hash);

        if (!matches) {
            const newAttempts = attempts + 1;

            await client.query(
                `UPDATE landlord_invitations
                 SET otp_attempts = $1,
                     otp_hash = CASE
                         WHEN $1 >= $2 THEN NULL
                         ELSE otp_hash
                     END,
                     otp_expires_at = CASE
                         WHEN $1 >= $2 THEN NULL
                         ELSE otp_expires_at
                     END
                 WHERE id = $3`,
                [
                    newAttempts,
                    OTP_MAX_ATTEMPTS,
                    invitation.id,
                ]
            );

            await client.query("COMMIT");

            return res.status(400).json({
                message: newAttempts >= OTP_MAX_ATTEMPTS
                    ? "You have exceeded the maximum number of attempts. Please request a new verification code."
                    : "The verification code is incorrect.",
                attempts_remaining: Math.max(
                    0,
                    OTP_MAX_ATTEMPTS - newAttempts
                ),
            });
        }

        await client.query(
            `UPDATE landlord_invitations
             SET otp_verified_at = NOW()
             WHERE id = $1`,
            [invitation.id]
        );

        await createAuditLog(
            {
                userId: invitation.invited_by,
                action: "landlord_invitation_otp_verified",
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
            message: "Your email address has been verified successfully.",
            verified: true,
        });

    } catch (error) {
        await rollbackQuietly(client);

        console.error(
            "Landlord OTP verification error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to verify your email address. Please try again.",
        });

    } finally {
        client.release();
    }
});

// ==========================================
// COMPLETE LANDLORD REGISTRATION
// POST /api/landlord-invitations/complete
// ==========================================

router.post("/complete", async (req, res) => {
    const validation = completionSchema.safeParse(req.body);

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

        const invitation = await lockInvitation(client, tokenHash);

        const validity = await checkInvitationValidity(client, invitation);

        if (!validity.valid) {
            if (validity.expired) {
                await client.query("COMMIT");
            } else {
                await client.query("ROLLBACK");
            }

            return res.status(validity.status).json({
                message: validity.message,
            });
        }

        if (!invitation.otp_verified_at) {
            await client.query("ROLLBACK");

            return res.status(403).json({
                message: "Please verify your invitation email before creating your landlord account.",
            });
        }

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

       const userResult = await client.query(
    `INSERT INTO users (
        full_name,
        email,
        password_hash,
        role,
        phone,
        is_active,
        approval_status
     )
     VALUES ($1, LOWER($2), $3, 'landlord', $4, TRUE, 'pending')
     RETURNING
        id,
        full_name,
        email,
        role,
        phone,
        approval_status,
        created_at`,
    [
        full_name,
        invitation.invited_email,
        passwordHash,
        phone,
    ]
);

        const user = userResult.rows[0];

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

        await client.query(
            `UPDATE landlord_invitations
             SET status = 'accepted',
                 accepted_at = NOW(),
                 otp_hash = NULL,
                 otp_expires_at = NULL,
                 otp_verified_at = NULL
             WHERE id = $1`,
            [invitation.id]
        );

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
                    email_verified: true,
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
        await rollbackQuietly(client);

        console.error(
            "Landlord registration completion error:",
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
