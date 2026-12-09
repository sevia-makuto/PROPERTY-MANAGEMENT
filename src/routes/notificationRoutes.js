
const express = require("express");
const { z } = require("zod");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const router = express.Router();

// Validate pagination query parameters
const paginationSchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
}).strict();

// ==========================================
// GET USER NOTIFICATIONS
// ==========================================

router.get("/", requireAuth, async (req, res) => {
    const validation = paginationSchema.safeParse(req.query);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid pagination parameters",
            errors: validation.error.issues,
        });
    }

    const { limit, offset } = validation.data;

    try {
        const result = await pool.query(
            `SELECT
                id,
                title,
                message,
                notification_type,
                entity_type,
                entity_id,
                action_url,
                is_read,
                created_at,
                read_at
             FROM notifications
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT $2 OFFSET $3`,
            [req.session.userId, limit, offset]
        );

        return res.status(200).json({
            message: "Notifications retrieved successfully",
            notifications: result.rows,
            pagination: {
                limit,
                offset,
                count: result.rows.length,
            },
        });

    } catch (error) {
        console.error("Get notifications error:", error.message);

        return res.status(500).json({
            message: "Failed to retrieve notifications",
        });
    }
});

// ==========================================
// GET UNREAD NOTIFICATION COUNT
// ==========================================

router.get("/unread-count", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT COUNT(*)::integer AS unread_count
             FROM notifications
             WHERE user_id = $1
             AND is_read = FALSE`,
            [req.session.userId]
        );

        return res.status(200).json({
            unread_count: result.rows[0].unread_count,
        });

    } catch (error) {
        console.error("Unread notification count error:", error.message);

        return res.status(500).json({
            message: "Failed to retrieve unread notification count",
        });
    }
});

// ==========================================
// MARK ONE NOTIFICATION AS READ
// ==========================================

router.patch("/:id/read", requireAuth, async (req, res) => {
    const idSchema = z.string().uuid();

    const validation = idSchema.safeParse(req.params.id);

    if (!validation.success) {
        return res.status(400).json({
            message: "Invalid notification ID",
        });
    }

    try {
        const result = await pool.query(
            `UPDATE notifications
             SET is_read = TRUE,
                 read_at = COALESCE(read_at, NOW())
             WHERE id = $1
             AND user_id = $2
             RETURNING id, is_read, read_at`,
            [validation.data, req.session.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                message: "Notification not found",
            });
        }

        return res.status(200).json({
            message: "Notification marked as read",
            notification: result.rows[0],
        });

    } catch (error) {
        console.error("Mark notification as read error:", error.message);

        return res.status(500).json({
            message: "Failed to mark notification as read",
        });
    }
});

// ==========================================
// MARK ALL NOTIFICATIONS AS READ
// ==========================================

router.patch("/read-all", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `UPDATE notifications
             SET is_read = TRUE,
                 read_at = COALESCE(read_at, NOW())
             WHERE user_id = $1
             AND is_read = FALSE
             RETURNING id`,
            [req.session.userId]
        );

        return res.status(200).json({
            message: "All notifications marked as read",
            updated_count: result.rowCount,
        });

    } catch (error) {
        console.error("Mark all notifications as read error:", error.message);

        return res.status(500).json({
            message: "Failed to mark notifications as read",
        });
    }
});

module.exports = router;
