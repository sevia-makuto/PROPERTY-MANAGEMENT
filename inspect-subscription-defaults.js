const pool = require("./src/config/db");

async function inspect() {
    try {
        const result = await pool.query(`
            SELECT
                column_name,
                column_default,
                is_nullable
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'subscriptions'
            ORDER BY ordinal_position;
        `);

        console.table(result.rows);
    } catch (error) {
        console.error(error);
    } finally {
        await pool.end();
    }
}

inspect();
