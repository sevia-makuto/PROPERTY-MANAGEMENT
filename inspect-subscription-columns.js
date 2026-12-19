const pool = require("./src/config/db");

async function inspect() {
    try {
        const result = await pool.query(`
            SELECT
                table_name,
                column_name,
                data_type,
                is_nullable
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name LIKE 'subscription_%'
            ORDER BY table_name, ordinal_position;
        `);

        console.table(result.rows);
    } catch (error) {
        console.error(error);
    } finally {
        await pool.end();
    }
}

inspect();
