
-- ==========================================
-- MANAGEASY: HELP & SUPPORT MODULE
-- ==========================================

-- 1. Ticket number sequence
CREATE SEQUENCE IF NOT EXISTS support_ticket_number_seq
    START WITH 1
    INCREMENT BY 1;


-- 2. Support tickets
CREATE TABLE IF NOT EXISTS support_tickets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    ticket_number VARCHAR(30) NOT NULL UNIQUE
        DEFAULT (
            'SUP-' || LPAD(
                NEXTVAL('support_ticket_number_seq')::TEXT,
                6,
                '0'
            )
        ),

    submitted_by UUID NOT NULL,
    assigned_to UUID,

    subject VARCHAR(200) NOT NULL,
    category VARCHAR(50) NOT NULL,
    description TEXT NOT NULL,

    priority VARCHAR(20) NOT NULL DEFAULT 'normal',
    status VARCHAR(30) NOT NULL DEFAULT 'open',

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT support_tickets_submitted_by_fkey
        FOREIGN KEY (submitted_by)
        REFERENCES users(id),

    CONSTRAINT support_tickets_assigned_to_fkey
        FOREIGN KEY (assigned_to)
        REFERENCES users(id),

    CONSTRAINT support_tickets_subject_check
        CHECK (LENGTH(TRIM(subject)) > 0),

    CONSTRAINT support_tickets_description_check
        CHECK (LENGTH(TRIM(description)) > 0),

    CONSTRAINT support_tickets_category_check
        CHECK (category IN (
            'account_login',
            'property_management',
            'tenants',
            'leases',
            'rent_payments',
            'maintenance_module',
            'technical_issue',
            'other'
        )),

    CONSTRAINT support_tickets_priority_check
        CHECK (priority IN (
            'low',
            'normal',
            'high',
            'urgent'
        )),

    CONSTRAINT support_tickets_status_check
        CHECK (status IN (
            'open',
            'in_progress',
            'waiting_for_user',
            'resolved',
            'closed'
        ))
);


-- 3. Support ticket messages / conversations
CREATE TABLE IF NOT EXISTS support_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    ticket_id UUID NOT NULL,
    sender_id UUID NOT NULL,

    message TEXT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT support_messages_ticket_fkey
        FOREIGN KEY (ticket_id)
        REFERENCES support_tickets(id)
        ON DELETE CASCADE,

    CONSTRAINT support_messages_sender_fkey
        FOREIGN KEY (sender_id)
        REFERENCES users(id),

    CONSTRAINT support_messages_message_check
        CHECK (LENGTH(TRIM(message)) > 0)
);


-- 4. Help centre articles and FAQs
CREATE TABLE IF NOT EXISTS support_articles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    title VARCHAR(200) NOT NULL,
    category VARCHAR(50) NOT NULL,
    content TEXT NOT NULL,

    is_published BOOLEAN NOT NULL DEFAULT FALSE,

    created_by UUID NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT support_articles_author_fkey
        FOREIGN KEY (created_by)
        REFERENCES users(id),

    CONSTRAINT support_articles_title_check
        CHECK (LENGTH(TRIM(title)) > 0),

    CONSTRAINT support_articles_content_check
        CHECK (LENGTH(TRIM(content)) > 0)
);


-- ==========================================
-- INDEXES
-- ==========================================

CREATE INDEX IF NOT EXISTS idx_support_tickets_submitted_by
    ON support_tickets(submitted_by);

CREATE INDEX IF NOT EXISTS idx_support_tickets_assigned_to
    ON support_tickets(assigned_to);

CREATE INDEX IF NOT EXISTS idx_support_tickets_status
    ON support_tickets(status);

CREATE INDEX IF NOT EXISTS idx_support_tickets_created_at
    ON support_tickets(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_messages_ticket
    ON support_messages(ticket_id, created_at);

CREATE INDEX IF NOT EXISTS idx_support_articles_published
    ON support_articles(is_published, category);


-- ==========================================
-- END OF MIGRATION
-- ==========================================
