
const { generateResponse } = require("./openai.service");

async function testOpenAI() {
    try {
        console.log("Testing Manageasy AI connection...");

        const result = await generateResponse(
            "Introduce yourself as the Manageasy virtual assistant."
        );

        console.log("\nAI RESPONSE:");
        console.log(result.text);

        console.log("\nRESPONSE ID:");
        console.log(result.responseId);

        console.log("\nTOKEN USAGE:");
        console.log(result.usage);

        console.log("\nOpenAI connection successful.");

    } catch (error) {
        console.error("\nAI TEST FAILED:");
        console.error(error.message);

        process.exitCode = 1;
    }
}

testOpenAI();
