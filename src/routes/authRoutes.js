
const express = require("express");
const bcrypt = require("bcrypt");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const {
    loginLimiter,
    loginSlowDown,
    registrationLimiter,
    forgotPasswordLimiter,
    resetPasswordLimiter,
} = require("../middleware/rateLimiters");

const {
    generateResetToken,
    hashResetToken,
} = require("../utils/passwordReset");

const {
    sendPasswordResetEmail,
} = require("../utils/emailService");

const router = express.Router();


// ==========================================
// REGISTRATION VALIDATION
// ==========================================

const registerSchema = z.object({
    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name cannot exceed 100 characters"),

    email: z.string()
        .trim()
        .toLowerCase()
        .pipe(z.email().max(254)),

    password: z.string()
        .min(8, "Password must have at least 8 characters")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Password cannot exceed 72 bytes"
        ),

    phone: z.string()
        .trim()
        .min(7, "Phone number must have at least 7 characters")
        .max(20, "Phone number cannot exceed 20 characters"),

    address: z.string()
        .trim()
        .max(255, "Address cannot exceed 255 characters")
        .optional(),
});


// ==========================================
// LANDLORD REGISTRATION
// ==========================================

router.post("/register", registrationLimiter, async (req, res) => {
    const validation = registerSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Validation failed",
            errors: validation.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
        });
    }

    const {
        full_name,
        email,
        password,
        phone,
        address,
    } = validation.data;

    let client;
    let transactionStarted = false;

    try {
        const passwordHash = await bcrypt.hash(password, 12);

        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;
const userResult = await client.query(
    `INSERT INTO users
        (full_name, email, password_hash, role, approval_status)
     VALUES ($1, $2, $3, $4, 'pending')
     RETURNING
        id,
        full_name,
        email,
        role,
        approval_status,
        created_at`,
    [full_name, email, passwordHash, "landlord"]
);

        const user = userResult.rows[0];

        await client.query(
            `INSERT INTO landlord_profiles
                (user_id, phone, address)
             VALUES ($1, $2, $3)`,
            [user.id, phone, address || null]
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return res.status(201).json({
            message: "Landlord registered successfully",
            user,
        });

    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Rollback failed:",
                    rollbackError.message
                );
            }
        }

        console.error("Registration error:", error.message);

        if (error.code === "23505") {
            return res.status(409).json({
                message: "An account with this email already exists",
            });
        }

        return res.status(500).json({
            message: "Registration failed due to a server error",
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});


// ==========================================
// LOGIN VALIDATION
// ==========================================

const loginSchema = z.object({
    email: z.string()
        .trim()
        .toLowerCase()
        .pipe(z.email().max(254)),

    password: z.string()
        .min(1, "Password is required")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Invalid password"
        ),
});


// ==========================================
// LOGIN
// ==========================================


router.post("/login", loginLimiter, loginSlowDown, async (req, res) => {
    const validation = loginSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid login details",
        });
    }

    const { email, password } = validation.data;

    try {
        const result = await pool.query(
            `SELECT
                id,
                full_name,
                email,
                password_hash,
                role,
                is_active,
                approval_status
             FROM users
             WHERE email = $1`,
            [email]
        );

        const user = result.rows[0];

        if (!user) {
            return res.status(401).json({
                message: "Invalid email or password",
            });
        }

        if (!user.is_active) {
            return res.status(403).json({
                message: "Your account is inactive",
            });
        }

        // Verify the password before revealing account approval status.
        const passwordMatches = await bcrypt.compare(
            password,
            user.password_hash
        );

        if (!passwordMatches) {
            return res.status(401).json({
                message: "Invalid email or password",
            });
        }

        // Only landlords require administrator approval.
        if (user.role === "landlord") {
            if (user.approval_status === "pending") {
                return res.status(403).json({
                    code: "LANDLORD_APPROVAL_PENDING",
                    message:
                        "Your landlord account is awaiting administrator approval. You will be able to log in after your application is approved.",
                });
            }

            if (user.approval_status === "rejected") {
                return res.status(403).json({
                    code: "LANDLORD_APPROVAL_REJECTED",
                    message:
                        "Your landlord registration was not approved. Please contact the administrator for further information.",
                });
            }

            if (user.approval_status !== "approved") {
                return res.status(403).json({
                    code: "LANDLORD_APPROVAL_REQUIRED",
                    message:
                        "Your landlord account has not been approved. Please contact the administrator.",
                });
            }
        }

        await new Promise((resolve, reject) => {
            req.session.regenerate((error) => {
                if (error) return reject(error);
                resolve();
            });
        });

        req.session.userId = user.id;
        req.session.role = user.role;

        await new Promise((resolve, reject) => {
            req.session.save((error) => {
                if (error) return reject(error);
                resolve();
            });
        });

        return res.status(200).json({
            message: "Login successful",
            user: {
                id: user.id,
                full_name: user.full_name,
                email: user.email,
                role: user.role,
            },
        });

    } catch (error) {
        console.error("Login error:", error.message);

        return res.status(500).json({
            message: "Login failed due to a server error",
        });
    }
});



// ==========================================
// FORGOT PASSWORD VALIDATION
// ==========================================

const forgotPasswordSchema = z.object({
    email: z.string()
        .trim()
        .toLowerCase()
        .pipe(z.email().max(254)),
});


// ==========================================
// FORGOT PASSWORD
// ==========================================

router.post(
    "/forgot-password",
    forgotPasswordLimiter,
    async (req, res) => {
        const validation = forgotPasswordSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Please provide a valid email address",
            });
        }

        const { email } = validation.data;

        let resetDetails = null;
        let client;

        try {
            client = await pool.connect();

            await client.query("BEGIN");

            const userResult = await client.query(
                `SELECT id, email
                 FROM users
                 WHERE email = $1
                   AND is_active = TRUE
                 FOR UPDATE`,
                [email]
            );

            const user = userResult.rows[0];

            if (user) {
                const resetToken = generateResetToken();
                const tokenHash = hashResetToken(resetToken);

                await client.query(
                    `DELETE FROM password_reset_tokens
                     WHERE user_id = $1`,
                    [user.id]
                );

                await client.query(
                    `INSERT INTO password_reset_tokens
                        (user_id, token_hash, expires_at)
                     VALUES
                        ($1, $2, NOW() + INTERVAL '15 minutes')`,
                    [user.id, tokenHash]
                );

                resetDetails = {
                    email: user.email,
                    tokenHash,
                    resetToken,
                };
            }

            await client.query("COMMIT");

        } catch (error) {
            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Password reset rollback failed:",
                        rollbackError.message
                    );
                }
            }

            console.error(
                "Forgot password database error:",
                error.message
            );

            return res.status(500).json({
                message: "Unable to process your request right now",
            });

        } finally {
            if (client) {
                client.release();
            }
        }

        if (resetDetails) {
            try {
                const resetLink =
                    `${process.env.FRONTEND_URL}/reset-password?token=${encodeURIComponent(resetDetails.resetToken)}`;

                await sendPasswordResetEmail(
                    resetDetails.email,
                    resetLink
                );

            } catch (error) {
                console.error(
                    "Forgot password email delivery failed:",
                    error.message
                );

                try {
                    await pool.query(
                        `DELETE FROM password_reset_tokens
                         WHERE token_hash = $1`,
                        [resetDetails.tokenHash]
                    );
                } catch (cleanupError) {
                    console.error(
                        "Reset token cleanup failed:",
                        cleanupError.message
                    );
                }
            }
        }

        return res.status(200).json({
            message:
                "If an account exists with that email, password reset instructions will be sent.",
        });
    }
);


// ==========================================
// RESET PASSWORD VALIDATION
// ==========================================

const resetPasswordSchema = z.object({
    token: z.string()
        .length(64, "Invalid or expired reset token")
        .regex(/^[a-f0-9]{64}$/, "Invalid or expired reset token"),

    newPassword: z.string()
        .min(8, "Password must have at least 8 characters")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Password cannot exceed 72 bytes"
        ),
});


// ==========================================
// RESET PASSWORD
// ==========================================

router.post(
    "/reset-password",
    resetPasswordLimiter,
    async (req, res) => {
        const validation = resetPasswordSchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Invalid password reset details",
                errors: validation.error.issues.map((issue) => ({
                    field: issue.path.join("."),
                    message: issue.message,
                })),
            });
        }

        const { token, newPassword } = validation.data;

        const tokenHash = hashResetToken(token);

        let client;
        let transactionStarted = false;

        try {
            const passwordHash = await bcrypt.hash(newPassword, 12);

            client = await pool.connect();

            await client.query("BEGIN");
            transactionStarted = true;

            const tokenResult = await client.query(
                `SELECT id, user_id
                 FROM password_reset_tokens
                 WHERE token_hash = $1
                   AND used_at IS NULL
                   AND expires_at > NOW()
                 FOR UPDATE`,
                [tokenHash]
            );

            const resetRecord = tokenResult.rows[0];

            if (!resetRecord) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(400).json({
                    message: "Invalid or expired password reset link",
                });
            }

            const userResult = await client.query(
                `UPDATE users
                 SET password_hash = $1,
                     updated_at = NOW()
                 WHERE id = $2
                   AND is_active = TRUE
                 RETURNING id`,
                [passwordHash, resetRecord.user_id]
            );

            if (userResult.rowCount === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(400).json({
                    message: "Invalid or expired password reset link",
                });
            }

            await client.query(
                `UPDATE password_reset_tokens
                 SET used_at = NOW()
                 WHERE id = $1`,
                [resetRecord.id]
            );

            await client.query(
                `DELETE FROM password_reset_tokens
                 WHERE user_id = $1
                   AND id <> $2`,
                [resetRecord.user_id, resetRecord.id]
            );

            await client.query(
                `DELETE FROM user_sessions
                 WHERE sess->>'userId' = $1`,
                [String(resetRecord.user_id)]
            );

            await client.query("COMMIT");
            transactionStarted = false;

            return res.status(200).json({
                message:
                    "Password reset successful. Please log in using your new password.",
            });

        } catch (error) {
            if (client && transactionStarted) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Password reset rollback failed:",
                        rollbackError.message
                    );
                }
            }

            console.error("Reset password error:", error.message);

            return res.status(500).json({
                message: "Password reset failed due to a server error",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

// ==========================================
// CHANGE PASSWORD VALIDATION
// ==========================================

const changePasswordSchema = z.object({
    currentPassword: z.string()
        .min(1, "Current password is required")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "Invalid current password"
        ),

    newPassword: z.string()
        .min(8, "New password must have at least 8 characters")
        .refine(
            (value) => Buffer.byteLength(value, "utf8") <= 72,
            "New password cannot exceed 72 bytes"
        ),
}).strict().refine(
    (data) => data.currentPassword !== data.newPassword,
    {
        message: "New password must be different from current password",
        path: ["newPassword"],
    }
);


// ==========================================
// CHANGE PASSWORD
// ==========================================

router.put("/change-password", requireAuth, async (req, res) => {
    const validation = changePasswordSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Password validation failed",
            errors: validation.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
        });
    }

    const { currentPassword, newPassword } = validation.data;

    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        // Retrieve and lock the authenticated user's account.
        const userResult = await client.query(
            `SELECT id, password_hash
             FROM users
             WHERE id = $1
               AND is_active = TRUE
             FOR UPDATE`,
            [req.session.userId]
        );

        const user = userResult.rows[0];

        if (!user) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(401).json({
                message: "User account is no longer available",
            });
        }

        // Verify the current password.
        const passwordMatches = await bcrypt.compare(
            currentPassword,
            user.password_hash
        );

        if (!passwordMatches) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(400).json({
                message: "Current password is incorrect",
            });
        }

        // Hash the new password.
        const newPasswordHash = await bcrypt.hash(
            newPassword,
            12
        );

        // Update the password.
        await client.query(
            `UPDATE users
             SET password_hash = $1,
                 updated_at = NOW()
             WHERE id = $2`,
            [newPasswordHash, user.id]
        );

        // Invalidate outstanding password-reset tokens.
        await client.query(
            `DELETE FROM password_reset_tokens
             WHERE user_id = $1`,
            [user.id]
        );

        // Invalidate other login sessions, keeping this session active.
        await client.query(
            `DELETE FROM user_sessions
             WHERE sess->>'userId' = $1
               AND sid <> $2`,
            [String(user.id), req.sessionID]
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return res.status(200).json({
            message: "Password changed successfully",
        });

    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Change password rollback failed:",
                    rollbackError.message
                );
            }
        }

        console.error("Change password error:", error.message);

        return res.status(500).json({
            message: "Failed to change password",
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});


// ==========================================
// PROFILE UPDATE VALIDATION
// ==========================================

const updateLandlordProfileSchema = z.object({
    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name cannot exceed 100 characters"),

    phone: z.string()
        .trim()
        .min(7, "Phone number must have at least 7 characters")
        .max(20, "Phone number cannot exceed 20 characters"),

    address: z.string()
        .trim()
        .max(255, "Address cannot exceed 255 characters")
        .optional()
        .default(""),
});


const updateTenantProfileSchema = z.object({
    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name cannot exceed 100 characters"),

    phone: z.string()
        .trim()
        .min(7, "Phone number must have at least 7 characters")
        .max(20, "Phone number cannot exceed 20 characters"),

    emergency_contact: z.string()
        .trim()
        .max(100, "Emergency contact cannot exceed 100 characters")
        .optional()
        .default(""),
});
const updateAdminProfileSchema = z.object({
    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name cannot exceed 100 characters"),

    phone: z.string()
        .trim()
        .min(7, "Phone number must have at least 7 characters")
        .max(20, "Phone number cannot exceed 20 characters"),

    emergency_contact: z.string()
        .trim()
        .max(100, "Emergency contact cannot exceed 100 characters")
        .optional()
        .default(""),
});

// PROPERTY MANAGER PROFILE
const updateManagerProfileSchema = z.object({
    full_name: z.string()
        .trim()
        .min(3, "Full name must have at least 3 characters")
        .max(100, "Full name cannot exceed 100 characters"),

    phone: z.string()
        .trim()
        .min(7, "Phone number must have at least 7 characters")
        .max(20, "Phone number cannot exceed 20 characters"),
});


// ==========================================
// GET CURRENT AUTHENTICATED USER
// ==========================================

router.get("/me", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                u.id,
                u.full_name,
                u.email,
                u.role,
                u.is_active,
                u.created_at,
                u.phone AS manager_phone,
                u.approval_status,
                u.rejection_reason,

                lp.phone AS landlord_phone,
                lp.address AS landlord_address,

                tp.id AS tenant_profile_id,
                tp.phone AS tenant_phone,
                tp.national_id,
                tp.emergency_contact

             FROM users u

             LEFT JOIN landlord_profiles lp
                ON lp.user_id = u.id

             LEFT JOIN tenant_profiles tp
                ON tp.user_id = u.id

             WHERE u.id = $1`,
            [req.session.userId]
        );

        const record = result.rows[0];

        if (!record || !record.is_active) {
            return res.status(401).json({
                message: "User account is no longer available",
            });
        }

        let user;

        if (record.role === "landlord") {
            user = {
                id: record.id,
                full_name: record.full_name,
                email: record.email,
                role: record.role,
                is_active: record.is_active,
                created_at: record.created_at,
                phone: record.landlord_phone,
                approval_status: record.approval_status,
                rejection_reason: record.rejection_reason,

                address: record.landlord_address,

                landlord_profile: {
                    phone: record.landlord_phone,
                    address: record.landlord_address,
                },

                tenant_profile: null,
            };

        } else if (record.role === "tenant") {
            user = {
                id: record.id,
                full_name: record.full_name,
                email: record.email,
                role: record.role,
                is_active: record.is_active,
                created_at: record.created_at,

                tenant_profile: record.tenant_profile_id
                    ? {
                        id: record.tenant_profile_id,
                        phone: record.tenant_phone,
                        national_id: record.national_id,
                        emergency_contact: record.emergency_contact,
                    }
                    : null,

                landlord_profile: null,
            };

        } else if (record.role === "property_manager") {
            user = {
                id: record.id,
                full_name: record.full_name,
                email: record.email,
                role: record.role,
                is_active: record.is_active,
                created_at: record.created_at,
                phone: record.manager_phone,
                landlord_profile: null,
                tenant_profile: null,
            };

        } else {
            user = {
                id: record.id,
                full_name: record.full_name,
                email: record.email,
                role: record.role,
                is_active: record.is_active,
                created_at: record.created_at,
            };
        }

        return res.status(200).json({
            message: "Authenticated user retrieved successfully",
            user,
        });

    } catch (error) {
        console.error("Get current user error:", error.message);

        return res.status(500).json({
            message: "Failed to retrieve user",
        });
    }
});


// ==========================================
// UPDATE USER PROFILE
// Supports landlords, tenants and managers
// ==========================================

router.patch("/profile", requireAuth, async (req, res) => {
    const role = req.session.role;

    let validation;

    if (role === "landlord") {
        validation = updateLandlordProfileSchema.safeParse(req.body);
    } else if (role === "tenant") {
        validation = updateTenantProfileSchema.safeParse(req.body);
    } else if (role === "property_manager") {
        validation = updateManagerProfileSchema.safeParse(req.body);
    }else if(role ==="platform_admin"){
            validation = updateAdminProfileSchema.safeParse(req.body);

    } else {
        return res.status(403).json({
            message: "Your account is not permitted to edit this profile.",
        });
    }

    if (!validation.success) {
        return res.status(400).json({
            message: "Profile validation failed",
            errors: validation.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
        });
    }

    const { full_name, phone } = validation.data;

    let client;
    let transactionStarted = false;

    try {
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        // Update the account's name.
        const userResult = await client.query(
            `UPDATE users
             SET full_name = $1,
                 updated_at = NOW()
             WHERE id = $2
               AND is_active = TRUE
             RETURNING
                id,
                full_name,
                email,
                role,
                is_active,
                created_at`,
            [full_name, req.session.userId]
        );

        const user = userResult.rows[0];

        if (!user) {
            await client.query("ROLLBACK");
            transactionStarted = false;

            return res.status(401).json({
                message: "User account is no longer available",
            });
        }

        let updatedUser;

        // LANDLORD PROFILE
        if (role === "landlord") {
            const { address } = validation.data;

            const profileResult = await client.query(
                `UPDATE landlord_profiles
                 SET phone = $1,
                     address = $2
                 WHERE user_id = $3
                 RETURNING phone, address`,
                [phone, address || null, req.session.userId]
            );

            if (profileResult.rowCount === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Landlord profile not found",
                });
            }

            updatedUser = {
                ...user,
                phone: profileResult.rows[0].phone,
                address: profileResult.rows[0].address,
                landlord_profile: {
                    phone: profileResult.rows[0].phone,
                    address: profileResult.rows[0].address,
                },
                tenant_profile: null,
            };
        }

        // TENANT PROFILE
        if (role === "tenant") {
            const { emergency_contact } = validation.data;

            const profileResult = await client.query(
                `UPDATE tenant_profiles
                 SET phone = $1,
                     emergency_contact = $2
                 WHERE user_id = $3
                 RETURNING
                    id,
                    phone,
                    national_id,
                    emergency_contact`,
                [
                    phone,
                    emergency_contact || null,
                    req.session.userId,
                ]
            );

            if (profileResult.rowCount === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Tenant profile not found",
                });
            }

            const tenantProfile = profileResult.rows[0];

            updatedUser = {
                ...user,
                phone: tenantProfile.phone,
                address: null,
                landlord_profile: null,
                tenant_profile: {
                    id: tenantProfile.id,
                    phone: tenantProfile.phone,
                    national_id: tenantProfile.national_id,
                    emergency_contact: tenantProfile.emergency_contact,
                },
            };
        }

        // PROPERTY MANAGER PROFILE
        if (role === "property_manager") {
            const managerResult = await client.query(
                `UPDATE users
                 SET phone = $1,
                     updated_at = NOW()
                 WHERE id = $2
                   AND is_active = TRUE
                 RETURNING phone`,
                [phone, req.session.userId]
            );

            if (managerResult.rowCount === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Property manager account not found",
                });
            }

            updatedUser = {
                ...user,
                phone: managerResult.rows[0].phone,
                address: null,
                landlord_profile: null,
                tenant_profile: null,
            };
        }

        await client.query("COMMIT");
        transactionStarted = false;

        return res.status(200).json({
            message: "Profile updated successfully",
            user: updatedUser,
        });

    } catch (error) {
        if (client && transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Profile update rollback failed:",
                    rollbackError.message
                );
            }
        }

        console.error("Update profile error:", error.message);

        return res.status(500).json({
            message: "Failed to update profile",
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});


// ==========================================
// LOGOUT
// ==========================================

router.post("/logout", requireAuth, (req, res) => {
    req.session.destroy((error) => {
        if (error) {
            console.error("Logout error:", error.message);

            return res.status(500).json({
                message: "Logout failed",
            });
        }

        res.clearCookie("manageasy.sid", {
            httpOnly: true,
            secure: false,
            sameSite: "lax",
            path: "/",
        });

        return res.status(200).json({
            message: "Logout successful",
        });
    });
});


module.exports = router;
