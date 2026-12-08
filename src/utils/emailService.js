
const { Resend } = require("resend");

if (!process.env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is missing from environment variables");
}

if (!process.env.EMAIL_FROM) {
    throw new Error("EMAIL_FROM is missing from environment variables");
}

const resend = new Resend(process.env.RESEND_API_KEY);

async function sendPasswordResetEmail(email, resetLink) {
    const { data, error } = await resend.emails.send({
        from: process.env.EMAIL_FROM,
        to: [email],
        subject: "Reset your Manageasy password",

        html: `
            <div style="font-family: Arial, sans-serif; line-height: 1.6;">
                <h2>Password Reset Request</h2>

                <p>We received a request to reset your Manageasy password.</p>

                <p>
                    <a href="${resetLink}"
                       style="background: #2563eb; color: white;
                              padding: 12px 20px; text-decoration: none;
                              border-radius: 5px;">
                        Reset Password
                    </a>
                </p>

                <p>This link expires in 15 minutes.</p>

                <p>If you did not request this reset, you can ignore this email.</p>

                <p>Manageasy Support</p>
            </div>
        `,

        text: `
            We received a request to reset your Manageasy password.

            Open this link to reset your password:
            ${resetLink}

            This link expires in 15 minutes.

            If you did not request this reset, ignore this email.
        `,
    });

    if (error) {
        console.error("Password reset email failed:", error.message);
        throw new Error("Unable to send password reset email");
    }

    return data;
}

module.exports = {
    sendPasswordResetEmail,
};
