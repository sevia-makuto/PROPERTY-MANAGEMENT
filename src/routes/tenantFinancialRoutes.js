
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    getTenantFinancialSummary,
    getTenantRentCharges,
} = require("../services/tenantFinancialService");
const {
    getTenantPaymentHistory,
} = require("../services/tenantPaymentHistoryService");

const router = express.Router();

// GET /api/tenant/financial/summary
router.get(
    "/summary",
    requireAuth,
    requireRole("tenant"),
    async (req, res) => {
        try {
            const summary = await getTenantFinancialSummary(
                req.session.userId
            );

            return res.status(200).json({
                message: "Tenant financial summary retrieved successfully.",
                ...summary,
            });
        } catch (error) {
            console.error("Tenant financial summary error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve tenant financial summary.",
            });
        }
    }
);

// GET /api/tenant/financial/payments
router.get(
    "/payments",
    requireAuth,
    requireRole("tenant"),
    async (req, res) => {
        try {
            const history = await getTenantPaymentHistory(
                req.session.userId
            );

            return res.status(200).json({
                message: "Tenant payment history retrieved successfully.",
                ...history,
            });
        } catch (error) {
            console.error("Tenant payment history error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve tenant payment history.",
            });
        }
    }
);

// GET /api/tenant/financial/charges
router.get(
    "/charges",
    requireAuth,
    requireRole("tenant"),
    async (req, res) => {
        try {
            const charges = await getTenantRentCharges(
                req.session.userId
            );

            return res.status(200).json({
                message: "Tenant rent charges retrieved successfully.",
                ...charges,
            });
        } catch (error) {
            console.error("Tenant rent charges error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve tenant rent charges.",
            });
        }
    }
);


module.exports = router;
