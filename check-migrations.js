
require("dotenv").config();

const { Client } = require("pg");

const client = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

async function checkMigrations() {
    try {
        await client.connect();

        const result = await client.query(`
            SELECT to_regclass('public.pgmigrations')
            AS migration_table;
        `);

        console.log(
            "Migration table:",
            result.rows[0].migration_table
        );

        if (result.rows[0].migration_table) {
            const migrations = await client.query(`
                SELECT *
                FROM public.pgmigrations
                ORDER BY run_on;
            `);

            console.log("Applied migrations:");
            console.table(migrations.rows);
        }
    } catch (error) {
        console.error("Inspection failed:", error.message);
    } finally {
        await client.end();
    }
}

checkMigrations();
