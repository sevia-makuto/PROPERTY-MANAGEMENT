const pool = require("./src/config/db");

async function inspect() {
    try {
        const constraints = await pool.query(`
            SELECT
                conrelid::regclass AS table_name,
                conname AS constraint_name,
                pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
            WHERE conrelid IN (
                SELECT oid
                FROM pg_class
                WHERE relname IN (
                    'subscription_plans',
                    'subscription_prices',
                    'subscriptions',
                    'subscription_payments',
                    'subscription_invoices',
                    'subscription_events'
                )
            )
            ORDER BY table_name, constraint_name;
        `);

        console.log("\\nSUBSCRIPTION CONSTRAINTS");
        console.table(constraints.rows);

        const indexes = await pool.query(`
            SELECT
                tablename,
                indexname,
                indexdef
            FROM pg_indexes
            WHERE schemaname = 'public'
              AND tablename LIKE 'subscription_%'
            ORDER BY tablename, indexname;
        `);

        console.log("\\nSUBSCRIPTION INDEXES");
        console.table(indexes.rows);

    } catch (error) {
        console.error(error);
    } finally {
        await pool.end();
    }
}

inspect();
