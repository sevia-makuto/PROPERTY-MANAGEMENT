
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    getSubscriptionPlans,
    getLandlordSubscription,
} = require("../services/subscriptionService");

const {
    createSubscriptionSelection,
} = require("../services/subscriptionSelectionService");

const {
    initiateSubscriptionMpesaPayment,
} = require("../services/subscriptionMpesaService");

const router = express.Router();

/**
 * GET /api/subscriptions/plans
 *
 * Public endpoint.
 */
router.get("/plans", async (req, res) => {
    try {
        const plans = await getSubscriptionPlans();

        return res.status(200).json({
            message: "Subscription plans retrieved successfully.",
            data: plans,
        });

    } catch (error) {
        console.error("Subscription plans error:", error);

        return res.status(error.statusCode || 500).json({
            message: error.statusCode
                ? error.message
                : "Unable to retrieve subscription plans.",
        });
    }
});

/**
 * GET /api/subscriptions/me
 *
 * Authenticated landlord endpoint.
 */
router.get(
    "/me",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const subscription = await getLandlordSubscription(
                req.session.userId
            );

            return res.status(200).json({
                message:
                    "Landlord subscription retrieved successfully.",
                data: subscription,
            });

        } catch (error) {
            console.error(
                "Landlord subscription error:",
                error
            );

            return res.status(error.statusCode || 500).json({
                message: error.statusCode
                    ? error.message
                    : "Unable to retrieve landlord subscription.",
            });
        }
    }
);

/**
 * POST /api/subscriptions/select
 *
 * Creates a pending subscription and unpaid invoice.
 * Does not activate the subscription.
 */
router.post(
    "/select",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const { plan_id, billing_cycle } = req.body;

            if (
                typeof plan_id !== "string" ||
                !["monthly", "annual"].includes(billing_cycle)
            ) {
                return res.status(400).json({
                    code: "INVALID_SUBSCRIPTION_SELECTION",
                    message:
                        "Provide a valid plan_id and billing_cycle (monthly or annual).",
                });
            }

            const result = await createSubscriptionSelection({
                userId: req.session.userId,
                planId: plan_id,
                billingCycle: billing_cycle,
            });

            return res.status(201).json({
                message:
                    "Subscription plan selected successfully. Complete payment to activate your subscription.",
                data: result,
            });

        } catch (error) {
            console.error(
                "Subscription selection error:",
                error
            );

            return res.status(error.statusCode || 500).json({
                code: error.code || "SUBSCRIPTION_SELECTION_FAILED",
                message: error.statusCode
                    ? error.message
                    : "Unable to select subscription plan.",
            });
        }
    }
);

/**
 * POST /api/subscriptions/mpesa/stk-push
 *
 * Initiates an M-Pesa STK Push for a subscription invoice.
 */
router.post(
    "/mpesa/stk-push",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const { invoice_id, phone_number } = req.body;

            if (
                typeof invoice_id !== "string" ||
                typeof phone_number !== "string"
            ) {
                return res.status(400).json({
                    code: "INVALID_MPESA_REQUEST",
                    message:
                        "Provide a valid invoice_id and phone_number.",
                });
            }

            const result =
                await initiateSubscriptionMpesaPayment({
                    userId: req.session.userId,
                    invoiceId: invoice_id,
                    phoneNumber: phone_number,
                });

            return res.status(200).json({
                message:
                    "M-Pesa payment request initiated. Check your phone and enter your M-Pesa PIN.",
                data: result,
            });

        } catch (error) {
            console.error(
                "Subscription M-Pesa initiation error:",
                error
            );

            return res.status(error.statusCode || 500).json({
                code: error.code || "SUBSCRIPTION_MPESA_FAILED",
                message: error.statusCode
                    ? error.message
                    : "Unable to initiate subscription payment.",
                ...(error.paymentId
                    ? { payment_id: error.paymentId }
                    : {}),
            });
        }
    }
);

module.exports = router;
