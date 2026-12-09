
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    getLandlordDashboard,
} = require("../services/landlordDashboardService");

const router = express.Router();

// GET /api/landlord/dashboard
router.get(
    "/",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const dashboard = await getLandlordDashboard(
                req.session.userId
            );

            return res.status(200).json({
                message: "Landlord dashboard retrieved successfully.",
                data: dashboard,
            });

        } catch (error) {
            console.error("Landlord dashboard error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve landlord dashboard.",
            });
        }
    }
);

module.exports = router;
