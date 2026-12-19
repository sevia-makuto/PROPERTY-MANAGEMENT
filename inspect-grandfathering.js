const pool = require("./src/config/db");

async function inspect() {
    try {
        const admins = await pool.query(`
            SELECT id, full_name, email
            FROM users
            WHERE role = 'platform_admin'
              AND is_active = true;
        `);

        console.log("ACTIVE PLATFORM ADMINISTRATORS");
        console.table(admins.rows);

        const landlords = await pool.query(`
            SELECT
                lp.id AS landlord_id,
                u.full_name,
                COUNT(un.id) FILTER (
                    WHERE un.status <> 'archived'
                ) AS non_archived_units
            FROM landlord_profiles lp
            JOIN users u ON u.id = lp.user_id
            LEFT JOIN properties p ON p.landlord_id = lp.id
            LEFT JOIN units un ON un.property_id = p.id
            GROUP BY lp.id, u.full_name
            ORDER BY u.full_name;
        `);

        console.log("EXISTING LANDLORD UNIT USAGE");
        console.table(landlords.rows);

    } catch (error) {
        console.error(error);
    } finally {
        await pool.end();
    }
}

inspect();
