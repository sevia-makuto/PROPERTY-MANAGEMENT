
const express = require("express");
const { z } = require("zod");
const pool = require("../config/db");

const router = express.Router();

// ==========================================
// PUBLIC ENQUIRY VALIDATION
// ==========================================

const enquirySchema = z.object({
    fullName: z.string()
        .trim()
        .min(2, "Full name must contain at least 2 characters.")
        .max(150, "Full name cannot exceed 150 characters."),

    email: z.string()
        .trim()
        .email("Please provide a valid email address.")
        .max(254, "Email address is too long.")
        .transform((value) => value.toLowerCase()),

    phone: z.union([
        z.string().trim().max(30, "Phone number is too long."),
        z.literal(""),
    ]).optional().transform((value) => value || null),

    category: z.enum([
        "general_enquiry",
        "product_information",
        "pricing",
        "business_partnership",
        "technical_support",
        "other",
    ]),

    subject: z.string()
        .trim()
        .min(2, "Subject must contain at least 2 characters.")
        .max(200, "Subject cannot exceed 200 characters."),

    message: z.string()
        .trim()
        .min(10, "Message must contain at least 10 characters.")
        .max(5000, "Message cannot exceed 5000 characters."),
});

// ==========================================
// SUBMIT PUBLIC ENQUIRY
// POST /api/public/enquiries
// ==========================================

router.post("/", async (req, res) => {
    try {
        const validation = enquirySchema.safeParse(req.body);

        if (!validation.success) {
            return res.status(400).json({
                message: "Please check the information you submitted.",
                errors: validation.error.issues.map((issue) => ({
                    field: issue.path.join("."),
                    message: issue.message,
                })),
            });
        }

        const {
            fullName,
            email,
            phone,
            category,
            subject,
            message,
        } = validation.data;

        const result = await pool.query(
            `
            INSERT INTO public_enquiries (
                full_name,
                email,
                phone,
                category,
                subject,
                message
            )
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, created_at
            `,
            [
                fullName,
                email,
                phone,
                category,
                subject,
                message,
            ]
        );

        return res.status(201).json({
            message: "Your enquiry has been submitted successfully. We will get back to you.",
            enquiry: {
                id: result.rows[0].id,
                submittedAt: result.rows[0].created_at,
            },
        });

    } catch (error) {
        console.error("Public enquiry submission failed:", error.message);

        return res.status(500).json({
            message: "We could not submit your enquiry. Please try again later.",
        });
    }
});

module.exports = router;
