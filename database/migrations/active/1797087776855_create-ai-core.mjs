
export const up = (pgm) => {
    pgm.sql(`
        -- =====================================================
        -- 1. EXTEND EXISTING AI CONVERSATIONS
        -- =====================================================

        ALTER TABLE ai_conversations
            ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ;

        CREATE INDEX IF NOT EXISTS idx_ai_conversations_user
            ON ai_conversations(user_id, updated_at DESC);


        -- =====================================================
        -- 2. EXTEND EXISTING AI MESSAGES
        -- Preserve tool_name, tool_call_id and metadata.
        -- =====================================================

        ALTER TABLE ai_messages
            ADD COLUMN IF NOT EXISTS provider_response_id TEXT,
            ADD COLUMN IF NOT EXISTS provider_payload JSONB
                NOT NULL DEFAULT '{}'::jsonb,
            ADD COLUMN IF NOT EXISTS token_input INTEGER,
            ADD COLUMN IF NOT EXISTS token_output INTEGER;

        ALTER TABLE ai_messages
            DROP CONSTRAINT IF EXISTS ai_messages_role_check;

        ALTER TABLE ai_messages
            ADD CONSTRAINT ai_messages_role_check
            CHECK (
                role IN (
                    'system',
                    'developer',
                    'user',
                    'assistant',
                    'tool'
                )
            );

        ALTER TABLE ai_messages
            ADD CONSTRAINT ai_messages_token_input_check
            CHECK (token_input IS NULL OR token_input >= 0);

        ALTER TABLE ai_messages
            ADD CONSTRAINT ai_messages_token_output_check
            CHECK (token_output IS NULL OR token_output >= 0);

        CREATE INDEX IF NOT EXISTS idx_ai_messages_conversation
            ON ai_messages(conversation_id, created_at, id);


        -- =====================================================
        -- 3. AI MESSAGE SOURCES
        -- =====================================================

        CREATE TABLE ai_message_sources (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

            message_id UUID NOT NULL
                REFERENCES ai_messages(id) ON DELETE CASCADE,

            source_type VARCHAR(30) NOT NULL
                CHECK (source_type IN (
                    'database',
                    'knowledge_base',
                    'external',
                    'general_knowledge'
                )),

            source_reference TEXT,
            title TEXT,
            source_url TEXT,
            excerpt TEXT,

            metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX idx_ai_message_sources_message
            ON ai_message_sources(message_id);


        -- =====================================================
        -- 4. AI TOOL EXECUTIONS
        -- =====================================================

        CREATE TABLE ai_tool_executions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

            conversation_id UUID NOT NULL
                REFERENCES ai_conversations(id) ON DELETE CASCADE,

            message_id UUID
                REFERENCES ai_messages(id) ON DELETE SET NULL,

            requested_by UUID NOT NULL
                REFERENCES users(id) ON DELETE RESTRICT,

            tool_name VARCHAR(150) NOT NULL,

            arguments JSONB NOT NULL DEFAULT '{}'::jsonb,
            result JSONB,

            status VARCHAR(30) NOT NULL DEFAULT 'proposed'
                CHECK (status IN (
                    'proposed',
                    'pending_approval',
                    'approved',
                    'rejected',
                    'executing',
                    'succeeded',
                    'failed',
                    'cancelled'
                )),

            error_message TEXT,

            idempotency_key UUID NOT NULL UNIQUE,

            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            started_at TIMESTAMPTZ,
            completed_at TIMESTAMPTZ
        );

        CREATE INDEX idx_ai_tool_executions_conversation
            ON ai_tool_executions(conversation_id, created_at DESC);

        CREATE INDEX idx_ai_tool_executions_user
            ON ai_tool_executions(requested_by, created_at DESC);

        CREATE INDEX idx_ai_tool_executions_status
            ON ai_tool_executions(status);


        -- =====================================================
        -- 5. AI APPROVALS
        -- =====================================================

        CREATE TABLE ai_approvals (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

            tool_execution_id UUID NOT NULL UNIQUE
                REFERENCES ai_tool_executions(id) ON DELETE CASCADE,

            requested_by UUID NOT NULL
                REFERENCES users(id) ON DELETE RESTRICT,

            decided_by UUID
                REFERENCES users(id) ON DELETE RESTRICT,

            status VARCHAR(20) NOT NULL DEFAULT 'pending'
                CHECK (status IN (
                    'pending',
                    'approved',
                    'rejected',
                    'expired'
                )),

            approval_details JSONB NOT NULL DEFAULT '{}'::jsonb,

            rejection_reason TEXT,

            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL,

            decided_at TIMESTAMPTZ,

            CONSTRAINT ai_approvals_decision_check
            CHECK (
                (status = 'pending' AND decided_at IS NULL)
                OR
                (status <> 'pending' AND decided_at IS NOT NULL)
            )
        );

        CREATE INDEX idx_ai_approvals_requester
            ON ai_approvals(requested_by, created_at DESC);

        CREATE INDEX idx_ai_approvals_status
            ON ai_approvals(status, expires_at);
    `);
};


export const down = (pgm) => {
    pgm.sql(`
        -- Remove only tables created by this migration.

        DROP TABLE IF EXISTS ai_approvals;
        DROP TABLE IF EXISTS ai_tool_executions;
        DROP TABLE IF EXISTS ai_message_sources;

        -- Restore the original message role restriction.

        ALTER TABLE ai_messages
            DROP CONSTRAINT IF EXISTS ai_messages_token_input_check;

        ALTER TABLE ai_messages
            DROP CONSTRAINT IF EXISTS ai_messages_token_output_check;

        ALTER TABLE ai_messages
            DROP CONSTRAINT IF EXISTS ai_messages_role_check;

        ALTER TABLE ai_messages
            ADD CONSTRAINT ai_messages_role_check
            CHECK (
                role IN ('user', 'assistant', 'tool')
            );

        -- Remove only columns added by this migration.

        ALTER TABLE ai_messages
            DROP COLUMN IF EXISTS provider_response_id,
            DROP COLUMN IF EXISTS provider_payload,
            DROP COLUMN IF EXISTS token_input,
            DROP COLUMN IF EXISTS token_output;

        ALTER TABLE ai_conversations
            DROP COLUMN IF EXISTS last_message_at;

        DROP INDEX IF EXISTS idx_ai_messages_conversation;
        DROP INDEX IF EXISTS idx_ai_conversations_user;
    `);
};
