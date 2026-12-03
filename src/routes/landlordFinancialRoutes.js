
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    getLandlordFinancialSummary,
} = require("../services/landlordFinancialService");

const {
    getLandlordPaymentHistory,
} = require("../services/landlordPaymentHistoryService");

const {
    getLandlordRentCollection,
} = require("../services/landlordRentCollectionService");

const router = express.Router();

// GET /api/landlord/financial/summary
router.get(
    "/summary",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const summary = await getLandlordFinancialSummary(
                req.session.userId
            );

            return res.status(200).json({
                message: "Landlord financial summary retrieved successfully.",
                ...summary,
            });
        } catch (error) {
            console.error("Landlord financial summary error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve landlord financial summary.",
            });
        }
    }
);

// GET /api/landlord/financial/payments
router.get(
    "/payments",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const history = await getLandlordPaymentHistory(
                req.session.userId
            );

            return res.status(200).json({
                message: "Landlord payment history retrieved successfully.",
                ...history,
            });
        } catch (error) {
            console.error("Landlord payment history error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve landlord payment history.",
            });
        }
    }
);

// GET /api/landlord/financial/rent-collection
router.get(
    "/rent-collection",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const collection = await getLandlordRentCollection(
                req.session.userId
            );

            return res.status(200).json({
                message: "Landlord rent collection retrieved successfully.",
                ...collection,
            });
        } catch (error) {
            console.error("Landlord rent collection error:", error);

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve landlord rent collection.",
            });
        }
    }
);

module.exports = router;
