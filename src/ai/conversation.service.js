
const pool = require("../config/db");

const ALLOWED_MESSAGE_ROLES = [
    "system",
    "user",
    "assistant",
    "tool",
];

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

function validateUserId(userId) {
    if (!userId) {
        throw new Error("Authenticated user ID is required.");
    }
}

function validateConversationId(conversationId) {
    if (!conversationId) {
        throw new Error("Conversation ID is required.");
    }
}

function validateMessageRole(role) {
    if (!ALLOWED_MESSAGE_ROLES.includes(role)) {
        throw new Error("Invalid message role.");
    }
}

function normalizePagination(page, limit) {
    const normalizedPage = Math.max(1, Number(page) || 1);

    const normalizedLimit = Math.min(
        MAX_PAGE_SIZE,
        Math.max(1, Number(limit) || DEFAULT_PAGE_SIZE)
    );

    return {
        page: normalizedPage,
        limit: normalizedLimit,
        offset: (normalizedPage - 1) * normalizedLimit,
    };
}

/**
 * Create a new conversation for an authenticated user.
 */
async function createConversation(userId, title = "New conversation") {
    validateUserId(userId);

    const normalizedTitle =
        typeof title === "string" && title.trim()
            ? title.trim().slice(0, 150)
            : "New conversation";

    const result = await pool.query(
        `
        INSERT INTO ai_conversations (user_id, title)
        VALUES ($1, $2)
        RETURNING id, user_id, title, status, created_at,
                  updated_at, last_message_at
        `,
        [userId, normalizedTitle]
    );

    return result.rows[0];
}

/**
 * List conversations belonging only to the authenticated user.
 */
async function listConversations(userId, options = {}) {
    validateUserId(userId);

    const { page, limit, offset } = normalizePagination(
        options.page,
        options.limit
    );

    const [conversationsResult, countResult] = await Promise.all([
        pool.query(
            `
            SELECT
                c.id,
                c.title,
                c.status,
                c.created_at,
                c.updated_at,
                c.last_message_at,
                (
                    SELECT m.content
                    FROM ai_messages m
                    WHERE m.conversation_id = c.id
                      AND m.role IN ('user', 'assistant')
                    ORDER BY m.created_at DESC
                    LIMIT 1
                ) AS last_message
            FROM ai_conversations c
            WHERE c.user_id = $1
            ORDER BY
                c.last_message_at DESC NULLS LAST,
                c.updated_at DESC
            LIMIT $2 OFFSET $3
            `,
            [userId, limit, offset]
        ),

        pool.query(
            `
            SELECT COUNT(*)::integer AS total
            FROM ai_conversations
            WHERE user_id = $1
            `,
            [userId]
        ),
    ]);

    const total = countResult.rows[0].total;

    return {
        conversations: conversationsResult.rows,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
    };
}

/**
 * Retrieve one conversation.
 * Users cannot retrieve another user's conversation.
 */
async function getConversation(userId, conversationId) {
    validateUserId(userId);
    validateConversationId(conversationId);

    const result = await pool.query(
        `
        SELECT
            id,
            user_id,
            title,
            status,
            created_at,
            updated_at,
            last_message_at
        FROM ai_conversations
        WHERE id = $1
          AND user_id = $2
        LIMIT 1
        `,
        [conversationId, userId]
    );

    return result.rows[0] || null;
}

/**
 * Retrieve messages belonging to a conversation.
 * Ownership is checked through the conversation table.
 */
async function getMessages(userId, conversationId, options = {}) {
    validateUserId(userId);
    validateConversationId(conversationId);

    const { page, limit, offset } = normalizePagination(
        options.page,
        options.limit
    );

    const ownershipResult = await pool.query(
        `
        SELECT id
        FROM ai_conversations
        WHERE id = $1
          AND user_id = $2
        LIMIT 1
        `,
        [conversationId, userId]
    );

    if (ownershipResult.rows.length === 0) {
        return null;
    }

    const [messagesResult, countResult] = await Promise.all([
        pool.query(
            `
            SELECT
                id,
                conversation_id,
                role,
                content,
                tool_name,
                tool_call_id,
                metadata,
                created_at,
                token_input,
                token_output
            FROM ai_messages
            WHERE conversation_id = $1
            ORDER BY created_at ASC, id ASC
            LIMIT $2 OFFSET $3
            `,
            [conversationId, limit, offset]
        ),

        pool.query(
            `
            SELECT COUNT(*)::integer AS total
            FROM ai_messages
            WHERE conversation_id = $1
            `,
            [conversationId]
        ),
    ]);

    const total = countResult.rows[0].total;

    return {
        messages: messagesResult.rows,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
    };
}

/**
 * Save a message and update its conversation timestamp.
 * A user can only add messages to their own conversation.
 */
async function saveMessage(userId, conversationId, message) {
    validateUserId(userId);
    validateConversationId(conversationId);

    if (!message || typeof message !== "object") {
        throw new Error("A valid message object is required.");
    }

    validateMessageRole(message.role);

    if (
        message.content !== null &&
        message.content !== undefined &&
        typeof message.content !== "string"
    ) {
        throw new Error("Message content must be a string or null.");
    }

    if (
        message.toolName !== undefined &&
        message.toolName !== null &&
        typeof message.toolName !== "string"
    ) {
        throw new Error("Tool name must be a string.");
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const conversationResult = await client.query(
            `
            SELECT id
            FROM ai_conversations
            WHERE id = $1
              AND user_id = $2
            FOR UPDATE
            `,
            [conversationId, userId]
        );

        if (conversationResult.rows.length === 0) {
            throw new Error(
                "Conversation not found or access denied."
            );
        }

        const metadata =
            message.metadata &&
            typeof message.metadata === "object" &&
            !Array.isArray(message.metadata)
                ? message.metadata
                : {};

        const providerPayload =
            message.providerPayload &&
            typeof message.providerPayload === "object" &&
            !Array.isArray(message.providerPayload)
                ? message.providerPayload
                : {};

        const messageResult = await client.query(
            `
            INSERT INTO ai_messages (
                conversation_id,
                role,
                content,
                tool_name,
                tool_call_id,
                metadata,
                provider_payload,
                token_input,
                token_output
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING
                id,
                conversation_id,
                role,
                content,
                tool_name,
                tool_call_id,
                metadata,
                provider_payload,
                created_at,
                token_input,
                token_output
            `,
            [
                conversationId,
                message.role,
                message.content ?? null,
                message.toolName ?? null,
                message.toolCallId ?? null,
                JSON.stringify(metadata),
                JSON.stringify(providerPayload),
                message.tokenInput ?? null,
                message.tokenOutput ?? null,
            ]
        );

        await client.query(
            `
            UPDATE ai_conversations
            SET
                updated_at = NOW(),
                last_message_at = NOW()
            WHERE id = $1
              AND user_id = $2
            `,
            [conversationId, userId]
        );

        await client.query("COMMIT");

        return messageResult.rows[0];
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

module.exports = {
    createConversation,
    listConversations,
    getConversation,
    getMessages,
    saveMessage,
};
