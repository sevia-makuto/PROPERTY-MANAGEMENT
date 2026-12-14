
require("dotenv").config();

const { Client } = require("pg");

const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

async function inspect() {
    try {
        await client.connect();

        for (const table of ["ai_conversations", "ai_messages"]) {
            console.log(`\n========== ${table} ==========`);

            const columns = await client.query(`
                SELECT
                    column_name,
                    data_type,
                    is_nullable,
                    column_default
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = $1
                ORDER BY ordinal_position;
            `, [table]);

            console.table(columns.rows);

            const count = await client.query(
                `SELECT COUNT(*)::int AS total FROM public.${table}`
            );

            console.log("Existing records:", count.rows[0].total);

            const constraints = await client.query(`
                SELECT
                    conname,
                    contype,
                    pg_get_constraintdef(oid) AS definition
                FROM pg_constraint
                WHERE conrelid = $1::regclass
                ORDER BY conname;
            `, [`public.${table}`]);

            console.log("Constraints:");
            console.table(constraints.rows);
        }
    } catch (error) {
        console.error("Inspection failed:", error.message);
    } finally {
        await client.end();
    }
}

inspect();
