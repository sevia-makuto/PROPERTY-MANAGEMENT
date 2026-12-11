
require("dotenv").config();

const {
    sendLandlordInvitationEmail,
} = require("./src/utils/emailService");

async function testEmail() {
    try {
        const result = await sendLandlordInvitationEmail(
            "robainambuye12@gmail.com",
            "http://localhost:5173/test-email"
        );

        console.log("EMAIL TEST SUCCESSFUL");
        console.log("Message ID:", result.messageId);
    } catch (error) {
        console.error("EMAIL TEST FAILED:", error.message);
    }
}

testEmail();
