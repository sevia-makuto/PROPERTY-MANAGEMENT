
/**
 * Manageasy Subscription System
 *
 * Creates:
 * 1. Subscription plans
 * 2. Versioned subscription prices
 * 3. Landlord subscriptions
 * 4. Subscription payments
 * 5. Subscription invoices
 * 6. Subscription event history
 *
 * Existing landlords can be explicitly grandfathered.
 * Tenant rent payments remain separate.
 */

/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
    // =========================================================
    // 1. SUBSCRIPTION PLANS
    // =========================================================

    pgm.createTable("subscription_plans", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        name: {
            type: "varchar(50)",
            notNull: true,
            unique: true,
        },
        description: {
            type: "text",
        },
        included_units: {
            type: "integer",
        },
        is_custom: {
            type: "boolean",
            notNull: true,
            default: false,
        },
        is_active: {
            type: "boolean",
            notNull: true,
            default: true,
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
        updated_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
    });

    pgm.addConstraint(
        "subscription_plans",
        "subscription_plans_unit_limit_check",
        {
            check: `
                (
                    is_custom = true
                    AND included_units IS NULL
                )
                OR
                (
                    is_custom = false
                    AND included_units > 0
                )
            `,
        }
    );

    pgm.sql(`
        INSERT INTO subscription_plans
            (name, description, included_units, is_custom)
        VALUES
            (
                'Starter',
                'For landlords managing a small property portfolio.',
                10,
                false
            ),
            (
                'Professional',
                'For landlords managing a growing property portfolio.',
                50,
                false
            ),
            (
                'Enterprise',
                'Custom pricing and unit limits for larger portfolios.',
                NULL,
                true
            );
    `);

    // =========================================================
    // 2. SUBSCRIPTION PRICES
    // =========================================================

    pgm.createTable("subscription_prices", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        plan_id: {
            type: "uuid",
            notNull: true,
            references: '"subscription_plans"',
            onDelete: "RESTRICT",
        },
        billing_cycle: {
            type: "varchar(20)",
            notNull: true,
        },
        amount: {
            type: "numeric(12,2)",
            notNull: true,
        },
        currency: {
            type: "varchar(3)",
            notNull: true,
            default: "KES",
        },
        effective_from: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
        effective_until: {
            type: "timestamptz",
        },
        is_active: {
            type: "boolean",
            notNull: true,
            default: true,
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
    });

    pgm.addConstraint(
        "subscription_prices",
        "subscription_prices_cycle_check",
        {
            check: "billing_cycle IN ('monthly', 'annual')",
        }
    );

    pgm.addConstraint(
        "subscription_prices",
        "subscription_prices_amount_check",
        {
            check: "amount >= 0",
        }
    );

    pgm.addConstraint(
        "subscription_prices",
        "subscription_prices_dates_check",
        {
            check: `
                effective_until IS NULL
                OR effective_until > effective_from
            `,
        }
    );

    // Only one active price for each plan and billing cycle.
    pgm.createIndex(
        "subscription_prices",
        ["plan_id", "billing_cycle"],
        {
            name: "subscription_prices_one_active_price",
            unique: true,
            where: "is_active = true",
        }
    );

    // =========================================================
    // 3. LANDLORD SUBSCRIPTIONS
    // =========================================================

    pgm.createTable("subscriptions", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        landlord_id: {
            type: "uuid",
            notNull: true,
            references: '"landlord_profiles"',
            onDelete: "RESTRICT",
        },
        plan_id: {
            type: "uuid",
            references: '"subscription_plans"',
            onDelete: "RESTRICT",
        },
        price_id: {
            type: "uuid",
            references: '"subscription_prices"',
            onDelete: "RESTRICT",
        },
        status: {
            type: "varchar(20)",
            notNull: true,
            default: "pending",
        },
        billing_cycle: {
            type: "varchar(20)",
        },
        start_date: {
            type: "timestamptz",
        },
        current_period_start: {
            type: "timestamptz",
        },
        current_period_end: {
            type: "timestamptz",
        },
        next_billing_date: {
            type: "timestamptz",
        },
        grace_period_days: {
            type: "integer",
            notNull: true,
            default: 7,
        },
        grace_ends_at: {
            type: "timestamptz",
        },
        cancel_at_period_end: {
            type: "boolean",
            notNull: true,
            default: false,
        },
        is_grandfathered: {
            type: "boolean",
            notNull: true,
            default: false,
        },
        grandfathered_at: {
            type: "timestamptz",
        },
        grandfathered_by: {
            type: "uuid",
            references: '"users"',
            onDelete: "SET NULL",
        },
        grandfathering_reason: {
            type: "text",
        },
        custom_unit_limit: {
            type: "integer",
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
        updated_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
    });

    pgm.addConstraint(
        "subscriptions",
        "subscriptions_status_check",
        {
            check: `
                status IN (
                    'pending',
                    'active',
                    'past_due',
                    'cancelled',
                    'expired'
                )
            `,
        }
    );

    pgm.addConstraint(
        "subscriptions",
        "subscriptions_cycle_check",
        {
            check: `
                billing_cycle IS NULL
                OR billing_cycle IN ('monthly', 'annual')
            `,
        }
    );

    pgm.addConstraint(
        "subscriptions",
        "subscriptions_grace_period_check",
        {
            check: "grace_period_days >= 0",
        }
    );

    pgm.addConstraint(
        "subscriptions",
        "subscriptions_custom_limit_check",
        {
            check: `
                custom_unit_limit IS NULL
                OR custom_unit_limit > 0
            `,
        }
    );

    pgm.addConstraint(
        "subscriptions",
        "subscriptions_grandfathering_check",
        {
            check: `
                (
                    is_grandfathered = false
                    AND grandfathered_at IS NULL
                    AND grandfathering_reason IS NULL
                )
                OR
                (
                    is_grandfathered = true
                    AND status = 'active'
                    AND plan_id IS NULL
                    AND price_id IS NULL
                    AND billing_cycle IS NULL
                    AND grandfathered_at IS NOT NULL
                    AND grandfathering_reason IS NOT NULL
                    AND length(trim(grandfathering_reason)) > 0
                )
            `,
        }
    );

    pgm.addConstraint(
        "subscriptions",
        "subscriptions_landlord_unique",
        {
            unique: ["landlord_id"],
        }
    );

    pgm.createIndex("subscriptions", "status");

    pgm.createIndex("subscriptions", "next_billing_date");

    pgm.createIndex("subscriptions", "plan_id");

    // =========================================================
    // 4. SUBSCRIPTION PAYMENTS
    // =========================================================

    pgm.createTable("subscription_payments", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        subscription_id: {
            type: "uuid",
            notNull: true,
            references: '"subscriptions"',
            onDelete: "RESTRICT",
        },
        amount: {
            type: "numeric(12,2)",
            notNull: true,
        },
        currency: {
            type: "varchar(3)",
            notNull: true,
            default: "KES",
        },
        payment_method: {
            type: "varchar(30)",
            notNull: true,
        },
        provider_reference: {
            type: "varchar(150)",
        },
        status: {
            type: "varchar(20)",
            notNull: true,
            default: "pending",
        },
        paid_at: {
            type: "timestamptz",
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
        updated_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
    });

    pgm.addConstraint(
        "subscription_payments",
        "subscription_payments_amount_check",
        {
            check: "amount > 0",
        }
    );

    pgm.addConstraint(
        "subscription_payments",
        "subscription_payments_method_check",
        {
            check: `
                payment_method IN (
                    'mpesa',
                    'card',
                    'bank_transfer',
                    'other'
                )
            `,
        }
    );

    pgm.addConstraint(
        "subscription_payments",
        "subscription_payments_status_check",
        {
            check: `
                status IN (
                    'pending',
                    'successful',
                    'failed',
                    'refunded'
                )
            `,
        }
    );

    // This composite unique key allows invoices to verify
    // that a payment belongs to the same subscription.
    pgm.addConstraint(
        "subscription_payments",
        "subscription_payments_id_subscription_unique",
        {
            unique: ["id", "subscription_id"],
        }
    );

    pgm.createIndex(
        "subscription_payments",
        "provider_reference",
        {
            name: "subscription_payments_provider_reference_unique",
            unique: true,
            where: "provider_reference IS NOT NULL",
        }
    );

    pgm.createIndex(
        "subscription_payments",
        "subscription_id"
    );

    // =========================================================
    // 5. SUBSCRIPTION INVOICES
    // =========================================================

    pgm.createTable("subscription_invoices", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        subscription_id: {
            type: "uuid",
            notNull: true,
            references: '"subscriptions"',
            onDelete: "RESTRICT",
        },
        payment_id: {
            type: "uuid",
        },
        invoice_number: {
            type: "varchar(50)",
            notNull: true,
            unique: true,
        },
        amount_due: {
            type: "numeric(12,2)",
            notNull: true,
        },
        amount_paid: {
            type: "numeric(12,2)",
            notNull: true,
            default: 0,
        },
        currency: {
            type: "varchar(3)",
            notNull: true,
            default: "KES",
        },
        status: {
            type: "varchar(20)",
            notNull: true,
            default: "unpaid",
        },
        due_date: {
            type: "timestamptz",
        },
        issued_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
        paid_at: {
            type: "timestamptz",
        },
    });

    pgm.addConstraint(
        "subscription_invoices",
        "subscription_invoices_amount_check",
        {
            check: `
                amount_due >= 0
                AND amount_paid >= 0
                AND amount_paid <= amount_due
            `,
        }
    );

    pgm.addConstraint(
        "subscription_invoices",
        "subscription_invoices_status_check",
        {
            check: `
                status IN (
                    'unpaid',
                    'partially_paid',
                    'paid',
                    'void'
                )
            `,
        }
    );

    // A payment must belong to the same subscription as its invoice.
pgm.sql(`
    ALTER TABLE subscription_invoices
    ADD CONSTRAINT subscription_invoices_payment_subscription_fk
    FOREIGN KEY (payment_id, subscription_id)
    REFERENCES public.subscription_payments (id, subscription_id)
    ON DELETE RESTRICT;
`);

    pgm.createIndex(
        "subscription_invoices",
        "subscription_id"
    );

    // =========================================================
    // 6. SUBSCRIPTION EVENT HISTORY
    // =========================================================

    pgm.createTable("subscription_events", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        subscription_id: {
            type: "uuid",
            notNull: true,
            references: '"subscriptions"',
            onDelete: "RESTRICT",
        },
        event_type: {
            type: "varchar(50)",
            notNull: true,
        },
        description: {
            type: "text",
        },
        metadata: {
            type: "jsonb",
            notNull: true,
            default: pgm.func("'{}'::jsonb"),
        },
        performed_by: {
            type: "uuid",
            references: '"users"',
            onDelete: "SET NULL",
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("current_timestamp"),
        },
    });

    pgm.createIndex(
        "subscription_events",
        ["subscription_id", "created_at"]
    );

    // =========================================================
    // 7. ENTERPRISE UNIT LIMIT VALIDATION
    // =========================================================
    //
    // A custom Enterprise plan must have a custom unit limit.
    // Standard plans must use their included_units value.
    //
    // This is checked by PostgreSQL, not just the frontend.

    pgm.sql(`
        CREATE FUNCTION validate_subscription_unit_limit()
        RETURNS TRIGGER
        LANGUAGE plpgsql
        AS $$
        DECLARE
            selected_plan_is_custom BOOLEAN;
        BEGIN
            IF NEW.is_grandfathered = true THEN
                IF NEW.custom_unit_limit IS NOT NULL THEN
                    RAISE EXCEPTION
                        'Grandfathered subscriptions cannot have a custom unit limit';
                END IF;

                RETURN NEW;
            END IF;

            IF NEW.plan_id IS NULL THEN
                RAISE EXCEPTION
                    'A non-grandfathered subscription must have a plan';
            END IF;

            SELECT is_custom
            INTO selected_plan_is_custom
            FROM subscription_plans
            WHERE id = NEW.plan_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION
                    'Selected subscription plan does not exist';
            END IF;

            IF selected_plan_is_custom = true
                AND NEW.custom_unit_limit IS NULL THEN
                RAISE EXCEPTION
                    'Enterprise subscriptions require a custom unit limit';
            END IF;

            IF selected_plan_is_custom = false
                AND NEW.custom_unit_limit IS NOT NULL THEN
                RAISE EXCEPTION
                    'Standard subscriptions cannot override their included unit limit';
            END IF;

            RETURN NEW;
        END;
        $$;

        CREATE TRIGGER subscriptions_validate_unit_limit
        BEFORE INSERT OR UPDATE OF
            plan_id,
            custom_unit_limit,
            is_grandfathered
        ON subscriptions
        FOR EACH ROW
        EXECUTE FUNCTION validate_subscription_unit_limit();
    `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
    // Remove the trigger and function first.
    pgm.sql(`
        DROP TRIGGER IF EXISTS subscriptions_validate_unit_limit
        ON subscriptions;

        DROP FUNCTION IF EXISTS validate_subscription_unit_limit();
    `);

    // Remove tables in reverse dependency order.
    pgm.dropTable("subscription_events");
    pgm.dropTable("subscription_invoices");
    pgm.dropTable("subscription_payments");
    pgm.dropTable("subscriptions");
    pgm.dropTable("subscription_prices");
    pgm.dropTable("subscription_plans");
};
