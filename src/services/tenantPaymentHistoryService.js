
const pool = require("../config/db");

async function getTenantPaymentHistory(userId) {
    if (!userId) {
        const error = new Error("User authentication is required.");
        error.statusCode = 401;
        throw error;
    }

    // Find the tenant profile belonging to the logged-in user.
    const tenantResult = await pool.query(
        `SELECT id
         FROM tenant_profiles
         WHERE user_id = $1`,
        [userId]
    );

    if (tenantResult.rows.length === 0) {
        const error = new Error("Tenant profile not found.");
        error.statusCode = 404;
        throw error;
    }

    const tenantId = tenantResult.rows[0].id;

    // Retrieve only payments belonging to this tenant.
    const paymentResult = await pool.query(
        `SELECT
            p.id,
            p.property_tenant_id,
            p.property_id,
            pr.property_name,
            p.amount,
            p.payment_method,
            p.payment_reference,
            p.status,
            p.payment_date,
            p.created_at,
            p.confirmed_at,
            p.confirmation_source
         FROM payments p
         JOIN properties pr
            ON pr.id = p.property_id
         WHERE p.tenant_id = $1
         ORDER BY p.created_at DESC`,
        [tenantId]
    );

    return {
        count: paymentResult.rows.length,
        payments: paymentResult.rows,
    };
}

module.exports = {
    getTenantPaymentHistory,
};
