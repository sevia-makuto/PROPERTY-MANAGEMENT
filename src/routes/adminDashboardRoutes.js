
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    getAdminDashboard,
} = require("../services/adminDashboardService");

const router = express.Router();

// Only authenticated Platform Admin accounts can access
// the global dashboard.
router.get(
    "/",
    requireAuth,
    requireRole("platform_admin"),
    async (req, res) => {
        try {
            const dashboard = await getAdminDashboard();

            return res.status(200).json({
                message: "Admin dashboard loaded successfully",
                dashboard,
            });

        } catch (error) {
            console.error(
                "Admin dashboard error:",
                error
            );

            return res.status(500).json({
                message: "Unable to load admin dashboard",
            });
        }
    }
);

module.exports = router;
