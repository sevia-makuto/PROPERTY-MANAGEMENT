
const pool = require("../config/db");

async function requireAuth(req, res, next) {
    // 1. Check whether a session exists.
    if (!req.session || !req.session.userId) {
        return res.status(401).json({
            message: "Authentication required. Please log in.",
        });
    }

    try {
        // 2. Check the account's current status in PostgreSQL.
        const result = await pool.query(
            `SELECT id, is_active
             FROM users
             WHERE id = $1`,
            [req.session.userId]
        );

        const user = result.rows[0];

        // 3. Reject missing or deactivated accounts.
        if (!user || !user.is_active) {
            return req.session.destroy((error) => {
                if (error) {
                    console.error("Session destruction error:", error.message);
                }

                res.clearCookie("manageasy.sid", {
                    httpOnly: true,
                    secure: process.env.NODE_ENV === "production",
                    sameSite: "lax",
                    path: "/",
                });

                return res.status(403).json({
                    message: "Your account is inactive or no longer exists. Please contact the administrator.",
                });
            });
        }

        // 4. Account is active. Continue to the protected route.
        next();

    } catch (error) {
        console.error("Authentication middleware error:", error.message);

        return res.status(500).json({
            message: "An internal server error occurred.",
        });
    }
}

module.exports = requireAuth;
