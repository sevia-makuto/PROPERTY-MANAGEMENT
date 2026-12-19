
const pool = require("../config/db");

async function requireAuth(req, res, next) {
    // 1. Check whether a session exists.
    if (!req.session || !req.session.userId) {
        return res.status(401).json({
            message: "Authentication required. Please log in.",
        });
    }

    // Helper: destroy the session and clear the authentication cookie.
    function destroySession(statusCode, responseBody) {
        return req.session.destroy((error) => {
            if (error) {
                console.error(
                    "Session destruction error:",
                    error.message
                );
            }

            res.clearCookie("manageasy.sid", {
                httpOnly: true,
                secure: process.env.NODE_ENV === "production",
                sameSite: "lax",
                path: "/",
            });

            return res.status(statusCode).json(responseBody);
        });
    }

    try {
        // 2. Retrieve the account's current status from PostgreSQL.
        const result = await pool.query(
            `SELECT
                id,
                is_active,
                role,
                approval_status
             FROM users
             WHERE id = $1`,
            [req.session.userId]
        );

        const user = result.rows[0];

        // 3. Reject missing or deactivated accounts.
        if (!user || !user.is_active) {
            return destroySession(403, {
                message:
                    "Your account is inactive or no longer exists. Please contact the administrator.",
            });
        }

        // 4. Only landlords require administrator approval.
        if (user.role === "landlord") {

            if (user.approval_status === "pending") {
                return destroySession(403, {
                    code: "LANDLORD_APPROVAL_PENDING",
                    message:
                        "Your landlord account is awaiting administrator approval.",
                });
            }

            if (user.approval_status === "rejected") {
                return destroySession(403, {
                    code: "LANDLORD_APPROVAL_REJECTED",
                    message:
                        "Your landlord registration was not approved. Please contact the administrator.",
                });
            }

            if (user.approval_status !== "approved") {
                return destroySession(403, {
                    code: "LANDLORD_APPROVAL_REQUIRED",
                    message:
                        "Your landlord account has not been approved. Please contact the administrator.",
                });
            }
        }

        // 5. Account is active and, where required, approved.
        next();

    } catch (error) {
        console.error(
            "Authentication middleware error:",
            error.message
        );

        return res.status(500).json({
            message: "An internal server error occurred.",
        });
    }
}

module.exports = requireAuth;
