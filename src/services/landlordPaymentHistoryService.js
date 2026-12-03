
const pool = require("../config/db");

async function getLandlordPaymentHistory(userId) {
    if (!userId) {
        const error = new Error("Authentication is required.");
        error.statusCode = 401;
        throw error;
    }

    // Find the landlord profile of the logged-in user.
    const landlordResult = await pool.query(
        `SELECT id
         FROM landlord_profiles
         WHERE user_id = $1`,
        [userId]
    );

    if (landlordResult.rows.length === 0) {
        const error = new Error("Landlord profile not found.");
        error.statusCode = 404;
        throw error;
    }

    const landlordId = landlordResult.rows[0].id;

    // Retrieve payments belonging only to this landlord's properties.
    const paymentResult = await pool.query(
        `SELECT
            p.id AS payment_id,
            p.property_tenant_id,
            p.amount,
            p.payment_method,
            p.payment_reference,
            p.status,
            p.payment_date,
            p.created_at,
            p.confirmed_at,
            p.confirmation_source,

            pr.id AS property_id,
            pr.property_name,

            tp.id AS tenant_profile_id,
            u.email AS tenant_email,

            p.recorded_by,
            p.confirmed_by

         FROM payments p

         INNER JOIN properties pr
            ON pr.id = p.property_id

         INNER JOIN tenant_profiles tp
            ON tp.id = p.tenant_id

         INNER JOIN users u
            ON u.id = tp.user_id

         WHERE pr.landlord_id = $1

         ORDER BY p.created_at DESC`,
        [landlordId]
    );

    return {
        count: paymentResult.rows.length,
        payments: paymentResult.rows,
    };
}

module.exports = {
    getLandlordPaymentHistory,
};
