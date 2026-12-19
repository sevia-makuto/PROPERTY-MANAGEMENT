
const pool = require("../config/db");

/**
 * Retrieve all active subscription plans and their current prices.
 * Enterprise is included even though it has no fixed price.
 */
async function getSubscriptionPlans() {
    const result = await pool.query(
        `
        SELECT
            sp.id AS plan_id,
            sp.name,
            sp.description,
            sp.included_units,
            sp.is_custom,
            spr.id AS price_id,
            spr.billing_cycle,
            spr.amount,
            spr.currency
        FROM subscription_plans sp
        LEFT JOIN subscription_prices spr
            ON spr.plan_id = sp.id
            AND spr.is_active = TRUE
            AND spr.effective_from <= NOW()
            AND (
                spr.effective_until IS NULL
                OR spr.effective_until > NOW()
            )
        WHERE sp.is_active = TRUE
        ORDER BY
            CASE sp.name
                WHEN 'Starter' THEN 1
                WHEN 'Professional' THEN 2
                WHEN 'Enterprise' THEN 3
                ELSE 4
            END,
            CASE spr.billing_cycle
                WHEN 'monthly' THEN 1
                WHEN 'annual' THEN 2
                ELSE 3
            END
        `
    );

    const plansMap = new Map();

    for (const row of result.rows) {
        if (!plansMap.has(row.plan_id)) {
            plansMap.set(row.plan_id, {
                id: row.plan_id,
                name: row.name,
                description: row.description,
                included_units: row.included_units,
                is_custom: row.is_custom,
                prices: [],
            });
        }

        if (row.price_id) {
            plansMap.get(row.plan_id).prices.push({
                id: row.price_id,
                billing_cycle: row.billing_cycle,
                amount: Number(row.amount),
                currency: row.currency,
            });
        }
    }

    return Array.from(plansMap.values());
}

/**
 * Retrieve the subscription and unit usage for the logged-in landlord.
 *
 * The user ID comes from the authenticated session.
 * It is not accepted from the request body.
 */
async function getLandlordSubscription(userId) {
    const result = await pool.query(
        `
        SELECT
            lp.id AS landlord_id,

            s.id AS subscription_id,
            s.status,
            s.billing_cycle,
            s.start_date,
            s.current_period_start,
            s.current_period_end,
            s.next_billing_date,
            s.grace_period_days,
            s.grace_ends_at,
            s.cancel_at_period_end,
            s.is_grandfathered,
            s.grandfathering_reason,
            s.custom_unit_limit,

            sp.id AS plan_id,
            sp.name AS plan_name,
            sp.description AS plan_description,
            sp.included_units,
            sp.is_custom,

            spr.id AS price_id,
            spr.amount AS subscription_amount,
            spr.currency,

            (
                SELECT COUNT(*)
                FROM properties p
                JOIN units u
                    ON u.property_id = p.id
                WHERE p.landlord_id = lp.id
                  AND u.status <> 'archived'
            ) AS current_units,

            (
                SELECT COUNT(*)
                FROM properties p
                WHERE p.landlord_id = lp.id
                  AND p.is_active = TRUE
            ) AS active_properties

        FROM landlord_profiles lp

        LEFT JOIN subscriptions s
            ON s.landlord_id = lp.id

        LEFT JOIN subscription_plans sp
            ON sp.id = s.plan_id

        LEFT JOIN subscription_prices spr
            ON spr.id = s.price_id

        WHERE lp.user_id = $1
        `,
        [userId]
    );

    const landlord = result.rows[0];

    if (!landlord) {
        const error = new Error(
            "Landlord profile not found."
        );
        error.statusCode = 404;
        throw error;
    }

    if (!landlord.subscription_id) {
        return {
            has_subscription: false,
            subscription: null,
            usage: {
                current_units: Number(landlord.current_units),
                active_properties: Number(
                    landlord.active_properties
                ),
                unit_limit: null,
                remaining_units: null,
            },
        };
    }

    const unitLimit = landlord.is_grandfathered
        ? null
        : landlord.custom_unit_limit ??
          landlord.included_units;

    const currentUnits = Number(landlord.current_units);

    const isWithinGracePeriod =
        landlord.status === "past_due" &&
        landlord.grace_ends_at &&
        new Date(landlord.grace_ends_at) > new Date();

    const subscriptionIsUsable =
        landlord.status === "active" ||
        isWithinGracePeriod ||
        (
            landlord.is_grandfathered &&
            landlord.status === "active"
        );

    return {
        has_subscription: true,

        subscription: {
            id: landlord.subscription_id,
            status: landlord.status,
            billing_cycle: landlord.billing_cycle,

            start_date: landlord.start_date,
            current_period_start:
                landlord.current_period_start,
            current_period_end:
                landlord.current_period_end,
            next_billing_date:
                landlord.next_billing_date,

            grace_period_days:
                landlord.grace_period_days,
            grace_ends_at: landlord.grace_ends_at,

            cancel_at_period_end:
                landlord.cancel_at_period_end,

            is_grandfathered:
                landlord.is_grandfathered,

            grandfathering_reason:
                landlord.grandfathering_reason,

            is_within_grace_period:
                Boolean(isWithinGracePeriod),

            is_usable: subscriptionIsUsable,

            plan: landlord.plan_id
                ? {
                    id: landlord.plan_id,
                    name: landlord.plan_name,
                    description:
                        landlord.plan_description,
                    included_units:
                        landlord.included_units,
                    is_custom: landlord.is_custom,
                }
                : null,

            price: landlord.price_id
                ? {
                    id: landlord.price_id,
                    amount: Number(
                        landlord.subscription_amount
                    ),
                    currency: landlord.currency,
                }
                : null,
        },

        usage: {
            current_units: currentUnits,
            active_properties: Number(
                landlord.active_properties
            ),
            unit_limit: unitLimit,
            remaining_units: unitLimit === null
                ? null
                : Math.max(0, unitLimit - currentUnits),
        },
    };
}

module.exports = {
    getSubscriptionPlans,
    getLandlordSubscription,
};
