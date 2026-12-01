
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    recordPaymentSchema,
} = require("../validators/paymentValidators");

const {
    recordPayment,
    confirmPayment,
} = require("../services/paymentService");

const router = express.Router();

// POST /api/payments
// Tenant records a new pending payment.
router.post(
    "/",
    requireAuth,
    requireRole("tenant"),
    async (req, res) => {
        try {
            const validation = recordPaymentSchema.safeParse(req.body);

            if (!validation.success) {
                return res.status(400).json({
                    message: "Invalid payment information.",
                    errors: validation.error.issues,
                });
            }

            const payment = await recordPayment(
                validation.data,
                req.session.userId
            );

            return res.status(201).json({
                message: "Payment recorded successfully. Awaiting confirmation.",
                payment,
            });

        } catch (error) {
            if (
                error.code === "23505" &&
                error.constraint === "payments_payment_reference_key"
            ) {
                return res.status(409).json({
                    message: "This payment reference has already been used.",
                });
            }

            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error("Record payment route error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred while recording the payment.",
            });
        }
    }
);

// PATCH /api/payments/:paymentId/confirm
// Landlord or active property manager manually confirms a payment.
router.patch(
    "/:paymentId/confirm",
    requireAuth,
    requireRole("landlord", "property_manager"),
    async (req, res) => {
        try {
            const { paymentId } = req.params;

            const payment = await confirmPayment(
                paymentId,
                req.session.userId
            );

            return res.status(200).json({
                message: "Payment confirmed successfully.",
                payment,
            });

        } catch (error) {
            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error("Confirm payment route error:", error.message);

            return res.status(500).json({
                message: "An internal server error occurred while confirming the payment.",
            });
        }
    }
);

module.exports = router;
