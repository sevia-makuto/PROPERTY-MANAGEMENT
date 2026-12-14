
const crypto = require("crypto");

const ollama = require("./ollama.service");
const conversationService = require("./conversation.service");

const {
    getAuthenticatedUserContext,
    buildContextInstructions,
} = require("./context.service");

const {
    buildSystemInstructions,
} = require("./ai.instructions");

const {
    getAvailableTools,
} = require("./toolRegistry");

const {
    executeTool,
} = require("./toolExecutor");

const MAX_TOOL_ROUNDS = 3;
const MAX_TOOL_CALLS = 5;
const MAX_HISTORY_MESSAGES = 30;

const UNSAFE_RESPONSE_MESSAGE =
    "I couldn't generate a safe response to your request.";

// ======================================================
// VALIDATE USER MESSAGE
// ======================================================

function validateMessage(message) {
    if (typeof message !== "string" || !message.trim()) {
        throw new Error("A valid message is required.");
    }

    if (message.length > 10000) {
        throw new Error("Message exceeds the maximum allowed length.");
    }
}

// ======================================================
// NORMALIZE TOOL ARGUMENTS
// ======================================================

function normalizeToolArguments(value) {
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            throw new Error("Tool arguments contain invalid JSON.");
        }
    }

    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        throw new Error("Tool arguments must be a JSON object.");
    }

    return value;
}

// ======================================================
// VALIDATE MODEL OUTPUT
// ======================================================

function getSafeUserFacingAnswer(content) {
    if (typeof content !== "string" || !content.trim()) {
        return UNSAFE_RESPONSE_MESSAGE;
    }

    const answer = content.trim();

    const reasoningTags =
        /<\/?think>|<\/?analysis>|<\/?reasoning>/i;

    const internalReasoningPatterns = [
        /^\s*(okay,?\s*)?the user wants\b/im,
        /^\s*the user is asking\b/im,
        /^\s*let me think\b/im,
        /^\s*let me reason\b/im,
        /^\s*i need to check\b/im,
        /^\s*i should\b/im,
        /^\s*the backend says\b/im,
        /^\s*the system says\b/im,
        /^\s*since the user\b/im,
        /^\s*my instructions say\b/im,
        /^\s*first,?\s*i need to\b/im,
    ];

    const containsInternalUuid =
        /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(answer);

    const containsInternalReasoning =
        internalReasoningPatterns.some((pattern) =>
            pattern.test(answer)
        );

    if (
        reasoningTags.test(answer) ||
        containsInternalUuid ||
        containsInternalReasoning
    ) {
        console.warn(
            "Manageasy AI response rejected by output safety validation."
        );

        return UNSAFE_RESPONSE_MESSAGE;
    }

    return answer;
}

// ======================================================
// CONVERT SAVED HISTORY INTO OLLAMA MESSAGE FORMAT
// ======================================================

function convertHistoryToOllamaMessages(messages) {
    const converted = [];

    for (const message of messages) {
        if (message.role === "user") {
            converted.push({
                role: "user",
                content: message.content || "",
            });

            continue;
        }

        if (message.role === "assistant") {
            const toolCalls = message.metadata?.toolCalls;

            const assistantMessage = {
                role: "assistant",
                content: message.content || "",
            };

            if (Array.isArray(toolCalls) && toolCalls.length > 0) {
                assistantMessage.tool_calls = toolCalls.map((call) => ({
                    function: {
                        name: call.name,
                        arguments: call.arguments,
                    },
                }));
            }

            converted.push(assistantMessage);

            continue;
        }

        if (message.role === "tool") {
            converted.push({
                role: "tool",
                tool_name: message.tool_name,
                content: message.content || "",
            });
        }
    }

    return converted;
}

// ======================================================
// LOAD RECENT CONVERSATION HISTORY
// ======================================================

async function loadRecentHistory(userId, conversationId) {
    let result = await conversationService.getMessages(
        userId,
        conversationId,
        {
            page: 1,
            limit: 100,
        }
    );

    if (!result) {
        throw new Error("Conversation not found or access denied.");
    }

    if (result.pagination.total > 100) {
        const lastPage = Math.ceil(
            result.pagination.total / 100
        );

        result = await conversationService.getMessages(
            userId,
            conversationId,
            {
                page: lastPage,
                limit: 100,
            }
        );
    }

    return result.messages
        .filter((message) =>
            ["user", "assistant", "tool"].includes(message.role)
        )
        .slice(-MAX_HISTORY_MESSAGES);
}

// ======================================================
// EXECUTE AND SAVE REQUESTED TOOLS
// ======================================================

async function processToolCalls({
    userId,
    conversationId,
    userContext,
    toolCalls,
}) {
    const toolMessages = [];

    for (const toolCall of toolCalls) {
        const toolName = toolCall.name;
        const toolCallId = toolCall.id;

        let executionResult;

        try {
            const argumentsValue = normalizeToolArguments(
                toolCall.arguments
            );

            executionResult = await executeTool({
                toolName,
                arguments: argumentsValue,
                userContext,
            });

        } catch (error) {
            console.error(
                `AI tool execution rejected (${toolName}):`,
                error.message
            );

            executionResult = {
                success: false,
                error: "This operation is unavailable or could not be completed.",
            };
        }

        const toolContent = JSON.stringify(executionResult);

        // Save the backend tool result.
        await conversationService.saveMessage(
            userId,
            conversationId,
            {
                role: "tool",
                content: toolContent,
                toolName,
                toolCallId,
                metadata: {
                    success: executionResult.success,
                },
            }
        );

        // Return the tool result to Ollama.
        toolMessages.push({
            role: "tool",
            tool_name: toolName,
            content: toolContent,
        });
    }

    return toolMessages;
}

// ======================================================
// SAVE A SAFE ASSISTANT RESPONSE
// ======================================================

async function saveAssistantResponse({
    userId,
    conversationId,
    content,
    response,
}) {
    const safeAnswer = getSafeUserFacingAnswer(content);

    const savedMessage = await conversationService.saveMessage(
        userId,
        conversationId,
        {
            role: "assistant",
            content: safeAnswer,
            providerPayload: {
                model: response.model,
                done: response.done,
            },
            tokenInput: response.promptTokens,
            tokenOutput: response.responseTokens,
        }
    );

    return {
        success: true,
        conversationId,
        message: savedMessage,
    };
}

// ======================================================
// MAIN AI CONVERSATION FUNCTION
// ======================================================

async function sendMessage({
    userId,
    conversationId,
    message,
}) {
    if (!userId) {
        throw new Error("Authenticated user ID is required.");
    }

    if (!conversationId) {
        throw new Error("Conversation ID is required.");
    }

    validateMessage(message);

    // 1. Verify conversation ownership and status.
    const conversation = await conversationService.getConversation(
        userId,
        conversationId
    );

    if (!conversation) {
        throw new Error("Conversation not found or access denied.");
    }

    if (conversation.status !== "active") {
        throw new Error("This conversation is not active.");
    }

    // 2. Retrieve authenticated identity and role from PostgreSQL.
    const userContext = await getAuthenticatedUserContext(userId);

    // 3. Save the user's message.
    await conversationService.saveMessage(
        userId,
        conversationId,
        {
            role: "user",
            content: message.trim(),
        }
    );

    // 4. Retrieve conversation history.
    const history = await loadRecentHistory(
        userId,
        conversationId
    );

    // 5. Prepare role-specific tools and instructions.
    const availableTools = getAvailableTools(userContext.role);

    const contextInstructions = buildContextInstructions(
        userContext
    );

    const systemInstructions = buildSystemInstructions({
        role: userContext.role,
        availableTools,
        additionalContext: contextInstructions,
    });

    const ollamaMessages = [
        {
            role: "system",
            content: systemInstructions,
        },
        ...convertHistoryToOllamaMessages(history),
    ];

    let totalToolCalls = 0;

    // 6. Ask Ollama to answer or request authorized tools.
    for (
        let round = 0;
        round < MAX_TOOL_ROUNDS;
        round++
    ) {
        const response = await ollama.chat(
            ollamaMessages,
            availableTools
        );

        const assistantMessage = response.message;

        if (
            !assistantMessage ||
            typeof assistantMessage !== "object"
        ) {
            throw new Error("Ollama returned an invalid response.");
        }

        const requestedTools = assistantMessage.tool_calls || [];

        if (!Array.isArray(requestedTools)) {
            throw new Error("Ollama returned invalid tool requests.");
        }

        // 7. No tool requested: save and return the answer.
        if (requestedTools.length === 0) {
            return await saveAssistantResponse({
                userId,
                conversationId,
                content: assistantMessage.content,
                response,
            });
        }

        // 8. Enforce tool-call limits.
        if (
            totalToolCalls + requestedTools.length >
            MAX_TOOL_CALLS
        ) {
            throw new Error("Maximum AI tool-call limit reached.");
        }

        totalToolCalls += requestedTools.length;

        // 9. Normalize and assign stable IDs to tool requests.
        const normalizedToolCalls = requestedTools.map((call) => {
            const name = call?.function?.name;

            if (typeof name !== "string" || !name.trim()) {
                throw new Error("Ollama returned an invalid tool name.");
            }

            return {
                id: crypto.randomUUID(),
                name,
                arguments: normalizeToolArguments(
                    call.function.arguments
                ),
            };
        });

        // 10. Save assistant tool-call metadata.
        // Empty content satisfies the PostgreSQL CHECK constraint.
        await conversationService.saveMessage(
            userId,
            conversationId,
            {
                role: "assistant",
                content: "",
                metadata: {
                    toolCalls: normalizedToolCalls,
                },
                providerPayload: {
                    model: response.model,
                    toolCalls: normalizedToolCalls,
                },
            }
        );

        // 11. Execute authorized tools securely.
        const toolMessages = await processToolCalls({
            userId,
            conversationId,
            userContext,
            toolCalls: normalizedToolCalls,
        });

        // 12. Send tool requests and results back to Ollama.
        ollamaMessages.push({
            role: "assistant",
            content: "",
            tool_calls: normalizedToolCalls.map((call) => ({
                function: {
                    name: call.name,
                    arguments: call.arguments,
                },
            })),
        });

        ollamaMessages.push(...toolMessages);
    }

    // 13. Request a final answer without allowing more tools.
    const finalResponse = await ollama.chat(
        ollamaMessages,
        []
    );

    // 14. Validate, save and return the final answer.
    return await saveAssistantResponse({
        userId,
        conversationId,
        content: finalResponse.message?.content,
        response: finalResponse,
    });
}

module.exports = {
    sendMessage,
};
