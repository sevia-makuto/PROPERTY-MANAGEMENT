
const { z } = require("zod");

const mpesaStkPushSchema = z.discriminatedUnion(
    "amount_mode",
    [
        z.object({
            property_tenant_id: z.string().uuid(
                "Invalid property tenant association ID."
            ),

            amount_mode: z.literal("balance"),

            phone_number: z.string()
                .trim()
                .regex(
                    /^(?:\+?254|0)[17]\d{8}$/,
                    "Enter a valid Kenyan phone number."
                )
                .optional(),
        }).strict(),

        z.object({
            property_tenant_id: z.string().uuid(
                "Invalid property tenant association ID."
            ),

            amount_mode: z.literal("custom"),

            amount: z.number()
                .int("Payment amount must be a whole number.")
                .positive("Payment amount must be greater than zero.")
                .safe("Payment amount is too large."),

            phone_number: z.string()
                .trim()
                .regex(
                    /^(?:\+?254|0)[17]\d{8}$/,
                    "Enter a valid Kenyan phone number."
                )
                .optional(),
        }).strict(),
    ]
);

module.exports = {
    mpesaStkPushSchema,
};
