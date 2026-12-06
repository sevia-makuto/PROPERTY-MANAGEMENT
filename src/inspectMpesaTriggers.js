
const pool = require("./config/db");

async function inspectMpesaTriggers() {
    try {
        const result = await pool.query(`
            SELECT
                c.relname AS table_name,
                t.tgname AS trigger_name,
                pg_get_triggerdef(t.oid) AS trigger_definition
            FROM pg_trigger t
            JOIN pg_class c
                ON c.oid = t.tgrelid
            JOIN pg_namespace n
                ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema()
              AND c.relname IN (
                  'payments',
                  'mpesa_transactions'
              )
              AND NOT t.tgisinternal
            ORDER BY c.relname, t.tgname
        `);

        console.log("\nM-Pesa-related database triggers:");
        console.table(result.rows);

    } catch (error) {
        console.error(
            "Trigger inspection failed:",
            error.message
        );
    } finally {
        await pool.end();
    }
}

inspectMpesaTriggers();
