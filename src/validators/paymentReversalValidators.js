
const { z } = require("zod");

const reversePaymentSchema = z.object({
    amount: z
        .number()
        .positive("Reversal amount must be greater than zero.")
        .finite("Reversal amount must be a valid number."),

    reason: z
        .string()
        .trim()
        .min(1, "A reversal reason is required.")
        .max(1000, "Reversal reason cannot exceed 1000 characters."),

    external_reference: z
        .string()
        .trim()
        .max(150, "External reference cannot exceed 150 characters.")
        .optional()
        .nullable(),
}).strict();

module.exports = {
    reversePaymentSchema,
};
