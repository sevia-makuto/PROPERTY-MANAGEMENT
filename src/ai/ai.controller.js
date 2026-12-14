
const conversationService = require("./conversation.service");

const aiService = require("./ai.service");

// ======================================================
// CREATE A NEW CONVERSATION
// ======================================================

async function createConversation(req, res) {
    try {
        const userId = req.session.userId;

        const { title } = req.body || {};

        const conversation = await conversationService.createConversation(
            userId,
            title
        );

        return res.status(201).json({
            success: true,
            message: "Conversation created successfully.",
            data: conversation,
        });

    } catch (error) {
        console.error("Create AI conversation error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not create conversation.",
        });
    }
}

// ======================================================
// LIST USER CONVERSATIONS
// ======================================================

async function listConversations(req, res) {
    try {
        const userId = req.session.userId;

        const result = await conversationService.listConversations(
            userId,
            {
                page: req.query.page,
                limit: req.query.limit,
            }
        );

        return res.status(200).json({
            success: true,
            data: result.conversations,
            pagination: result.pagination,
        });

    } catch (error) {
        console.error("List AI conversations error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not retrieve conversations.",
        });
    }
}

// ======================================================
// GET ONE CONVERSATION
// ======================================================

async function getConversation(req, res) {
    try {
        const userId = req.session.userId;
        const { conversationId } = req.params;

        const conversation = await conversationService.getConversation(
            userId,
            conversationId
        );

        if (!conversation) {
            return res.status(404).json({
                success: false,
                message: "Conversation not found.",
            });
        }

        return res.status(200).json({
            success: true,
            data: conversation,
        });

    } catch (error) {
        console.error("Get AI conversation error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not retrieve conversation.",
        });
    }
}

// ======================================================
// GET CONVERSATION MESSAGES
// ======================================================

async function getMessages(req, res) {
    try {
        const userId = req.session.userId;
        const { conversationId } = req.params;

        const result = await conversationService.getMessages(
            userId,
            conversationId,
            {
                page: req.query.page,
                limit: req.query.limit,
            }
        );

        if (!result) {
            return res.status(404).json({
                success: false,
                message: "Conversation not found.",
            });
        }

        return res.status(200).json({
            success: true,
            data: result.messages,
            pagination: result.pagination,
        });

    } catch (error) {
        console.error("Get AI messages error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not retrieve conversation messages.",
        });
    }
}

// ======================================================
// SEND MESSAGE TO AI
// ======================================================

async function sendMessage(req, res) {
    try {
        const userId = req.session.userId;
        const { conversationId } = req.params;
        const { message } = req.body || {};

        if (
            typeof message !== "string" ||
            !message.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Please provide a message.",
            });
        }

        const result = await aiService.sendMessage({
            userId,
            conversationId,
            message,
        });

        return res.status(200).json({
            success: true,
            data: result,
        });

    } catch (error) {
        console.error("Manageasy AI message error:", error.message);

        if (
            error.message.includes("not found") ||
            error.message.includes("access denied")
        ) {
            return res.status(404).json({
                success: false,
                message: "Conversation not found.",
            });
        }

        if (
            error.message.includes("not active")
        ) {
            return res.status(409).json({
                success: false,
                message: error.message,
            });
        }

        if (
            error.message.includes("required") ||
            error.message.includes("maximum length")
        ) {
            return res.status(400).json({
                success: false,
                message: error.message,
            });
        }

        if (
            error.message.includes("Ollama") ||
            error.message.includes("tool-call limit")
        ) {
            return res.status(503).json({
                success: false,
                message: "Manageasy AI is temporarily unavailable. Please try again.",
            });
        }

        return res.status(500).json({
            success: false,
            message: "An error occurred while processing your message.",
        });
    }
}

module.exports = {
    createConversation,
    listConversations,
    getConversation,
    getMessages,
    sendMessage,
};
