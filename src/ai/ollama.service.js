
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_MODEL = "qwen3:4b";
const DEFAULT_TIMEOUT = 180000;

const OLLAMA_URL = (
    process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL
).replace(/\/+$/, "");

const OLLAMA_MODEL =
    process.env.OLLAMA_MODEL || DEFAULT_MODEL;

const OLLAMA_TIMEOUT = Number(
    process.env.OLLAMA_TIMEOUT || DEFAULT_TIMEOUT
);

async function chat(messages, tools = [], options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error("At least one chat message is required.");
    }

    if (!Array.isArray(tools)) {
        throw new Error("Tools must be provided as an array.");
    }

    const controller = new AbortController();

    const timeout = setTimeout(
        () => controller.abort(),
        OLLAMA_TIMEOUT
    );

    try {
        const requestBody = {
            model: OLLAMA_MODEL,
            messages,
            stream: false,
            think: false,
            keep_alive: "10m",
            options: {
                temperature: 0.2,
                num_ctx: 2048,
                num_predict: 256,
                ...options,
            },
        };

        if (tools.length > 0) {
            requestBody.tools = tools;
        }

        const response = await fetch(
            `${OLLAMA_URL}/api/chat`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                signal: controller.signal,
                body: JSON.stringify(requestBody),
            }
        );

        if (!response.ok) {
            const errorBody = await response.text();

            throw new Error(
                `Ollama request failed (${response.status}): ${errorBody}`
            );
        }

        const result = await response.json();

        if (
            !result.message ||
            typeof result.message !== "object"
        ) {
            throw new Error(
                "Ollama returned an invalid chat response."
            );
        }

        return {
            message: result.message,
            model: result.model || OLLAMA_MODEL,
            done: result.done,
            doneReason: result.done_reason || null,
            promptTokens: result.prompt_eval_count ?? null,
            responseTokens: result.eval_count ?? null,
        };

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error("Ollama request timed out.");
        }

        if (
            error.cause &&
            error.cause.code === "ECONNREFUSED"
        ) {
            throw new Error(
                "Cannot connect to Ollama. Make sure Ollama is running."
            );
        }

        throw error;

    } finally {
        clearTimeout(timeout);
    }
}

async function generateResponse(prompt, options = {}) {
    if (typeof prompt !== "string" || !prompt.trim()) {
        throw new Error("A valid prompt is required.");
    }

    const result = await chat(
        [
            {
                role: "user",
                content: prompt,
            },
        ],
        [],
        options
    );

    if (typeof result.message.content !== "string") {
        throw new Error(
            "Ollama returned an invalid text response."
        );
    }

    return {
        content: result.message.content,
        model: result.model,
        done: result.done,
        promptTokens: result.promptTokens,
        responseTokens: result.responseTokens,
    };
}

module.exports = {
    chat,
    generateResponse,
};
