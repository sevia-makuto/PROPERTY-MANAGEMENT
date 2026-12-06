
const pool = require("../config/db");

const ALLOWED_DATABASE =
    process.env.MPESA_ALLOWED_DATABASE;

/**
 * Verify that M-Pesa financial operations are running
 * against the explicitly approved database.
 *
 * This function performs a read-only database query.
 */
async function assertMpesaDatabase() {
    if (!ALLOWED_DATABASE) {
        throw new Error(
            "M-Pesa database safety check failed: " +
            "MPESA_ALLOWED_DATABASE is not configured."
        );
    }

    const result = await pool.query(`
        SELECT current_database() AS database_name
    `);

    const actualDatabase = result.rows[0].database_name;

    if (actualDatabase !== ALLOWED_DATABASE) {
        throw new Error(
            "M-Pesa operation blocked. Connected database '" +
            actualDatabase +
            "' does not match the approved database '" +
            ALLOWED_DATABASE +
            "'."
        );
    }

    return actualDatabase;
}

module.exports = {
    assertMpesaDatabase,
};
