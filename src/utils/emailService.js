
const nodemailer = require("nodemailer");

// ==========================================
// GMAIL SMTP CONFIGURATION
// ==========================================

const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
    },
});

function checkEmailConfiguration() {
    const requiredVariables = [
        "SMTP_HOST",
        "SMTP_USER",
        "SMTP_PASS",
        "EMAIL_FROM",
    ];

    for (const variable of requiredVariables) {
        if (!process.env[variable]) {
            throw new Error(
                `${variable} is missing from your .env file.`
            );
        }
    }

    if (
        !Number.isInteger(Number(process.env.SMTP_PORT || 587)) ||
        Number(process.env.SMTP_PORT || 587) <= 0
    ) {
        throw new Error("SMTP_PORT must be a valid port number.");
    }
}

// ==========================================
// HELPER FUNCTIONS
// ==========================================

function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    })[character]);
}

async function sendEmail({ to, subject, html, text }) {
    checkEmailConfiguration();

    if (!to || !subject || !html || !text) {
        throw new Error(
            "Recipient, subject, HTML and text are required."
        );
    }

    console.log("[EMAIL] Preparing Gmail SMTP email...");
    console.log("[EMAIL] Actual delivery recipient:", to);
    console.log("[EMAIL] Subject:", subject);

    try {
        const info = await transporter.sendMail({
            from: process.env.EMAIL_FROM,
            to,
            subject,
            html,
            text,
        });

        console.log("[EMAIL SUCCESS] Gmail SMTP accepted the email.");
        console.log("[EMAIL] Message ID:", info.messageId);
        console.log("[EMAIL] Accepted recipients:", info.accepted);

        if (!info.accepted || info.accepted.length === 0) {
            throw new Error("SMTP did not accept the recipient.");
        }

        return info;
    } catch (error) {
        console.error("[EMAIL FAILURE]", error.message);
        throw error;
    }
}

// ==========================================
// PASSWORD RESET EMAIL
// ==========================================

async function sendPasswordResetEmail(email, resetLink) {
    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px; margin: auto;">

            <h2>Reset your Manageasy password</h2>

            <p>
                We received a request to reset your password.
            </p>

            <p>
                <a href="${escapeHtml(resetLink)}"
                   style="background: #123b35;
                          color: white;
                          padding: 12px 20px;
                          text-decoration: none;
                          border-radius: 5px;">
                    Reset Password
                </a>
            </p>

            <p>
                If you did not request this, you can ignore this email.
            </p>

            <p>Manageasy Team</p>
        </div>
    `;

    const text = `
Reset your Manageasy password.

Use this link:
${resetLink}

If you did not request this, ignore this email.

Manageasy Team
    `;

    return sendEmail({
        to: email,
        subject: "Reset your Manageasy password",
        html,
        text,
    });
}

// ==========================================
// GENERIC EMAIL OTP VERIFICATION
// ==========================================

async function sendEmailOtp(email, otp, purpose = "email verification") {
    if (
        !email ||
        typeof otp !== "string" ||
        !/^\d{6}$/.test(otp)
    ) {
        throw new Error(
            "A valid email address and six-digit OTP are required."
        );
    }

    const safePurpose = escapeHtml(purpose);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;">

            <div style="background: #123b35;
                        padding: 20px;
                        color: white;">

                <h2>Manageasy</h2>
                <p>Email Verification</p>

            </div>

            <div style="padding: 25px;">

                <h2>Verify your email address</h2>

                <p>
                    Use the verification code below for
                    <strong>${safePurpose}</strong>.
                </p>

                <div style="background: #f5f7f6;
                            padding: 20px;
                            text-align: center;
                            margin: 20px 0;
                            border-radius: 8px;">

                    <h1 style="letter-spacing: 8px;
                               color: #123b35;
                               font-size: 32px;">
                        ${otp}
                    </h1>

                </div>

                <p>
                    This verification code expires in
                    <strong>5 minutes</strong>.
                </p>

                <p>
                    Never share this code with anyone.
                    Manageasy will never ask you to disclose it.
                </p>

                <p>
                    If you did not request this verification,
                    you can ignore this email.
                </p>

                <p>Regards,<br>Manageasy Team</p>

            </div>
        </div>
    `;

    const text = `
MANAGEASY EMAIL VERIFICATION

Purpose: ${purpose}

Your six-digit verification code is:

${otp}

This code expires in 5 minutes.

Never share this code with anyone.

If you did not request this verification, ignore this email.

Manageasy Team
    `;

    return sendEmail({
        to: email,
        subject: "Manageasy - Email Verification Code",
        html,
        text,
    });
}

// ==========================================
// BACKWARD-COMPATIBLE TENANT OTP EMAIL
// ==========================================

async function sendTenantOtpEmail(email, otp, propertyName) {
    return sendEmailOtp(
        email,
        otp,
        `tenant invitation for ${propertyName || "your property"}`
    );
}

// ==========================================
// TENANT INVITATION EMAIL
// ==========================================

async function sendTenantInvitationEmail(
    email,
    invitationLink,
    propertyName
) {
    const safePropertyName = escapeHtml(
        propertyName || "your property"
    );

    const safeLink = escapeHtml(invitationLink);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;">

            <h2 style="color: #123b35;">
                Welcome to Manageasy
            </h2>

            <p>
                You have been invited to join
                <strong>${safePropertyName}</strong>
                as a tenant.
            </p>

            <p>
                Accept your invitation and complete your account setup.
            </p>

            <p>
                <a href="${safeLink}"
                   style="background: #123b35;
                          color: white;
                          padding: 12px 22px;
                          text-decoration: none;
                          border-radius: 5px;">
                    Accept Invitation
                </a>
            </p>

            <p>
                If you were not expecting this invitation,
                ignore this email.
            </p>

            <p>Regards,<br>Manageasy Team</p>

        </div>
    `;

    const text = `
Welcome to Manageasy!

You have been invited to join ${propertyName || "your property"} as a tenant.

Accept your invitation:
${invitationLink}

Manageasy Team
    `;

    return sendEmail({
        to: email,
        subject: "You have been invited to Manageasy",
        html,
        text,
    });
}

// ==========================================
// PROPERTY MANAGER INVITATION EMAIL
// ==========================================

async function sendManagerInvitationEmail(
    email,
    invitationLink,
    propertyName
) {
    const safePropertyName = escapeHtml(
        propertyName || "your property"
    );

    const safeLink = escapeHtml(invitationLink);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;">

            <h2 style="color: #123b35;">
                Manageasy Property Manager Invitation
            </h2>

            <p>Hello,</p>

            <p>
                You have been invited to manage
                <strong>${safePropertyName}</strong>
                on Manageasy.
            </p>

            <p>
                Accept this invitation to access your
                property manager account.
            </p>

            <p>
                <a href="${safeLink}"
                   style="background: #123b35;
                          color: white;
                          padding: 12px 22px;
                          text-decoration: none;
                          border-radius: 5px;">
                    Accept Manager Invitation
                </a>
            </p>

            <p>This invitation expires after 24 hours.</p>

            <p>Regards,<br>Manageasy Team</p>

        </div>
    `;

    const text = `
Manageasy Property Manager Invitation

You have been invited to manage ${propertyName || "your property"}.

Accept this invitation:
${invitationLink}

This invitation expires after 24 hours.

Manageasy Team
    `;

    return sendEmail({
        to: email,
        subject: "Manageasy - Property Manager Invitation",
        html,
        text,
    });
}

// ==========================================
// MAINTENANCE NOTIFICATION EMAIL
// ==========================================

async function sendMaintenanceNotificationEmail({
    email,
    recipientName,
    title,
    message,
    requestTitle,
    propertyName,
    status,
    actionUrl,
}) {
    if (!email) {
        throw new Error("A recipient email address is required.");
    }

    const clientUrl = (
        process.env.CLIENT_URL || "http://localhost:5173"
    ).replace(/\/+$/, "");

    const safePath =
        typeof actionUrl === "string" &&
        actionUrl.startsWith("/") &&
        !actionUrl.startsWith("//")
            ? actionUrl
            : "/";

    const actionLink = `${clientUrl}${safePath}`;

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;">

            <div style="background: #123b35;
                        padding: 20px;
                        color: white;">

                <h2>Manageasy</h2>
                <p>Property Management Notifications</p>

            </div>

            <div style="padding: 25px;">

                <p>Hello ${escapeHtml(recipientName || "there")},</p>

                <h2>${escapeHtml(title)}</h2>

                <p>${escapeHtml(message)}</p>

                <div style="background: #f5f7f6;
                            padding: 15px;">

                    <p>
                        <strong>Maintenance request:</strong>
                        ${escapeHtml(requestTitle)}
                    </p>

                    <p>
                        <strong>Property:</strong>
                        ${escapeHtml(propertyName)}
                    </p>

                    <p>
                        <strong>Status:</strong>
                        ${escapeHtml(status || "Not specified")}
                    </p>

                </div>

                <p>
                    <a href="${escapeHtml(actionLink)}"
                       style="background: #123b35;
                              color: white;
                              padding: 12px 22px;
                              text-decoration: none;">
                        View Maintenance Request
                    </a>
                </p>

                <p>Regards,<br>Manageasy Team</p>

            </div>
        </div>
    `;

    const text = `
Manageasy Maintenance Notification

Hello ${recipientName || "there"},

${title}

${message}

Maintenance request: ${requestTitle}
Property: ${propertyName}
Status: ${status || "Not specified"}

View your maintenance request:
${actionLink}

Manageasy Team
    `;

    return sendEmail({
        to: email,
        subject: `Manageasy: ${title}`,
        html,
        text,
    });
}

// ==========================================
// LANDLORD INVITATION EMAIL
// ==========================================

async function sendLandlordInvitationEmail(email, invitationLink) {
    if (!email || !invitationLink) {
        throw new Error(
            "Landlord email and invitation link are required."
        );
    }

    const safeLink = escapeHtml(invitationLink);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;">

            <h2 style="color: #123b35;">
                Welcome to Manageasy
            </h2>

            <p>Hello,</p>

            <p>
                You have been invited by a Manageasy platform administrator
                to create a landlord account.
            </p>

            <p>
                Use the button below to complete your registration.
            </p>

            <p>
                <a href="${safeLink}"
                   style="background: #123b35;
                          color: white;
                          padding: 12px 22px;
                          text-decoration: none;
                          border-radius: 5px;">
                    Create Landlord Account
                </a>
            </p>

            <p>
                This invitation expires after 24 hours
                and can only be used once.
            </p>

            <p>
                If you were not expecting this invitation,
                ignore this email.
            </p>

            <p>Regards,<br>Manageasy Team</p>

        </div>
    `;

    const text = `
Welcome to Manageasy!

You have been invited to create a landlord account.

Complete your registration:
${invitationLink}

This invitation expires after 24 hours and can only be used once.

Manageasy Team
    `;

    return sendEmail({
        to: email,
        subject: "Manageasy - Landlord Account Invitation",
        html,
        text,
    });
}

// ==========================================
// EXPORT FUNCTIONS
// ==========================================

module.exports = {
    sendPasswordResetEmail,
    sendEmailOtp,
    sendTenantOtpEmail,
    sendTenantInvitationEmail,
    sendManagerInvitationEmail,
    sendMaintenanceNotificationEmail,
    sendLandlordInvitationEmail,
};
