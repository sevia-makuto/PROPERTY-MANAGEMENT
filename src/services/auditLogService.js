
const pool = require("../config/db");

/**
 * Record an important action performed by a user.
 *
 * @param {Object} auditData
 * @param {string|null} auditData.userId
 * @param {string} auditData.action
 * @param {string} auditData.entityType
 * @param {string|null} auditData.entityId
 * @param {Object|null} auditData.details
 * @param {Object} dbClient - PostgreSQL pool or transaction client
 */
async function createAuditLog(
    {
        userId = null,
        action,
        entityType,
        entityId = null,
        details = null,
    },
    dbClient = pool
) {
    if (!action || !entityType) {
        throw new Error("Audit action and entity type are required.");
    }

    const query = `
        INSERT INTO audit_logs (
            user_id,
            action,
            entity_type,
            entity_id,
            details
        )
        VALUES ($1, $2, $3, $4, $5)
        RETURNING
            id,
            user_id,
            action,
            entity_type,
            entity_id,
            details,
            created_at
    `;

    const values = [
        userId,
        action,
        entityType,
        entityId,
        details,
    ];

    const result = await dbClient.query(query, values);

    return result.rows[0];
}

module.exports = {
    createAuditLog,
};
