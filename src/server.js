require("dotenv").config();

const express = require("express");
const pool = require("./config/db");

const cron = require("node-cron");

const {
    updateLeaseStatuses,
} = require("./services/leaseLifecycleService");
const sessionMiddleware = require("./config/session");
const authRoutes = require("./routes/authRoutes");
const requireRole = require("./middleware/requireRole");
const propertyRoutes = require("./routes/propertyRoutes");
const managerInvitationRoutes = require("./routes/managerInvitationRoutes");
const unitRoutes = require("./routes/unitRoutes");
const tenantInvitationRoutes = require("./routes/tenantInvitationRoutes");
const tenantRoutes = require("./routes/tenantRoutes");
const leaseRoutes = require("./routes/leaseRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const tenantFinancialRoutes = require("./routes/tenantFinancialRoutes");
const landlordFinancialRoutes = require("./routes/landlordFinancialRoutes");
const app = express();

app.use(express.json());
app.use(sessionMiddleware);
app.use("/api/auth", authRoutes);
app.use("/api/landlord/financial", landlordFinancialRoutes);
app.use("/api/properties", propertyRoutes);

app.use("/api/manager-invitations", managerInvitationRoutes);

app.use("/api/tenant-invitations", tenantInvitationRoutes);

app.use("/api/leases", leaseRoutes);

app.use("/api/payments", paymentRoutes);

app.use("/api/tenant/financial", tenantFinancialRoutes);

app.use("/api/tenants", tenantRoutes);


app.use("/api", unitRoutes);
// Home route
app.get("/", (req, res) => {
    res.status(200).json({
        message: "Manageasy API is running successfully",
    });
});

// Database test route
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
app.get(
    "/api/test/landlord",
    requireRole("landlord"),
    (req, res) => {
        res.status(200).json({
            message: "Welcome landlord. Access granted!",
        });
    }
);
// Run lease lifecycle updates every day at midnight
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
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(`Manageasy API running at http://localhost:${PORT}`);
});