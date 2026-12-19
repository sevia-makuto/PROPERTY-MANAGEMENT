
const pool = require("../config/db");

async function requireApprovedLandlord(req, res, next) {
    if (!req.session || !req.session.userId) {
        return res.status(401).json({
            message: "Authentication required",
        });
    }

    // This middleware only restricts landlord accounts.
    // Other roles continue to their existing authorization checks.
    if (req.session.role !== "landlord") {
        return next();
    }

    try {
        const result = await pool.query(
            `SELECT approval_status, rejection_reason
             FROM users
             WHERE id = $1
               AND role = 'landlord'
               AND is_active = TRUE`,
            [req.session.userId]
        );

        const landlord = result.rows[0];

        if (!landlord) {
            return res.status(403).json({
                message: "Landlord account is unavailable.",
            });
        }

        if (landlord.approval_status !== "approved") {
            return res.status(403).json({
                message:
                    landlord.approval_status === "rejected"
                        ? "Your landlord application was rejected. Please contact the administrator."
                        : "Your landlord account is awaiting administrator approval.",
                approval_status: landlord.approval_status,
                rejection_reason: landlord.rejection_reason,
            });
        }

        return next();

    } catch (error) {
        console.error(
            "Landlord approval middleware error:",
            error.message
        );

        return res.status(500).json({
            message: "Unable to verify landlord approval.",
        });
    }
}

module.exports = requireApprovedLandlord;
