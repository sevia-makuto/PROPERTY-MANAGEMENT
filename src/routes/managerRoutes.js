
const express = require("express");
const requireRole = require("../middleware/requireRole");

const {
    getManagerProperties,
    getManagerDashboardStats,
    getManagerRecentPayments,
    getManagerRecentActivities
} = require("../services/managerService");

const router = express.Router();

// All routes in this file are restricted to authenticated property managers.
router.use(requireRole("property_manager"));

// GET /api/manager/dashboard
// Returns the information needed by the manager dashboard.
router.get("/dashboard", async (req, res) => {
    try {
        const managerUserId = req.session.userId;

        const [
            properties,
            stats,
            recentPayments,
            recentActivities
        ] = await Promise.all([
            getManagerProperties(managerUserId),
            getManagerDashboardStats(managerUserId),
            getManagerRecentPayments(managerUserId, 5),
            getManagerRecentActivities(managerUserId, 5)
        ]);

        return res.status(200).json({
            message: "Manager dashboard retrieved successfully",
            data: {
                properties,
                stats,
                recentPayments,
                recentActivities
            }
        });
    } catch (error) {
        console.error("Manager dashboard error:", error);

        return res.status(500).json({
            message: "Failed to retrieve manager dashboard"
        });
    }
});

module.exports = router;
