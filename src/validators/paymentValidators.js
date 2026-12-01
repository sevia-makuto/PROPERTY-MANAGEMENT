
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

module.exports = {
    recordPaymentSchema,
};
