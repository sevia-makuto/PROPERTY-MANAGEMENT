
const pool = require("./config/db");

async function inspectMpesaIndexes() {
    try {
        const result = await pool.query(`
            SELECT
                indexname,
                indexdef
            FROM pg_indexes
            WHERE schemaname = 'public'
              AND tablename = 'mpesa_transactions'
            ORDER BY indexname
        `);

        console.log("\nM-Pesa transaction indexes:");
        console.table(result.rows);

    } catch (error) {
        console.error(
            "Index inspection failed:",
            error.message
        );
    } finally {
        await pool.end();
    }
}

inspectMpesaIndexes();
