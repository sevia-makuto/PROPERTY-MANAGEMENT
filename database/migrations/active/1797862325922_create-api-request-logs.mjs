
/**
 * Create API request logs.
 *
 * Stores HTTP request activity for auditing and monitoring.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
    pgm.sql(`
        CREATE TABLE IF NOT EXISTS public.api_request_logs (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

            user_id UUID REFERENCES public.users(id)
                ON DELETE SET NULL,

            method VARCHAR(10) NOT NULL,

            endpoint TEXT NOT NULL,

            status_code INTEGER NOT NULL
                CHECK (status_code BETWEEN 100 AND 599),

            duration_ms INTEGER NOT NULL
                CHECK (duration_ms >= 0),

            ip_address INET,

            user_agent TEXT,

            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_api_request_logs_user
        ON public.api_request_logs(user_id);

        CREATE INDEX IF NOT EXISTS idx_api_request_logs_created
        ON public.api_request_logs(created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_api_request_logs_method
        ON public.api_request_logs(method);

        CREATE INDEX IF NOT EXISTS idx_api_request_logs_status
        ON public.api_request_logs(status_code);

        CREATE INDEX IF NOT EXISTS idx_api_request_logs_user_created
        ON public.api_request_logs(user_id, created_at DESC);
    `);
};

/**
 * Rollback.
 *
 * Removes the API request logging table and its indexes.
 */
export const down = (pgm) => {
    pgm.sql(`
        DROP TABLE IF EXISTS public.api_request_logs;
    `);
};
