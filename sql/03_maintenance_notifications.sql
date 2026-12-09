
BEGIN;

-- =========================================
-- 1. EXTEND EXISTING MAINTENANCE REQUESTS
-- =========================================

ALTER TABLE maintenance_requests
ADD COLUMN IF NOT EXISTS category VARCHAR(50)
NOT NULL DEFAULT 'other';

ALTER TABLE maintenance_requests
ADD COLUMN IF NOT EXISTS resolution_notes TEXT;

ALTER TABLE maintenance_requests
ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

ALTER TABLE maintenance_requests
ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;

-- =========================================
-- 2. MAINTENANCE REQUEST UPDATES
-- =========================================

CREATE TABLE IF NOT EXISTS maintenance_updates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    maintenance_request_id UUID NOT NULL
        REFERENCES maintenance_requests(id)
        ON DELETE CASCADE,

    user_id UUID NOT NULL
        REFERENCES users(id),

    update_type VARCHAR(30) NOT NULL DEFAULT 'comment',

    message TEXT NOT NULL,

    previous_status VARCHAR(20),

    new_status VARCHAR(20),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT maintenance_updates_type_check
    CHECK (
        update_type IN (
            'comment',
            'status_change',
            'assignment',
            'system'
        )
    ),

    CONSTRAINT maintenance_updates_previous_status_check
    CHECK (
        previous_status IS NULL OR previous_status IN (
            'open',
            'assigned',
            'in_progress',
            'resolved',
            'closed',
            'rejected'
        )
    ),

    CONSTRAINT maintenance_updates_new_status_check
    CHECK (
        new_status IS NULL OR new_status IN (
            'open',
            'assigned',
            'in_progress',
            'resolved',
            'closed',
            'rejected'
        )
    )
);

-- =========================================
-- 3. MAINTENANCE ATTACHMENTS
-- =========================================

CREATE TABLE IF NOT EXISTS maintenance_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    maintenance_request_id UUID NOT NULL
        REFERENCES maintenance_requests(id)
        ON DELETE CASCADE,

    uploaded_by UUID NOT NULL
        REFERENCES users(id),

    file_name VARCHAR(255) NOT NULL,

    file_key TEXT NOT NULL,

    mime_type VARCHAR(100) NOT NULL,

    file_size_bytes BIGINT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT maintenance_attachment_size_check
    CHECK (file_size_bytes > 0)
);

-- =========================================
-- 4. EXTEND EXISTING NOTIFICATIONS
-- =========================================

ALTER TABLE notifications
ADD COLUMN IF NOT EXISTS notification_type VARCHAR(50)
NOT NULL DEFAULT 'general';

ALTER TABLE notifications
ADD COLUMN IF NOT EXISTS entity_type VARCHAR(50);

ALTER TABLE notifications
ADD COLUMN IF NOT EXISTS entity_id UUID;

ALTER TABLE notifications
ADD COLUMN IF NOT EXISTS action_url TEXT;

-- =========================================
-- 5. INDEXES
-- =========================================

CREATE INDEX IF NOT EXISTS idx_maintenance_status
ON maintenance_requests(status);

CREATE INDEX IF NOT EXISTS idx_maintenance_assigned_to
ON maintenance_requests(assigned_to);

CREATE INDEX IF NOT EXISTS idx_maintenance_created_at
ON maintenance_requests(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_maintenance_updates_request
ON maintenance_updates(maintenance_request_id, created_at);

CREATE INDEX IF NOT EXISTS idx_maintenance_attachments_request
ON maintenance_attachments(maintenance_request_id);

CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
ON notifications(user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_entity
ON notifications(entity_type, entity_id);

COMMIT;
