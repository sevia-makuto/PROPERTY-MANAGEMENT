
BEGIN;

-- =====================================================
-- 1. MAINTENANCE HANDLER / ASSIGNMENT
-- =====================================================

ALTER TABLE maintenance_requests
ADD COLUMN IF NOT EXISTS handler_type VARCHAR(30),
ADD COLUMN IF NOT EXISTS assigned_by UUID REFERENCES users(id),
ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS external_worker_name VARCHAR(150),
ADD COLUMN IF NOT EXISTS external_worker_phone VARCHAR(20);

-- Preserve existing property-manager assignments.
UPDATE maintenance_requests
SET handler_type = 'property_manager',
    assigned_at = COALESCE(updated_at, created_at)
WHERE assigned_to IS NOT NULL
  AND handler_type IS NULL;

ALTER TABLE maintenance_requests
ADD CONSTRAINT maintenance_handler_type_check
CHECK (
    handler_type IS NULL
    OR handler_type IN (
        'landlord',
        'property_manager',
        'external_worker'
    )
);

ALTER TABLE maintenance_requests
ADD CONSTRAINT maintenance_handler_consistency_check
CHECK (
    (
        handler_type IS NULL
        AND assigned_to IS NULL
        AND assigned_by IS NULL
        AND assigned_at IS NULL
        AND external_worker_name IS NULL
        AND external_worker_phone IS NULL
    )
    OR
    (
        handler_type IN ('landlord', 'property_manager')
        AND assigned_to IS NOT NULL
        AND external_worker_name IS NULL
        AND external_worker_phone IS NULL
    )
    OR
    (
        handler_type = 'external_worker'
        AND assigned_to IS NULL
        AND external_worker_name IS NOT NULL
        AND LENGTH(TRIM(external_worker_name)) > 0
    )
);

CREATE INDEX idx_maintenance_handler_type
ON maintenance_requests(handler_type);

CREATE INDEX idx_maintenance_assigned_by
ON maintenance_requests(assigned_by);


-- =====================================================
-- 2. MAINTENANCE EXPENSES
-- =====================================================

CREATE TABLE maintenance_expenses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    maintenance_request_id UUID NOT NULL
        REFERENCES maintenance_requests(id)
        ON DELETE RESTRICT,

    description VARCHAR(500) NOT NULL,

    category VARCHAR(30) NOT NULL,

    amount NUMERIC(12,2) NOT NULL,

    currency VARCHAR(3) NOT NULL DEFAULT 'KES',

    expense_date DATE NOT NULL DEFAULT CURRENT_DATE,

    -- Original person or party who paid the supplier.
    paid_by_type VARCHAR(30) NOT NULL,

    paid_by_user_id UUID REFERENCES users(id),

    paid_by_name VARCHAR(150),

    payment_method VARCHAR(30) NOT NULL,

    -- User who recorded the expense.
    recorded_by UUID NOT NULL REFERENCES users(id),

    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Landlord approval workflow.
    approval_status VARCHAR(20) NOT NULL DEFAULT 'pending',

    reviewed_by UUID REFERENCES users(id),

    reviewed_at TIMESTAMPTZ,

    rejection_reason TEXT,

    -- Settlement workflow.
    payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid',

    -- Who recorded payment to the supplier.
    paid_recorded_by UUID REFERENCES users(id),

    paid_at TIMESTAMPTZ,

    -- Who recorded reimbursement of the original payer.
    reimbursed_by UUID REFERENCES users(id),

    reimbursed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT maintenance_expense_description_check
        CHECK (LENGTH(TRIM(description)) > 0),

    CONSTRAINT maintenance_expense_amount_check
        CHECK (amount > 0),

    CONSTRAINT maintenance_expense_currency_check
        CHECK (currency ~ '^[A-Z]{3}$'),

    CONSTRAINT maintenance_expense_category_check
        CHECK (
            category IN (
                'labour',
                'materials',
                'transport',
                'other'
            )
        ),

    CONSTRAINT maintenance_expense_paid_by_type_check
        CHECK (
            paid_by_type IN (
                'landlord',
                'property_manager',
                'external_worker',
                'tenant',
                'other'
            )
        ),

    CONSTRAINT maintenance_expense_payer_check
        CHECK (
            (
                paid_by_type IN (
                    'landlord',
                    'property_manager',
                    'tenant'
                )
                AND paid_by_user_id IS NOT NULL
            )
            OR
            (
                paid_by_type IN (
                    'external_worker',
                    'other'
                )
                AND paid_by_user_id IS NULL
                AND paid_by_name IS NOT NULL
                AND LENGTH(TRIM(paid_by_name)) > 0
            )
        ),

    CONSTRAINT maintenance_expense_payment_method_check
        CHECK (
            payment_method IN (
                'cash',
                'mobile_money',
                'bank_transfer',
                'card',
                'other'
            )
        ),

    CONSTRAINT maintenance_expense_approval_status_check
        CHECK (
            approval_status IN (
                'pending',
                'approved',
                'rejected'
            )
        ),

    CONSTRAINT maintenance_expense_payment_status_check
        CHECK (
            payment_status IN (
                'unpaid',
                'paid',
                'reimbursed'
            )
        ),

    CONSTRAINT maintenance_expense_review_consistency_check
        CHECK (
            (
                approval_status = 'pending'
                AND reviewed_by IS NULL
                AND reviewed_at IS NULL
                AND rejection_reason IS NULL
            )
            OR
            (
                approval_status = 'approved'
                AND reviewed_by IS NOT NULL
                AND reviewed_at IS NOT NULL
                AND rejection_reason IS NULL
            )
            OR
            (
                approval_status = 'rejected'
                AND reviewed_by IS NOT NULL
                AND reviewed_at IS NOT NULL
                AND rejection_reason IS NOT NULL
                AND LENGTH(TRIM(rejection_reason)) > 0
            )
        ),

    CONSTRAINT maintenance_expense_settlement_check
        CHECK (
            (
                payment_status = 'unpaid'
                AND paid_recorded_by IS NULL
                AND paid_at IS NULL
                AND reimbursed_by IS NULL
                AND reimbursed_at IS NULL
            )
            OR
            (
                payment_status = 'paid'
                AND approval_status = 'approved'
                AND paid_recorded_by IS NOT NULL
                AND paid_at IS NOT NULL
                AND reimbursed_by IS NULL
                AND reimbursed_at IS NULL
            )
            OR
            (
                payment_status = 'reimbursed'
                AND approval_status = 'approved'
                AND paid_recorded_by IS NOT NULL
                AND paid_at IS NOT NULL
                AND reimbursed_by IS NOT NULL
                AND reimbursed_at IS NOT NULL
            )
        )
);

-- Expense lookup and reporting indexes.
CREATE INDEX idx_maintenance_expenses_request
ON maintenance_expenses(maintenance_request_id);

CREATE INDEX idx_maintenance_expenses_approval
ON maintenance_expenses(approval_status);

CREATE INDEX idx_maintenance_expenses_payment
ON maintenance_expenses(payment_status);

CREATE INDEX idx_maintenance_expenses_date
ON maintenance_expenses(expense_date DESC);

CREATE INDEX idx_maintenance_expenses_category
ON maintenance_expenses(category);


-- =====================================================
-- 3. EXPENSE RECEIPTS / INVOICES
-- =====================================================

CREATE TABLE maintenance_expense_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    expense_id UUID NOT NULL
        REFERENCES maintenance_expenses(id)
        ON DELETE CASCADE,

    uploaded_by UUID NOT NULL REFERENCES users(id),

    file_name VARCHAR(255) NOT NULL,

    file_key TEXT NOT NULL,

    mime_type VARCHAR(100) NOT NULL,

    file_size_bytes BIGINT NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT maintenance_expense_attachment_size_check
        CHECK (file_size_bytes > 0)
);

CREATE INDEX idx_maintenance_expense_attachments_expense
ON maintenance_expense_attachments(expense_id);


-- =====================================================
-- 4. EXTEND MAINTENANCE ACTIVITY HISTORY
-- =====================================================

ALTER TABLE maintenance_updates
DROP CONSTRAINT IF EXISTS maintenance_updates_type_check;

ALTER TABLE maintenance_updates
ADD CONSTRAINT maintenance_updates_type_check
CHECK (
    update_type IN (
        'comment',
        'status_change',
        'assignment',
        'system',
        'expense_recorded',
        'expense_review',
        'expense_payment',
        'work_completion',
        'tenant_verification'
    )
);

COMMIT;
