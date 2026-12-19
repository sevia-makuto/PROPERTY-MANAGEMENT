
const requireApprovedLandlord = require("./requireApprovedLandlord");

function requireRole(...allowedRoles) {
    return (req, res, next) => {
        if (!req.session || !req.session.userId) {
            return res.status(401).json({
                message: "Authentication required",
            });
        }

        if (!allowedRoles.includes(req.session.role)) {
            return res.status(403).json({
                message: "You do not have permission to access this resource",
            });
        }

        // Landlords must be approved before accessing
        // routes that permit the landlord role.
        if (
            req.session.role === "landlord" &&
            allowedRoles.includes("landlord")
        ) {
            return requireApprovedLandlord(req, res, next);
        }

        return next();
    };
}

module.exports = requireRole;
