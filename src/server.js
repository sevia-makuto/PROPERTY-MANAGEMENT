
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const pool = require("./config/db");
const cron = require("node-cron");
const helmet = require("helmet");

const {
    updateLeaseStatuses,
} = require("./services/leaseLifecycleService");
const {
    reconcileMpesaTransactions,
} = require("./services/mpesaReconciliationService");

const {
    reconcileSubscriptionMpesaPayments,
} = require("./services/subscriptionMpesaReconciliationService");

const sessionMiddleware = require("./config/session");

const {
    generateToken,
    csrfSynchronisedProtection,
} = require("./middleware/csrfProtection");

const {
    generalApiLimiter,
    publicEnquiryLimiter,
} = require("./middleware/rateLimiters");

const apiRequestLogger = require("./middleware/apiRequestLogger");

const authRoutes = require("./routes/authRoutes");
const requireRole = require("./middleware/requireRole");

const propertyRoutes = require("./routes/propertyRoutes");
const managerInvitationRoutes = require("./routes/managerInvitationRoutes");
const managerRoutes = require("./routes/managerRoutes");
const unitRoutes = require("./routes/unitRoutes");
const tenantInvitationRoutes = require("./routes/tenantInvitationRoutes");
const adminDashboardRoutes = require("./routes/adminDashboardRoutes");
const adminEnquiryRoutes =
    require("./routes/adminEnquiryRoutes");
const adminLandlordInvitationRoutes = require(
    "./routes/adminLandlordInvitationRoutes"
);
const landlordInvitationRoutes = require(
    "./routes/landlordInvitationRoutes"
);

const supportRoutes = require("./routes/supportRoutes");
const publicEnquiryRoutes = require("./routes/publicEnquiryRoutes");
const adminUserRoutes = require("./routes/adminUserRoutes");

const tenantRoutes = require("./routes/tenantRoutes");
const leaseRoutes = require("./routes/leaseRoutes");

const paymentRoutes = require("./routes/paymentRoutes");
const subscriptionRoutes = require("./routes/subscriptionRoutes");
const tenantFinancialRoutes = require("./routes/tenantFinancialRoutes");
const landlordFinancialRoutes = require("./routes/landlordFinancialRoutes");
const landlordDashboardRoutes = require("./routes/landlordDashboardRoutes");
const paymentReversalRoutes = require("./routes/paymentReversalRoutes");

const notificationRoutes = require("./routes/notificationRoutes");
const maintenanceRoutes = require("./routes/maintenanceRoutes");
const maintenanceExpenseRoutes = require(
    "./routes/maintenanceExpenseRoutes"
);
const maintenanceAttachmentRoutes = require(
    "./routes/maintenanceAttachmentRoutes"
);
const auditRoutes = require("./routes/auditRoutes");

const mpesaCallbackRoutes = require("./routes/mpesaCallbackRoutes");

const settingsRoutes = require("./routes/settingsRoutes");


const knowledgeRoutes = require("./knowledge/knowledge.routes");

// Manageasy AI routes
const aiRoutes = require("./ai/ai.routes");

const app = express();
if (process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
}
// ==========================================
// SECURITY AND REQUEST LOGGING
// ==========================================

app.use(helmet());

app.use(apiRequestLogger);

// ==========================================
// CORS CONFIGURATION
// ==========================================

const FRONTEND_URL = process.env.FRONTEND_URL;

if (!FRONTEND_URL) {
    throw new Error("FRONTEND_URL is missing from .env");
}

app.use(
    cors({
        origin: FRONTEND_URL,
        credentials: true,
    })
);

// ==========================================
// REQUEST BODY PARSING
// ==========================================

app.use(express.json());

// ==========================================
// PUBLIC M-PESA CALLBACK
// ==========================================

app.use("/api/mpesa", mpesaCallbackRoutes);

// ==========================================
// GENERAL API RATE LIMITING
// ==========================================

app.use("/api", generalApiLimiter);

// ==========================================
// SESSION MIDDLEWARE
// ==========================================

app.use(sessionMiddleware);

// ==========================================
// CSRF TOKEN ENDPOINT
// ==========================================

app.get("/api/auth/csrf-token", (req, res) => {
    const csrfToken = generateToken(req);

    return res.status(200).json({
        message: "CSRF token generated successfully",
        csrfToken,
    });
});

// ==========================================
// CSRF PROTECTION
// ==========================================

app.use((req, res, next) => {
    csrfSynchronisedProtection(req, res, (error) => {
        if (error) {
            if (error.code === "EBADCSRFTOKEN") {
                return res.status(403).json({
                    message: "Invalid or missing CSRF token",
                    code: "EBADCSRFTOKEN",
                });
            }

            return next(error);
        }

        return next();
    });
});

// ==========================================
// DISABLE PUBLIC LANDLORD REGISTRATION
// ==========================================

// app.post("/api/auth/register", (req, res) => {
//     return res.status(410).json({
//         message: "Public registration is disabled. A valid landlord invitation is required.",
//         code: "INVITATION_REQUIRED",
//     });
// });

// ==========================================
// APPLICATION ROUTES
// ==========================================

app.use("/api/notifications", notificationRoutes);

app.use(
    "/api/public/enquiries",
    publicEnquiryLimiter,
    publicEnquiryRoutes
);

app.use("/api/maintenance", maintenanceRoutes);

app.use("/api/maintenance", maintenanceExpenseRoutes);

app.use("/api/maintenance", maintenanceAttachmentRoutes);

app.use("/api/auth", authRoutes);

app.use("/api/settings", settingsRoutes);

app.use("/api/manager", managerRoutes);

app.use("/api/support", supportRoutes);

app.use("/api/knowledge", knowledgeRoutes);

// Manageasy AI
app.use("/api/ai", aiRoutes);

app.use("/api/landlord/financial", landlordFinancialRoutes);
app.use("/api/landlord/dashboard", landlordDashboardRoutes);
app.use("/api/admin/dashboard", adminDashboardRoutes);
app.use("/api/landlord-invitations", landlordInvitationRoutes);
app.use("/api/admin/landlord-invitations", adminLandlordInvitationRoutes);

app.use("/api/admin/users", adminUserRoutes);
app.use("/api/admin/enquiries", adminEnquiryRoutes);

app.use("/api/properties", propertyRoutes);
app.use("/api/audit-logs", auditRoutes);
app.use("/api/manager-invitations", managerInvitationRoutes);

app.use("/api/tenant-invitations", tenantInvitationRoutes);

app.use("/api/leases", leaseRoutes);

app.use("/api/payments", paymentRoutes);
app.use("/api/subscriptions", subscriptionRoutes);

app.use("/api/tenant/financial", tenantFinancialRoutes);

app.use("/api/payment-reversals", paymentReversalRoutes);

// Unit routes
app.use("/api", unitRoutes);

// Tenant routes
app.use("/api", tenantRoutes);

// ==========================================
// HOME ROUTE
// ==========================================

app.get("/", (req, res) => {
    res.status(200).json({
        message: "Manageasy API is running successfully",
    });
});

// ==========================================
// DATABASE TEST ROUTE
// ==========================================

app.get("/db-test", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT NOW() AS current_time,
                   current_database() AS database_name
        `);

        res.status(200).json({
            message: "Database connection successful",
            database: result.rows[0].database_name,
            time: result.rows[0].current_time,
        });

    } catch (error) {
        console.error("Database test failed:", error.message);

        res.status(500).json({
            message: "Database connection failed",
        });
    }
});

// ==========================================
// SESSION TEST ROUTE
// ==========================================

app.get("/session-test", (req, res) => {
    if (!req.session.visits) {
        req.session.visits = 0;
    }

    req.session.visits++;

    res.json({
        message: "Session is working",
        visits: req.session.visits,
    });
});

// ==========================================
// LANDLORD ACCESS TEST ROUTE
// ==========================================

app.get(
    "/api/test/landlord",
    requireRole("landlord"),
    (req, res) => {
        res.status(200).json({
            message: "Welcome landlord. Access granted!",
        });
    }
);

// ==========================================
// LEASE LIFECYCLE SCHEDULER
// ==========================================

cron.schedule("0 0 * * *", async () => {
    console.log("Running daily lease lifecycle update...");

    try {
        await updateLeaseStatuses();

    } catch (error) {
        console.error(
            "Scheduled lease update failed:",
            error.message
        );
    }
});

console.log("Lease lifecycle scheduler initialized.");

// ==========================================
// M-PESA RECONCILIATION SCHEDULERS
// ==========================================

// Run rent reconciliation every minute.
cron.schedule("* * * * *", async () => {
    try {
        await reconcileMpesaTransactions();

    } catch (error) {
        console.error(
            "Scheduled rent M-Pesa reconciliation failed:",
            error.message
        );
    }
});

console.log(
    "Rent M-Pesa reconciliation scheduler initialized."
);

// Run subscription reconciliation independently every minute.
cron.schedule("* * * * *", async () => {
    try {
        await reconcileSubscriptionMpesaPayments();

    } catch (error) {
        console.error(
            "Scheduled subscription M-Pesa reconciliation failed:",
            error.message
        );
    }
});

console.log(
    "Subscription M-Pesa reconciliation scheduler initialized."
);


// ==========================================
// START SERVER
// ==========================================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`Manageasy API running at http://localhost:${PORT}`);
});
