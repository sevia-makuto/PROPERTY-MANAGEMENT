
const pool = require("./config/db");

async function inspectPaymentConstraints() {
    try {
        const result = await pool.query(`
            SELECT
                conname AS constraint_name,
                pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
            WHERE conrelid = 'payments'::regclass
              AND contype = 'c'
            ORDER BY conname
        `);

        console.log("\nPayment table CHECK constraints:");
        console.table(result.rows);

    } catch (error) {
        console.error(
            "Constraint inspection failed:",
            error.message
        );
    } finally {
        await pool.end();
    }
}

inspectPaymentConstraints();
