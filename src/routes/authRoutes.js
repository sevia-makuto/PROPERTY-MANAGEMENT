
const express = require("express");
const bcrypt = require("bcrypt");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const router = express.Router();

// Registration validation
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


// LANDLORD REGISTRATION
router.post("/register", async (req, res) => {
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
        // Hash password
        const passwordHash = await bcrypt.hash(password, 12);

        client = await pool.connect();

        // Start transaction
        await client.query("BEGIN");
        transactionStarted = true;

        // Create user account
        const userResult = await client.query(
            `INSERT INTO users
                (full_name, email, password_hash, role)
             VALUES ($1, $2, $3, $4)
             RETURNING id, full_name, email, role, created_at`,
            [full_name, email, passwordHash, "landlord"]
        );

        const user = userResult.rows[0];

        // Create landlord profile
        await client.query(
            `INSERT INTO landlord_profiles
                (user_id, phone, address)
             VALUES ($1, $2, $3)`,
            [user.id, phone, address || null]
        );

        // Commit transaction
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
                console.error("Rollback failed:", rollbackError.message);
            }
        }

        console.error("Registration error:", error.message);

        // Duplicate email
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

router.post("/login", async (req, res) => {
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
                is_active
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

        const passwordMatches = await bcrypt.compare(
            password,
            user.password_hash
        );

        if (!passwordMatches) {
            return res.status(401).json({
                message: "Invalid email or password",
            });
        }

        req.session.userId = user.id;
        req.session.role = user.role;

        req.session.save((error) => {
            if (error) {
                console.error("Session save error:", error.message);

                return res.status(500).json({
                    message: "Login failed",
                });
            }

            return res.status(200).json({
                message: "Login successful",
                user: {
                    id: user.id,
                    full_name: user.full_name,
                    email: user.email,
                    role: user.role,
                },
            });
        });

    } catch (error) {
        console.error("Login error:", error.message);

        return res.status(500).json({
            message: "An internal server error occurred",
        });
    }
});
router.get("/me", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT
                id,
                full_name,
                email,
                role,
                is_active,
                created_at
             FROM users
             WHERE id = $1`,
            [req.session.userId]
        );

        const user = result.rows[0];

        if (!user || !user.is_active) {
            return res.status(401).json({
                message: "User account is no longer available",
            });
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
router.post("/logout", requireAuth, (req, res, next) => {
    req.session.destroy((error) => {
        if (error) {
            console.error("Logout error:", error.message);

            return res.status(500).json({
                message: "Logout failed",
            });
        }

        res.clearCookie("manageasy.sid", {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            path: "/",
        });

        return res.status(200).json({
            message: "Logout successful",
        });
    });
});

module.exports = router;
