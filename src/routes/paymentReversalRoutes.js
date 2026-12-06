
const express = require("express");
const { z } = require("zod");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    reversePaymentSchema,
} = require("../validators/paymentReversalValidators");

const {
    reversePayment,
} = require("../services/paymentReversalService");

const router = express.Router();

// POST /api/payment-reversals/:paymentId
// Only landlords can execute payment reversals.
router.post(
    "/:paymentId",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const { paymentId } = req.params;

            // Validate payment ID.
            const validPaymentId = z
                .string()
                .uuid("Invalid payment ID.")
                .safeParse(paymentId);

            if (!validPaymentId.success) {
                return res.status(400).json({
                    message: "Invalid payment ID.",
                });
            }

            // Validate request body.
            const validation = reversePaymentSchema.safeParse(
                req.body
            );

            if (!validation.success) {
                return res.status(400).json({
                    message: "Validation failed.",
                    errors: validation.error.issues.map((issue) => ({
                        field: issue.path.join("."),
                        message: issue.message,
                    })),
                });
            }

            const {
                amount,
                reason,
                external_reference,
            } = validation.data;

            const result = await reversePayment({
                paymentId,
                userId: req.session.userId,
                amount,
                reason,
                externalReference: external_reference ?? null,
            });

            return res.status(200).json(result);
        } catch (error) {
            console.error("Payment reversal error:", error);

            return res.status(error.statusCode || 500).json({
                message:
                    error.statusCode
                        ? error.message
                        : "An unexpected error occurred while reversing the payment.",
            });
        }
    }
);

module.exports = router;
