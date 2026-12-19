
const pool = require("../config/db");
const crypto = require("crypto");

/**
 * Create a pending subscription after a landlord selects a plan.
 *
 * Important:
 * - Only approved landlords should reach this service.
 * - Existing subscriptions cannot be replaced through plan selection.
 * - Grandfathered subscriptions are never modified.
 * - Selecting a plan does not activate the subscription.
 * - Payment confirmation will be handled separately.
 */
async function createSubscriptionSelection({
    userId,
    planId,
    billingCycle,
}) {
    if (!planId || !["monthly", "annual"].includes(billingCycle)) {
        const error = new Error(
            "A valid plan and billing cycle are required."
        );
        error.statusCode = 400;
        throw error;
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // 1. Find and lock the landlord profile.
        // This prevents simultaneous requests from creating duplicates.
        const landlordResult = await client.query(
            `
            SELECT id
            FROM landlord_profiles
            WHERE user_id = $1
            FOR UPDATE
            `,
            [userId]
        );

        if (landlordResult.rows.length === 0) {
            const error = new Error(
                "Landlord profile not found."
            );
            error.statusCode = 404;
            throw error;
        }

        const landlordId = landlordResult.rows[0].id;

        // 2. Check whether this landlord already has a subscription.
        const existingResult = await client.query(
            `
            SELECT id, status, is_grandfathered
            FROM subscriptions
            WHERE landlord_id = $1
            FOR UPDATE
            `,
            [landlordId]
        );

        if (existingResult.rows.length > 0) {
            const existing = existingResult.rows[0];

            const error = new Error(
                existing.is_grandfathered
                    ? "Your account has an existing grandfathered subscription. You cannot select another plan."
                    : "Your account already has a subscription. A new plan cannot be selected through this endpoint."
            );

            error.statusCode = 409;
            error.code = "SUBSCRIPTION_ALREADY_EXISTS";
            throw error;
        }

        // 3. Retrieve the selected plan and its current price.
        const priceResult = await client.query(
            `
            SELECT
                sp.id AS plan_id,
                sp.name AS plan_name,
                sp.is_custom,
                sp.included_units,

                spr.id AS price_id,
                spr.amount,
                spr.currency,
                spr.billing_cycle

            FROM subscription_plans sp

            JOIN subscription_prices spr
                ON spr.plan_id = sp.id

            WHERE sp.id = $1
              AND sp.is_active = TRUE
              AND sp.is_custom = FALSE
              AND spr.billing_cycle = $2
              AND spr.is_active = TRUE
              AND spr.effective_from <= NOW()
              AND (
                  spr.effective_until IS NULL
                  OR spr.effective_until > NOW()
              )

            FOR SHARE OF sp, spr
            `,
            [planId, billingCycle]
        );

        if (priceResult.rows.length === 0) {
            const error = new Error(
                "The selected plan or billing price is unavailable."
            );
            error.statusCode = 400;
            throw error;
        }

        const selectedPlan = priceResult.rows[0];

        const amount = Number(selectedPlan.amount);

        if (!Number.isFinite(amount) || amount <= 0) {
            const error = new Error(
                "The selected plan has an invalid price."
            );
            error.statusCode = 400;
            throw error;
        }

        // 4. Create the subscription in pending status.
        const subscriptionResult = await client.query(
            `
            INSERT INTO subscriptions (
                landlord_id,
                plan_id,
                price_id,
                status,
                billing_cycle,
                grace_period_days,
                is_grandfathered
            )
            VALUES ($1, $2, $3, 'pending', $4, 7, FALSE)
            RETURNING id, status, billing_cycle, created_at
            `,
            [
                landlordId,
                selectedPlan.plan_id,
                selectedPlan.price_id,
                billingCycle,
            ]
        );

        const subscription = subscriptionResult.rows[0];

        // 5. Generate a unique invoice number.
        const invoiceNumber =
            `MAN-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

        // 6. Create an unpaid invoice.
        const invoiceResult = await client.query(
            `
            INSERT INTO subscription_invoices (
                subscription_id,
                invoice_number,
                amount_due,
                amount_paid,
                currency,
                status,
                due_date
            )
            VALUES (
                $1,
                $2,
                $3,
                0,
                $4,
                'unpaid',
                NOW() + INTERVAL '24 hours'
            )
            RETURNING
                id,
                invoice_number,
                amount_due,
                currency,
                status,
                due_date
            `,
            [
                subscription.id,
                invoiceNumber,
                amount,
                selectedPlan.currency,
            ]
        );

        const invoice = invoiceResult.rows[0];

        // 7. Record the subscription event.
        await client.query(
            `
            INSERT INTO subscription_events (
                subscription_id,
                event_type,
                description,
                metadata,
                performed_by
            )
            VALUES (
                $1,
                'subscription_selected',
                $2,
                $3::jsonb,
                $4
            )
            `,
            [
                subscription.id,
                `Selected the ${selectedPlan.plan_name} plan with ${billingCycle} billing.`,
                JSON.stringify({
                    plan_name: selectedPlan.plan_name,
                    plan_id: selectedPlan.plan_id,
                    price_id: selectedPlan.price_id,
                    billing_cycle: billingCycle,
                    amount,
                    currency: selectedPlan.currency,
                    included_units: selectedPlan.included_units,
                }),
                userId,
            ]
        );

        await client.query("COMMIT");

        return {
            subscription: {
                id: subscription.id,
                status: subscription.status,
                billing_cycle: subscription.billing_cycle,
                created_at: subscription.created_at,
            },
            plan: {
                id: selectedPlan.plan_id,
                name: selectedPlan.plan_name,
                included_units: selectedPlan.included_units,
            },
            price: {
                id: selectedPlan.price_id,
                amount,
                currency: selectedPlan.currency,
                billing_cycle: selectedPlan.billing_cycle,
            },
            invoice: {
                id: invoice.id,
                invoice_number: invoice.invoice_number,
                amount_due: Number(invoice.amount_due),
                currency: invoice.currency,
                status: invoice.status,
                due_date: invoice.due_date,
            },
        };

    } catch (error) {
        await client.query("ROLLBACK");
        throw error;

    } finally {
        client.release();
    }
}

module.exports = {
    createSubscriptionSelection,
};
