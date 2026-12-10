
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const router = express.Router();

// ==========================================
// NOTIFICATION PREFERENCES VALIDATION
// ==========================================

const notificationPreferencesSchema = z.object({
    email_notifications: z.boolean(),
    rent_reminders: z.boolean(),
    payment_updates: z.boolean(),
    maintenance_updates: z.boolean(),
    lease_updates: z.boolean(),
    system_announcements: z.boolean(),
}).strict();

// ==========================================
// GET NOTIFICATION PREFERENCES
// ==========================================

router.get("/notifications", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `INSERT INTO notification_preferences (user_id)
             VALUES ($1)
             ON CONFLICT (user_id)
             DO NOTHING`,
            [req.session.userId]
        );

        const preferencesResult = await pool.query(
            `SELECT
                email_notifications,
                rent_reminders,
                payment_updates,
                maintenance_updates,
                lease_updates,
                system_announcements,
                updated_at
             FROM notification_preferences
             WHERE user_id = $1`,
            [req.session.userId]
        );

        return res.status(200).json({
            message: "Notification preferences retrieved successfully",
            preferences: preferencesResult.rows[0],
        });

    } catch (error) {
        console.error(
            "Get notification preferences error:",
            error.message
        );

        return res.status(500).json({
            message: "Failed to retrieve notification preferences",
        });
    }
});

// ==========================================
// UPDATE NOTIFICATION PREFERENCES
// ==========================================

router.put("/notifications", requireAuth, async (req, res) => {
    const validation = notificationPreferencesSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid notification preferences",
            errors: validation.error.issues,
        });
    }

    const {
        email_notifications,
        rent_reminders,
        payment_updates,
        maintenance_updates,
        lease_updates,
        system_announcements,
    } = validation.data;

    try {
        const result = await pool.query(
            `INSERT INTO notification_preferences (
                user_id,
                email_notifications,
                rent_reminders,
                payment_updates,
                maintenance_updates,
                lease_updates,
                system_announcements
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)

            ON CONFLICT (user_id)
            DO UPDATE SET
                email_notifications = EXCLUDED.email_notifications,
                rent_reminders = EXCLUDED.rent_reminders,
                payment_updates = EXCLUDED.payment_updates,
                maintenance_updates = EXCLUDED.maintenance_updates,
                lease_updates = EXCLUDED.lease_updates,
                system_announcements = EXCLUDED.system_announcements,
                updated_at = NOW()

            RETURNING
                email_notifications,
                rent_reminders,
                payment_updates,
                maintenance_updates,
                lease_updates,
                system_announcements,
                updated_at`,
            [
                req.session.userId,
                email_notifications,
                rent_reminders,
                payment_updates,
                maintenance_updates,
                lease_updates,
                system_announcements,
            ]
        );

        return res.status(200).json({
            message: "Notification preferences updated successfully",
            preferences: result.rows[0],
        });

    } catch (error) {
        console.error(
            "Update notification preferences error:",
            error.message
        );

        return res.status(500).json({
            message: "Failed to update notification preferences",
        });
    }
});

module.exports = router;
