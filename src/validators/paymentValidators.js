
const { z } = require("zod");

// Supported payment methods
const paymentMethods = [
    "cash",
    "bank_transfer",
    "card",
    "mpesa",
    "other",
];

// Schema for recording a new payment
const recordPaymentSchema = z.object({
    property_tenant_id: z
        .string()
        .uuid("Invalid property tenant association ID."),

    amount: z
        .number()
        .positive("Payment amount must be greater than zero.")
        .finite("Payment amount must be a valid number."),

    payment_method: z
        .enum(paymentMethods, {
            error: "Unsupported payment method.",
        }),

    payment_reference: z
        .string()
        .trim()
        .max(150, "Payment reference cannot exceed 150 characters.")
        .optional()
        .nullable(),
}).strict();

// Schema for reversing a confirmed payment
const reversePaymentSchema = z.object({
    amount: z
        .number()
        .positive("Reversal amount must be greater than zero.")
        .finite("Reversal amount must be a valid number."),

    reason: z
        .string()
        .trim()
        .min(1, "A reversal reason is required.")
        .max(500, "Reversal reason cannot exceed 500 characters."),

    externalReference: z
        .string()
        .trim()
        .max(150, "External reference cannot exceed 150 characters.")
        .optional()
        .nullable(),
}).strict();

module.exports = {
    recordPaymentSchema,
    reversePaymentSchema,
};
