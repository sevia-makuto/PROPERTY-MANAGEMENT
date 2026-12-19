const pool = require("./src/config/db");

async function seedPlans() {
    try {
        const result = await pool.query(`
            INSERT INTO subscription_plans
                (name, description, included_units, is_active)
            VALUES
                ('Starter', 'For landlords managing smaller property portfolios.', 10, TRUE),
                ('Professional', 'For landlords managing growing property portfolios.', 50, TRUE),
                ('Enterprise', 'Custom subscription for large property portfolios.', NULL, TRUE)
            ON CONFLICT DO NOTHING
            RETURNING name, included_units, is_active;
        `);

        console.log("Plans inserted:");
        console.table(result.rows);

        const plans = await pool.query(`
            SELECT name, included_units, is_active
            FROM subscription_plans
            ORDER BY included_units NULLS LAST;
        `);

        console.log("Current subscription plans:");
        console.table(plans.rows);

    } catch (error) {
        console.error("Seeding failed:", error);
    } finally {
        await pool.end();
    }
}

seedPlans();
