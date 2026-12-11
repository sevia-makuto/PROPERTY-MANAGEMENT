
const bcrypt = require("bcrypt");
const readline = require("readline");
const pool = require("../config/db");

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});

function ask(question) {
    return new Promise((resolve) => {
        rl.question(question, resolve);
    });
}

async function main() {
    let password;

    try {
        console.log("\n===== MANAGEASY PLATFORM ADMIN SETUP =====\n");

        // Check whether an administrator already exists.
        const existingAdmin = await pool.query(
            `SELECT id, email
             FROM users
             WHERE role = 'platform_admin'
             LIMIT 1`
        );

        if (existingAdmin.rows.length > 0) {
            console.log("A Platform Admin account already exists.");
            console.log("Email:", existingAdmin.rows[0].email);
            return;
        }

        const fullName = (await ask("Administrator full name: ")).trim();

        const email = (await ask("Administrator email: "))
            .trim()
            .toLowerCase();

        password = await ask("Administrator password: ");

        if (fullName.length < 3 || fullName.length > 100) {
            throw new Error("Name must contain 3 to 100 characters.");
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
            throw new Error("Please enter a valid email address.");
        }

        if (password.length < 8) {
            throw new Error("Password must contain at least 8 characters.");
        }

        if (Buffer.byteLength(password, "utf8") > 72) {
            throw new Error("Password cannot exceed 72 bytes.");
        }

        // Hash the password using the same settings as registration.
        const passwordHash = await bcrypt.hash(password, 12);

        // Insert the administrator account.
        const result = await pool.query(
            `INSERT INTO users (
                full_name,
                email,
                password_hash,
                role,
                is_active
            )
            VALUES ($1, $2, $3, 'platform_admin', TRUE)
            RETURNING id, full_name, email, role, is_active, created_at`,
            [
                fullName,
                email,
                passwordHash,
            ]
        );

        console.log("\nPlatform Admin account created successfully.");
        console.table(result.rows);

    } catch (error) {
        if (error.code === "23505") {
            console.error("\nAn account with that email already exists.");
        } else {
            console.error("\nAdmin setup failed:", error.message);
        }

        process.exitCode = 1;

    } finally {
        password = undefined;
        rl.close();
        await pool.end();
    }
}

main();
