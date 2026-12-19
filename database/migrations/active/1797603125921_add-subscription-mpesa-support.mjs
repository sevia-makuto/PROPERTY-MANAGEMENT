
/**
 * Subscription M-Pesa support migration.
 *
 * Safe for databases where the M-Pesa schema already exists.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
    // 1. Add missing M-Pesa reconciliation columns.

    pgm.sql(`
        ALTER TABLE public.subscription_payments
            ADD COLUMN IF NOT EXISTS checkout_request_id VARCHAR(100),
            ADD COLUMN IF NOT EXISTS merchant_request_id VARCHAR(100),
            ADD COLUMN IF NOT EXISTS phone_number VARCHAR(20),
            ADD COLUMN IF NOT EXISTS result_code VARCHAR(20),
            ADD COLUMN IF NOT EXISTS result_description TEXT,
            ADD COLUMN IF NOT EXISTS reconciliation_attempts
                INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS last_reconciliation_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS next_reconciliation_at TIMESTAMPTZ;
    `);

    // 2. Add the reconciliation constraint if missing.

    pgm.sql(`
        DO $$
        BEGIN
            IF NOT EXISTS (
                SELECT 1
                FROM pg_constraint
                WHERE conname =
                    'subscription_payments_reconciliation_attempts_check'
                  AND conrelid =
                    'public.subscription_payments'::regclass
            ) THEN
                ALTER TABLE public.subscription_payments
                    ADD CONSTRAINT
                    subscription_payments_reconciliation_attempts_check
                    CHECK (reconciliation_attempts >= 0);
            END IF;
        END
        $$;
    `);

    // 3. Create callback inbox if it does not exist.

    pgm.sql(`
        CREATE TABLE IF NOT EXISTS
            public.subscription_mpesa_callback_inbox (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                checkout_request_id VARCHAR(100) NOT NULL,
                merchant_request_id VARCHAR(100),
                payload JSONB NOT NULL,
                processing_status VARCHAR(20)
                    NOT NULL DEFAULT 'received',
                received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                processed_at TIMESTAMPTZ,
                last_error TEXT,
                CONSTRAINT
                    subscription_mpesa_callback_inbox_processing_status_check
                    CHECK (
                        processing_status IN (
                            'received',
                            'processed',
                            'failed'
                        )
                    )
            );
    `);

    // 4. Create subscription payment indexes if missing.

    pgm.sql(`
        CREATE UNIQUE INDEX IF NOT EXISTS
            subscription_payments_checkout_request_unique
        ON public.subscription_payments (checkout_request_id)
        WHERE checkout_request_id IS NOT NULL;

        CREATE UNIQUE INDEX IF NOT EXISTS
            subscription_payments_merchant_request_unique
        ON public.subscription_payments (merchant_request_id)
        WHERE merchant_request_id IS NOT NULL;

        CREATE UNIQUE INDEX IF NOT EXISTS
            subscription_payments_provider_reference_unique
        ON public.subscription_payments (provider_reference)
        WHERE provider_reference IS NOT NULL;

        CREATE INDEX IF NOT EXISTS
            subscription_payments_reconciliation_due_idx
        ON public.subscription_payments (next_reconciliation_at)
        WHERE status = 'pending'
          AND checkout_request_id IS NOT NULL
          AND next_reconciliation_at IS NOT NULL;
    `);

    // 5. Handle callback inbox indexes safely.
    //
    // Existing inbox belongs to postgres. If all required indexes
    // already exist, no ownership change is necessary.
    //
    // On a fresh installation, this migration creates the table,
    // owns it, and can create the indexes.

    pgm.sql(`
        DO $$
        DECLARE
            inbox_owner_is_current_user BOOLEAN;
        BEGIN
            SELECT c.relowner = (
                SELECT oid
                FROM pg_roles
                WHERE rolname = current_user
            )
            INTO inbox_owner_is_current_user
            FROM pg_class c
            WHERE c.oid =
                'public.subscription_mpesa_callback_inbox'::regclass;

            IF inbox_owner_is_current_user THEN

                EXECUTE '
                    CREATE INDEX IF NOT EXISTS
                        idx_subscription_mpesa_inbox_checkout
                    ON public.subscription_mpesa_callback_inbox
                        (checkout_request_id)
                ';

                EXECUTE '
                    CREATE INDEX IF NOT EXISTS
                        idx_subscription_mpesa_inbox_status
                    ON public.subscription_mpesa_callback_inbox
                        (processing_status)
                ';

                EXECUTE '
                    CREATE UNIQUE INDEX IF NOT EXISTS
                        uq_subscription_mpesa_inbox_checkout
                    ON public.subscription_mpesa_callback_inbox
                        (checkout_request_id)
                ';

            ELSE
                IF to_regclass(
                    'public.idx_subscription_mpesa_inbox_checkout'
                ) IS NULL
                OR to_regclass(
                    'public.idx_subscription_mpesa_inbox_status'
                ) IS NULL
                OR to_regclass(
                    'public.uq_subscription_mpesa_inbox_checkout'
                ) IS NULL THEN
                    RAISE EXCEPTION
                        'Callback inbox indexes are missing and current user does not own the table.';
                END IF;
            END IF;
        END
        $$;
    `);
};

/**
 * Intentionally non-destructive rollback.
 *
 * These objects may contain payment history created before
 * this migration was recorded.
 *
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
    // Preserve existing M-Pesa schema and payment records.
};
