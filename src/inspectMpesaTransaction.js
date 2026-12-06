
const pool = require("./config/db");

async function inspectMpesaTransactions() {
    try {
        const result = await pool.query(`
            SELECT
                status,
                COUNT(*)::int AS total
            FROM mpesa_transactions
            GROUP BY status
            ORDER BY status
        `);

        console.log("\nM-Pesa transaction summary:");
        console.table(result.rows);

    } catch (error) {
        console.error(
            "Inspection failed:",
            error.message
        );
    } finally {
        await pool.end();
    }
}

inspectMpesaTransactions();
