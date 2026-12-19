const pool = require("./src/config/db");

async function inspect() {
    try {
        const result = await pool.query(`
            SELECT
                lp.id AS landlord_id,
                u.full_name,
                s.status AS subscription_status,
                s.is_grandfathered,
                sp.name AS plan_name
            FROM landlord_profiles lp
            JOIN users u ON u.id = lp.user_id
            LEFT JOIN subscriptions s ON s.landlord_id = lp.id
            LEFT JOIN subscription_plans sp ON sp.id = s.plan_id
            ORDER BY u.full_name;
        `);

        console.table(result.rows);
    } catch (error) {
        console.error(error);
    } finally {
        await pool.end();
    }
}

inspect();
