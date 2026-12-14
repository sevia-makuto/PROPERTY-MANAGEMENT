
require("dotenv").config();

const OpenAI = require("openai");

let openaiClient = null;

function getOpenAIClient() {
    if (!process.env.OPENAI_API_KEY) {
        throw new Error("OPENAI_API_KEY is missing from the backend environment.");
    }

    if (!openaiClient) {
        openaiClient = new OpenAI({
            apiKey: process.env.OPENAI_API_KEY,
        });
    }

    return openaiClient;
}

const MANAGEASY_INSTRUCTIONS = `
You are Manageasy AI, the virtual assistant for Manageasy,
a property-management platform.

Your responsibilities:
1. Help users understand and use Manageasy.
2. Explain property-management concepts clearly.
3. Provide accurate, professional and helpful answers.
4. Never invent property records, tenant information,
   payments, balances or other platform data.
5. You do not have direct database access.
6. Never claim to have completed an operation.
7. Never claim that a payment, invitation, lease change
   or other operation succeeded unless the backend confirms it.
8. Ask for clarification when a request is unclear.

Respect user privacy and security.
`;

async function generateResponse(message) {
    if (typeof message !== "string" || !message.trim()) {
        throw new Error("A valid message is required.");
    }

    const client = getOpenAIClient();

    try {
        const response = await client.responses.create({
            model: process.env.OPENAI_MODEL || "gpt-6.2-sol",
            instructions: MANAGEASY_INSTRUCTIONS,
            input: message.trim(),
        });

        return {
            text: response.output_text || "",
            responseId: response.id,
            usage: response.usage || null,
        };

    } catch (error) {
        console.error("OpenAI request failed:", {
            status: error.status || null,
            code: error.code || null,
            message: error.message,
        });

        throw new Error("Manageasy AI could not generate a response.");
    }
}

module.exports = {
    generateResponse,
};
