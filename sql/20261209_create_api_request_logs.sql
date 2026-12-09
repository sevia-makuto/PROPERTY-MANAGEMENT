
-- ==========================================
-- MANAGEASY API REQUEST LOGS
-- ==========================================

CREATE TABLE IF NOT EXISTS api_request_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID REFERENCES users(id)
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

-- ==========================================
-- INDEXES
-- ==========================================

CREATE INDEX IF NOT EXISTS idx_api_request_logs_user
ON api_request_logs(user_id);

CREATE INDEX IF NOT EXISTS idx_api_request_logs_created
ON api_request_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_request_logs_method
ON api_request_logs(method);

CREATE INDEX IF NOT EXISTS idx_api_request_logs_status
ON api_request_logs(status_code);

CREATE INDEX IF NOT EXISTS idx_api_request_logs_user_created
ON api_request_logs(user_id, created_at DESC);
