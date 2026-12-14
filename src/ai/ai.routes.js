
const express = require("express");

const router = express.Router();

const requireAuth = require("../middleware/requireAuth");

const {
    createConversation,
    listConversations,
    getConversation,
    getMessages,
    sendMessage,
} = require("./ai.controller");

// All AI routes require an authenticated, active account.
router.use(requireAuth);

// Create a new conversation.
router.post("/conversations", createConversation);

// List the authenticated user's conversations.
router.get("/conversations", listConversations);

// Retrieve one conversation.
router.get("/conversations/:conversationId", getConversation);

// Retrieve messages in a conversation.
router.get(
    "/conversations/:conversationId/messages",
    getMessages
);

// Send a message to Manageasy AI.
router.post(
    "/conversations/:conversationId/messages",
    sendMessage
);

module.exports = router;
