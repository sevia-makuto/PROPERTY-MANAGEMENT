
const {
    assertMpesaDatabase,
} = require("./utils/mpesaDatabaseGuard");

async function testDatabaseGuard() {
    try {
        const database = await assertMpesaDatabase();

        console.log("M-Pesa database safety check passed.");
        console.log("Approved database:", database);

    } catch (error) {
        console.error("M-Pesa database safety check failed:");
        console.error(error.message);

        process.exitCode = 1;

    } finally {
        const pool = require("./config/db");
        await pool.end();
    }
}

testDatabaseGuard();
