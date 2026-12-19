const pool = require("./src/config/db");

const ADMIN_ID = "4da16362-8b0b-465f-9e86-4581241091dd";

const LANDLORD_IDS = [
    "1a675b73-edcf-49c4-8025-e873cbb1e0c9",
    "9ffa3ee4-fac0-455a-8a4b-13dd7dcf371d",
    "5875c61b-a622-4ff4-a3a3-2f547ccec5ba",
    "7f30cf2c-525d-408f-970c-c0a381e4330b",
    "00750bc4-e63a-4ef3-b7ef-f38c81fe8b72"
];

const REASON =
    "Existing Manageasy landlord account grandfathered during subscription rollout.";

async function grandfatherExistingLandlords() {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // Confirm the authorizing administrator is still active.
        const admin = await client.query(
            `
            SELECT id
            FROM users
            WHERE id = $1
              AND role = 'platform_admin'
              AND is_active = true
            FOR UPDATE;
            `,
            [ADMIN_ID]
        );

        if (admin.rowCount !== 1) {
            throw new Error("The specified active platform administrator was not found.");
        }

        // Lock all five landlord profiles.
        const landlords = await client.query(
            `
            SELECT id
            FROM landlord_profiles
            WHERE id = ANY($1::uuid[])
            ORDER BY id
            FOR UPDATE;
            `,
            [LANDLORD_IDS]
        );

        if (landlords.rowCount !== LANDLORD_IDS.length) {
            throw new Error(
                `Expected ${LANDLORD_IDS.length} landlord profiles, found ${landlords.rowCount}.`
            );
        }

        let created = 0;
        let skipped = 0;

        for (const landlordId of LANDLORD_IDS) {
            const result = await client.query(
                `
                INSERT INTO subscriptions (
                    landlord_id,
                    status,
                    grace_period_days,
                    cancel_at_period_end,
                    is_grandfathered,
                    grandfathered_at,
                    grandfathered_by,
                    grandfathering_reason
                )
                VALUES (
                    $1,
                    'active',
                    7,
                    false,
                    true,
                    NOW(),
                    $2,
                    $3
                )
                ON CONFLICT (landlord_id) DO NOTHING
                RETURNING id, landlord_id;
                `,
                [landlordId, ADMIN_ID, REASON]
            );

            if (result.rowCount === 0) {
                skipped++;
                continue;
            }

            const subscription = result.rows[0];

            await client.query(
                `
                INSERT INTO subscription_events (
                    subscription_id,
                    event_type,
                    description,
                    metadata,
                    performed_by
                )
                VALUES ($1, $2, $3, $4::jsonb, $5);
                `,
                [
                    subscription.id,
                    "grandfathered",
                    "Existing landlord granted grandfathered subscription access.",
                    JSON.stringify({
                        reason: REASON,
                        rollout: "subscription_system",
                        grandfathered: true
                    }),
                    ADMIN_ID
                ]
            );

            created++;
        }

        await client.query("COMMIT");

        console.log("\nGRANDFATHERING COMPLETED");
        console.log("New subscriptions created:", created);
        console.log("Existing subscriptions skipped:", skipped);

        const verification = await pool.query(
            `
            SELECT
                u.full_name,
                s.landlord_id,
                s.status,
                s.is_grandfathered,
                s.plan_id,
                s.price_id,
                s.billing_cycle,
                s.grandfathered_at,
                s.grandfathering_reason
            FROM subscriptions s
            JOIN landlord_profiles lp ON lp.id = s.landlord_id
            JOIN users u ON u.id = lp.user_id
            WHERE s.landlord_id = ANY($1::uuid[])
            ORDER BY u.full_name;
            `,
            [LANDLORD_IDS]
        );

        console.log("\nVERIFICATION RESULTS");
        console.table(verification.rows);

        if (
            verification.rowCount !== LANDLORD_IDS.length ||
            verification.rows.some(
                row =>
                    row.status !== "active" ||
                    row.is_grandfathered !== true ||
                    row.plan_id !== null ||
                    row.price_id !== null ||
                    row.billing_cycle !== null
            )
        ) {
            throw new Error("Verification failed. Please inspect the subscription records.");
        }

        console.log("\nAll five landlord records passed verification.");

    } catch (error) {
        await client.query("ROLLBACK");
        console.error("\nGRANDFATHERING FAILED:", error.message);
        process.exitCode = 1;
    } finally {
        client.release();
        await pool.end();
    }
}

grandfatherExistingLandlords();
