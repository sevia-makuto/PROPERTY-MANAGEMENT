const pool = require("./src/config/db");

async function inspect() {
    try {
        const plans = await pool.query(`
            SELECT name, included_units, is_custom, is_active
            FROM subscription_plans
            ORDER BY name;
        `);

        console.log("\nPLAN CONFIGURATION");
        console.table(plans.rows);

        const prices = await pool.query(`
            SELECT
                p.name AS plan,
                sp.billing_cycle,
                sp.amount,
                sp.currency,
                sp.is_active
            FROM subscription_prices sp
            JOIN subscription_plans p ON p.id = sp.plan_id
            ORDER BY p.name, sp.billing_cycle;
        `);

        console.log("\nCONFIGURED PRICES");
        console.table(prices.rows);

    } catch (error) {
        console.error(error);
    } finally {
        await pool.end();
    }
}

inspect();
