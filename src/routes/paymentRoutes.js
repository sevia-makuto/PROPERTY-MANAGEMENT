
const express = require("express");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

const {
    recordPaymentSchema,
    reversePaymentSchema,
} = require("../validators/paymentValidators");

const {
    mpesaStkPushSchema,
} = require("../validators/mpesaValidators");

const {
    recordPayment,
    confirmPayment,
} = require("../services/paymentService");

const {
    reversePayment,
} = require("../services/paymentReversalService");

const {
    initiateTenantMpesaPayment,
    getTenantMpesaTransactionStatus,
} = require("../services/mpesaInitiationService");

const {
    getTenantFinancialSummary,
} = require("../services/tenantFinancialService");

const {
    getLandlordPaymentSummary,
    getLandlordPayments,
} = require("../services/landlordPaymentService");

const router = express.Router();

// ==========================================
// TENANT FINANCIAL SUMMARY
// GET /api/payments/summary
// ==========================================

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
                summary,
            });

        } catch (error) {
            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error(
                "Tenant financial summary route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while retrieving the financial summary.",
            });
        }
    }
);

// ==========================================
// LANDLORD FINANCIAL SUMMARY
// GET /api/payments/landlord/summary
// ==========================================

router.get(
    "/landlord/summary",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const result = await getLandlordPaymentSummary(
                req.session.userId
            );

            return res.status(200).json({
                message: "Landlord financial summary retrieved successfully.",
                summary: result.summary,
            });

        } catch (error) {
            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error(
                "Landlord financial summary route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while retrieving the landlord financial summary.",
            });
        }
    }
);

// ==========================================
// LANDLORD PAYMENT HISTORY
// GET /api/payments/landlord
// ==========================================

router.get(
    "/landlord",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const filters = {
                propertyId: req.query.propertyId,
                status: req.query.status,
                paymentMethod: req.query.paymentMethod,
                search: req.query.search,
                fromDate: req.query.fromDate,
                toDate: req.query.toDate,
                page: req.query.page,
                limit: req.query.limit,
            };

            const result = await getLandlordPayments(
                req.session.userId,
                filters
            );

            return res.status(200).json({
                message: "Landlord payment history retrieved successfully.",
                ...result,
            });

        } catch (error) {
            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error(
                "Landlord payment history route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while retrieving landlord payment history.",
            });
        }
    }
);

// ==========================================
// RECORD TENANT PAYMENT
// POST /api/payments
// ==========================================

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

            console.error(
                "Record payment route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while recording the payment.",
            });
        }
    }
);

// ==========================================
// M-PESA STK PUSH
// POST /api/payments/mpesa/stk-push
// ==========================================

router.post(
    "/mpesa/stk-push",
    requireAuth,
    requireRole("tenant"),
    async (req, res) => {
        try {
            const validation = mpesaStkPushSchema.safeParse(req.body);

            if (!validation.success) {
                return res.status(400).json({
                    message: "Invalid M-Pesa payment information.",
                    errors: validation.error.issues,
                });
            }

            const result = await initiateTenantMpesaPayment(
                req.session.userId,
                validation.data
            );

            return res.status(202).json({
                message: "M-Pesa STK Push request processed successfully.",
                transaction: result,
            });

        } catch (error) {
            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error(
                "M-Pesa STK Push route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while initiating the M-Pesa payment.",
            });
        }
    }
);

// ==========================================
// M-PESA TRANSACTION STATUS
// GET /api/payments/mpesa/:transactionId/status
// ==========================================

router.get(
    "/mpesa/:transactionId/status",
    requireAuth,
    requireRole("tenant"),
    async (req, res) => {
        try {
            const result =
                await getTenantMpesaTransactionStatus(
                    req.session.userId,
                    req.params.transactionId
                );

            return res.status(200).json({
                message: "M-Pesa transaction status retrieved.",
                transaction: result,
            });

        } catch (error) {
            console.error(
                "M-Pesa status route error:",
                error.message
            );

            if (error.httpStatus) {
                console.error(
                    "Daraja HTTP status:",
                    error.httpStatus
                );
            }

            if (error.darajaResponse) {
                console.error(
                    "Daraja error response:",
                    JSON.stringify(
                        error.darajaResponse,
                        null,
                        2
                    )
                );
            }

            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            return res.status(502).json({
                message: "Unable to retrieve the M-Pesa transaction status. Please try again later.",
            });
        }
    }
);

// ==========================================
// REVERSE PAYMENT
// POST /api/payments/:paymentId/reverse
// ==========================================

router.post(
    "/:paymentId/reverse",
    requireAuth,
    requireRole("landlord"),
    async (req, res) => {
        try {
            const validation = reversePaymentSchema.safeParse(
                req.body
            );

            if (!validation.success) {
                return res.status(400).json({
                    message: "Invalid payment reversal information.",
                    errors: validation.error.issues,
                });
            }

            const result = await reversePayment({
                paymentId: req.params.paymentId,
                userId: req.session.userId,
                amount: validation.data.amount,
                reason: validation.data.reason,
                externalReference:
                    validation.data.externalReference || null,
            });

            return res.status(200).json({
                message: result.message,
                reversal: result.reversal,
                payment_status: result.payment_status,
                reconciliation: result.reconciliation,
            });

        } catch (error) {
            if (error.statusCode) {
                return res.status(error.statusCode).json({
                    message: error.message,
                });
            }

            console.error(
                "Payment reversal route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while reversing the payment.",
            });
        }
    }
);

// ==========================================
// CONFIRM PAYMENT
// PATCH /api/payments/:paymentId/confirm
// ==========================================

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

            console.error(
                "Confirm payment route error:",
                error.message
            );

            return res.status(500).json({
                message: "An internal server error occurred while confirming the payment.",
            });
        }
    }
);

module.exports = router;
