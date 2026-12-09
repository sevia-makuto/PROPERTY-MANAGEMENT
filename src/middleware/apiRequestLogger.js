
const pool = require("../config/db");

function apiRequestLogger(req, res, next) {
    const startTime = process.hrtime.bigint();

    res.on("finish", async () => {
        try {
            const durationNs = process.hrtime.bigint() - startTime;

            const durationMs = Math.max(
                0,
                Math.round(Number(durationNs) / 1_000_000)
            );

            // Use the matched route where available.
            let endpoint = req.route
                ? `${req.baseUrl || ""}${req.route.path}`
                : req.path;

            // Hide UUIDs and long opaque tokens.
            endpoint = endpoint
                .split("/")
                .map((segment) => {
                    const isUuid =
                        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(segment);

                    const isOpaqueToken =
                        segment.length >= 24 &&
                        /^[a-zA-Z0-9_-]+$/.test(segment);

                    return isUuid || isOpaqueToken
                        ? "[redacted]"
                        : segment;
                })
                .join("/");

            const userId = req.session?.userId || null;
            const statusCode = res.statusCode;
            const timestamp = new Date().toISOString();

            // ==================================
            // DISPLAY REQUEST IN BACKEND TERMINAL
            // ==================================

            console.log("\n========== MANAGEASY API REQUEST ==========");
            console.log(`Time:       ${timestamp}`);
            console.log(`Method:     ${req.method}`);
            console.log(`Endpoint:   ${endpoint}`);
            console.log(`Status:     ${statusCode}`);
            console.log(`Duration:   ${durationMs} ms`);
            console.log(`User ID:    ${userId || "Unauthenticated"}`);
            console.log(`IP Address: ${req.ip || "Unknown"}`);
            console.log("============================================\n");

            // ==================================
            // SAVE REQUEST TO POSTGRESQL
            // ==================================

            await pool.query(
                `INSERT INTO api_request_logs (
                    user_id,
                    method,
                    endpoint,
                    status_code,
                    duration_ms,
                    ip_address,
                    user_agent
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    userId,
                    req.method,
                    endpoint,
                    statusCode,
                    durationMs,
                    req.ip || null,
                    req.get("user-agent") || null,
                ]
            );

        } catch (error) {
            console.error(
                "API request logging failed:",
                error.message
            );
        }
    });

    next();
}

module.exports = apiRequestLogger;
