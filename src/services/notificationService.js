
const pool = require("../config/db");

const {
    sendMaintenanceNotificationEmail,
} = require("../utils/emailService");

// ==========================================
// CREATE IN-APP NOTIFICATION
// ==========================================

async function createNotification({
    userId,
    title,
    message,
    notificationType = "general",
    entityType = null,
    entityId = null,
    actionUrl = null,
}, client = pool) {

    if (!userId || !title || !message) {
        throw new Error(
            "userId, title and message are required to create a notification"
        );
    }

    const result = await client.query(
        `INSERT INTO notifications (
            user_id,
            title,
            message,
            notification_type,
            entity_type,
            entity_id,
            action_url
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING
            id,
            user_id,
            title,
            message,
            notification_type,
            entity_type,
            entity_id,
            action_url,
            is_read,
            created_at`,
        [
            userId,
            title,
            message,
            notificationType,
            entityType,
            entityId,
            actionUrl,
        ]
    );

    return result.rows[0];
}

// ==========================================
// SEND NOTIFICATION EMAIL
// ==========================================

async function sendNotificationEmail({
    userId,
    title,
    message,
    notificationType = "general",
    entityType = null,
    entityId = null,
    actionUrl = null,
    requestTitle = null,
    propertyName = null,
    status = null,
}) {
    try {
        if (!userId) {
            throw new Error("userId is required.");
        }

        // Retrieve the notification recipient.
        const userResult = await pool.query(
            `SELECT id, full_name, email
             FROM users
             WHERE id = $1
               AND is_active = TRUE`,
            [userId]
        );

        if (userResult.rows.length === 0) {
            console.warn(
                "[NOTIFICATION EMAIL] Active recipient not found:",
                userId
            );

            return null;
        }

        const recipient = userResult.rows[0];

        if (!recipient.email) {
            console.warn(
                "[NOTIFICATION EMAIL] Recipient has no email address:",
                userId
            );

            return null;
        }

        // Maintenance notifications use the maintenance email template.
        if (notificationType === "maintenance") {
            return await sendMaintenanceNotificationEmail({
                email: recipient.email,
                recipientName: recipient.full_name,
                title,
                message,
                requestTitle: requestTitle || title,
                propertyName: propertyName || "Manageasy property",
                status,
                actionUrl: actionUrl || "/",
            });
        }

        // Other notification types can be given their own email
        // templates as the application grows.
        console.log(
            "[NOTIFICATION EMAIL] No email template configured for:",
            notificationType
        );

        return null;

    } catch (error) {
        // Email failure must not undo a successful business operation.
        console.error(
            "[NOTIFICATION EMAIL FAILURE]",
            error.message
        );

        return null;
    }
}

module.exports = {
    createNotification,
    sendNotificationEmail,
};
