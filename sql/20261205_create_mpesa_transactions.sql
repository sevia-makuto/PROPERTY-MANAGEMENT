BEGIN;

CREATE TABLE mpesa_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    payment_id UUID NOT NULL
        REFERENCES payments(id)
        ON DELETE RESTRICT,

    merchant_request_id VARCHAR(150),
    checkout_request_id VARCHAR(150),
    mpesa_receipt_number VARCHAR(100),

    phone_number VARCHAR(20) NOT NULL,
    amount NUMERIC(12, 2) NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'initiated',

    result_code VARCHAR(30),
    result_description TEXT,

    request_response JSONB,
    callback_payload JSONB,

    callback_received_at TIMESTAMPTZ,
    processed_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT mpesa_transaction_amount_positive
        CHECK (amount > 0),

    CONSTRAINT mpesa_transaction_status_check
        CHECK (
            status IN (
                'initiated',
                'pending',
                'successful',
                'failed'
            )
        )
);

-- A Daraja merchant request ID must identify one attempt.
CREATE UNIQUE INDEX mpesa_merchant_request_id_unique
    ON mpesa_transactions (merchant_request_id)
    WHERE merchant_request_id IS NOT NULL;

-- A checkout request ID must identify one STK Push attempt.
CREATE UNIQUE INDEX mpesa_checkout_request_id_unique
    ON mpesa_transactions (checkout_request_id)
    WHERE checkout_request_id IS NOT NULL;

-- An M-Pesa receipt must not be recorded twice.
CREATE UNIQUE INDEX mpesa_receipt_number_unique
    ON mpesa_transactions (mpesa_receipt_number)
    WHERE mpesa_receipt_number IS NOT NULL;

-- Only one successful STK attempt can belong to a payment.
CREATE UNIQUE INDEX mpesa_one_successful_attempt_per_payment
    ON mpesa_transactions (payment_id)
    WHERE status = 'successful';

-- Makes it easier to retrieve attempts belonging to a payment.
CREATE INDEX mpesa_transactions_payment_id_idx
    ON mpesa_transactions (payment_id);

-- Makes it easier to find transactions by status.
CREATE INDEX mpesa_transactions_status_idx
    ON mpesa_transactions (status);

COMMENT ON TABLE mpesa_transactions IS
    'Tracks individual Safaricom Daraja STK Push attempts for payments.';

COMMIT;
