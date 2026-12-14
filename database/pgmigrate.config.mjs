
import "dotenv/config";

export default {
    "database-url-var": {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
    },
    "migrations-dir": "database/migrations/active",
    "migrations-table": "pgmigrations",
    "schema": "public",
    "migrations-schema": "public",
};
