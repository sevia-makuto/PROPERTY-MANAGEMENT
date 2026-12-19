
const { Resend } = require("resend");

// ==========================================
// RESEND CONFIGURATION
// ==========================================

const resend = process.env.RESEND_API_KEY
    ? new Resend(process.env.RESEND_API_KEY)
    : null;

function checkEmailConfiguration() {
    if (!process.env.RESEND_API_KEY) {
        throw new Error("RESEND_API_KEY is missing from your .env file.");
    }

    if (!process.env.EMAIL_FROM) {
        throw new Error("EMAIL_FROM is missing from your .env file.");
    }

    if (!resend) {
        throw new Error("Resend email service is not initialized.");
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

// Reusable email sender.
async function sendEmail({ to, subject, html, text }) {
    checkEmailConfiguration();

    if (!to || !subject || !html || !text) {
        throw new Error("Recipient, subject, HTML and text are required.");
    }

    console.log("[EMAIL] Preparing email...");
    console.log("[EMAIL] Actual delivery recipient:", to);
    console.log("[EMAIL] Subject:", subject);

    try {
        const { data, error } = await resend.emails.send({
            from: process.env.EMAIL_FROM,
            to: [to],
            subject,
            html,
            text,
        });

        if (error) {
            console.error("[EMAIL ERROR] Resend rejected the request:", error);
            throw new Error(error.message || "Resend failed to send email.");
        }

        console.log("[EMAIL SUCCESS] Resend accepted the email.");
        console.log("[EMAIL] Resend ID:", data?.id || "Not provided");

        return data;

    } catch (error) {
        console.error("[EMAIL FAILURE]", error.message);
        throw error;
    }
}

// ==========================================
// DEVELOPMENT EMAIL REDIRECT
// ==========================================

function getDeliveryEmail(email) {
    const isDevelopment = process.env.NODE_ENV === "development";

    if (isDevelopment && process.env.DEV_EMAIL_REDIRECT_TO) {
        console.log("[EMAIL] Development email redirect enabled.");

        return process.env.DEV_EMAIL_REDIRECT_TO;
    }

    return email;
}

// ==========================================
// PASSWORD RESET EMAIL
// ==========================================

async function sendPasswordResetEmail(email, resetLink) {
    console.log("[PASSWORD RESET] Sending password reset email...");

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto;">
            <h2>Reset your Manageasy password</h2>

            <p>We received a request to reset your password.</p>

            <p>
                <a href="${escapeHtml(resetLink)}"
                   style="background: #123b35; color: white;
                   padding: 12px 20px; text-decoration: none;
                   border-radius: 5px;">
                    Reset Password
                </a>
            </p>

            <p>If you did not request this, you can ignore this email.</p>

            <p>This link may only be used once and expires according
            to the reset instructions.</p>

            <p>Manageasy Team</p>
        </div>
    `;

    const text = `
Reset your Manageasy password.

Use this link to reset your password:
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
// TENANT INVITATION EMAIL
// ==========================================

async function sendTenantInvitationEmail(email, invitationLink, propertyName) {
    console.log("[TENANT INVITATION] Preparing invitation email...");
    console.log("[TENANT INVITATION] Intended tenant:", email);

    const deliveryEmail = getDeliveryEmail(email);

    const safePropertyName = escapeHtml(
        propertyName || "your property"
    );

    const safeInvitationLink = escapeHtml(invitationLink);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px; margin: auto;
                    color: #333; line-height: 1.6;">

            <h2 style="color: #123b35;">Welcome to Manageasy</h2>

            <p>You have been invited to join
            <strong>${safePropertyName}</strong> as a tenant.</p>

            <p>Click the button below to accept your invitation
            and complete your account setup.</p>

            <p style="margin: 30px 0;">
                <a href="${safeInvitationLink}"
                   style="background: #123b35; color: white;
                   padding: 12px 22px; text-decoration: none;
                   border-radius: 5px; display: inline-block;">
                    Accept Invitation
                </a>
            </p>

            <p>If the button does not work, copy and paste this
            link into your browser:</p>

            <p>${safeInvitationLink}</p>

            <p>If you were not expecting this invitation,
            you can ignore this email.</p>

            <p>Regards,<br>Manageasy Team</p>
        </div>
    `;

    const text = `
Welcome to Manageasy!

You have been invited to join ${propertyName || "your property"} as a tenant.

Accept your invitation using this link:
${invitationLink}

If you were not expecting this invitation, ignore this email.

Manageasy Team
    `;

    return sendEmail({
        to: deliveryEmail,
        subject: "You have been invited to Manageasy",
        html,
        text,
    });
}

// ==========================================
// MANAGER INVITATION EMAIL
// ==========================================

async function sendManagerInvitationEmail(
    email,
    invitationLink,
    propertyName
) {
    console.log("[MANAGER INVITATION] Preparing invitation email...");
    console.log("[MANAGER INVITATION] Intended manager:", email);

    if (!email) {
        throw new Error("A manager email address is required.");
    }

    if (!invitationLink) {
        throw new Error("A manager invitation link is required.");
    }

    const deliveryEmail = getDeliveryEmail(email);

    const safePropertyName = escapeHtml(
        propertyName || "your property"
    );

    const safeInvitationLink = escapeHtml(invitationLink);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;
                    line-height: 1.6;">

            <div style="background: #123b35;
                        padding: 20px;
                        color: white;">

                <h2 style="margin: 0;">Manageasy</h2>
                <p style="margin: 5px 0 0;">
                    Property Management
                </p>
            </div>

            <div style="padding: 25px;">

                <h2 style="color: #123b35;">
                    Property Manager Invitation
                </h2>

                <p>Hello,</p>

                <p>
                    You have been invited to join
                    <strong>Manageasy</strong> as a property manager
                    for:
                </p>

                <p>
                    <strong>${safePropertyName}</strong>
                </p>

                <p>
                    Click the button below to review and accept
                    your invitation.
                </p>

                <p style="margin: 30px 0;">
                    <a href="${safeInvitationLink}"
                       style="background: #123b35;
                              color: white;
                              padding: 12px 22px;
                              text-decoration: none;
                              border-radius: 5px;
                              display: inline-block;">
                        Accept Manager Invitation
                    </a>
                </p>

                <p>
                    If the button does not work, copy and paste
                    this link into your browser:
                </p>

                <p>${safeInvitationLink}</p>

                <p>
                    If you were not expecting this invitation,
                    you can ignore this email.
                </p>

                <p>
                    Regards,<br>
                    Manageasy Team
                </p>

            </div>
        </div>
    `;

    const text = `
Manageasy Property Manager Invitation

Hello,

You have been invited to join Manageasy as a property manager
for ${propertyName || "a property"}.

Accept your invitation using this link:

${invitationLink}

If you were not expecting this invitation, ignore this email.

Manageasy Team
    `;

    return sendEmail({
        to: deliveryEmail,
        subject: "You have been invited to manage a property on Manageasy",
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
    console.log("[MAINTENANCE EMAIL] Preparing notification...");
    console.log("[MAINTENANCE EMAIL] Intended recipient:", email);

    if (!email) {
        throw new Error("A recipient email address is required.");
    }

    const deliveryEmail = getDeliveryEmail(email);

    const safeRecipientName = escapeHtml(
        recipientName || "there"
    );

    const safeTitle = escapeHtml(title);
    const safeMessage = escapeHtml(message);
    const safeRequestTitle = escapeHtml(requestTitle);
    const safePropertyName = escapeHtml(propertyName);

    const safeStatus = escapeHtml(
        status ? status.replace(/_/g, " ") : ""
    );

    // Only accept relative application paths for the action link.
    const safePath =
        typeof actionUrl === "string" &&
        actionUrl.startsWith("/") &&
        !actionUrl.startsWith("//")
            ? actionUrl
            : "/";

    const clientUrl = (
        process.env.CLIENT_URL || "http://localhost:5173"
    ).replace(/\/+$/, "");

    const actionLink = `${clientUrl}${safePath}`;

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;
                    line-height: 1.6;">

            <div style="background: #123b35;
                        padding: 20px;
                        color: white;">

                <h2 style="margin: 0;">Manageasy</h2>
                <p style="margin: 5px 0 0;">
                    Property Management Notifications
                </p>
            </div>

            <div style="padding: 25px;">

                <p>Hello ${safeRecipientName},</p>

                <h2 style="color: #123b35;">
                    ${safeTitle}
                </h2>

                <p>${safeMessage}</p>

                <div style="background: #f5f7f6;
                            padding: 15px;
                            border-radius: 8px;
                            margin: 20px 0;">

                    <p>
                        <strong>Maintenance request:</strong>
                        ${safeRequestTitle}
                    </p>

                    <p>
                        <strong>Property:</strong>
                        ${safePropertyName}
                    </p>

                    ${
                        safeStatus
                            ? `<p><strong>Status:</strong> ${safeStatus}</p>`
                            : ""
                    }

                </div>

                <p style="margin: 25px 0;">

                    <a href="${escapeHtml(actionLink)}"
                       style="background: #123b35;
                              color: white;
                              padding: 12px 22px;
                              text-decoration: none;
                              border-radius: 5px;
                              display: inline-block;">

                        View Maintenance Request

                    </a>

                </p>

                <p>
                    You can log in to your Manageasy account
                    to view more details.
                </p>

                <p>
                    Regards,<br>
                    Manageasy Team
                </p>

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

Regards,
Manageasy Team
    `;

    return sendEmail({
        to: deliveryEmail,
        subject: `Manageasy: ${title}`,
        html,
        text,
    });
}

// ==========================================
// PUBLIC ENQUIRY RESPONSE EMAIL
// ==========================================

async function sendPublicEnquiryResponseEmail({
    email,
    customerName,
    subject,
    message,
}) {
    if (!email || !subject || !message) {
        throw new Error(
            "Recipient email, subject and message are required."
        );
    }

    // Preserve the real customer email in the database.
    // Redirect actual delivery to your test inbox in development.
    const deliveryEmail = getDeliveryEmail(email);

    const safeCustomerName = escapeHtml(
        customerName || "there"
    );

    const safeSubject = escapeHtml(subject);
    const safeMessage = escapeHtml(message);

    const html = `
        <div style="font-family: Arial, sans-serif;
                    max-width: 600px;
                    margin: auto;
                    color: #333;
                    line-height: 1.6;">

            <div style="background: #123b35;
                        padding: 20px;
                        color: white;">

                <h2 style="margin: 0;">Manageasy</h2>

                <p style="margin: 5px 0 0;">
                    Customer Support
                </p>

            </div>

            <div style="padding: 25px;">

                <p>Hello ${safeCustomerName},</p>

                <h3 style="color: #123b35;">
                    ${safeSubject}
                </h3>

                <div style="white-space: pre-wrap;
                            line-height: 1.7;">${safeMessage}</div>

                <p style="margin-top: 30px;">
                    Thank you for contacting Manageasy.
                </p>

                <p>
                    Regards,<br>
                    Manageasy Support Team
                </p>

            </div>
        </div>
    `;

    const text = `
Hello ${customerName || "there"},

${subject}

${message}

Thank you for contacting Manageasy.

Regards,
Manageasy Support Team
    `;

    return sendEmail({
        to: deliveryEmail,
        subject,
        html,
        text,
    });
}


// ==========================================
// EXPORT FUNCTIONS
// ==========================================

module.exports = {
    sendPasswordResetEmail,
    sendTenantInvitationEmail,
    sendManagerInvitationEmail,
    sendMaintenanceNotificationEmail,
    sendPublicEnquiryResponseEmail,
};
