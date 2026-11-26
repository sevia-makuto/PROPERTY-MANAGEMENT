const { Pool } = require("pg");

require("dotenv").config();

const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

pool.on("connect", () => {
    console.log("Database client connected");
});

pool.on("error", (error) => {
    console.error("Unexpected database error:", error.message);
});

module.exports = pool;