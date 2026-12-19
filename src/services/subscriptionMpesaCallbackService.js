const pool = require("../config/db");

const {
    normalizePhoneNumber,
} = require("./mpesaService");

function createError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function getCallbackMetadata(callback) {
    const items = callback?.CallbackMetadata?.Item || [];
    const metadata = {};

    for (const item of items) {
        if (item?.Name) {
            metadata[item.Name] = item.Value;
        }
    }

    return metadata;
}

function normalizeAmount(value) {
    const amount = Number(value);

    if (
        !Number.isFinite(amount) ||
        !Number.isSafeInteger(amount) ||
        amount <= 0
    ) {
        return null;
    }

    return amount;
}

/*
 * Build a consistent representation of the important callback
 * information. Object property order and metadata item order
 * do not affect the comparison.
 */
function getCallbackFingerprint(payload) {
    const callback = payload?.Body?.stkCallback;

    if (!callback || typeof callback !== "object") {
        return null;
    }

    const metadata = getCallbackMetadata(callback);

    const normalizedMetadata = Object.keys(metadata)
        .sort()
        .reduce((result, key) => {
            const value = metadata[key];

            result[key] =
                value === undefined || value === null
                    ? null
                    : String(value);

            return result;
        }, {});

    return JSON.stringify({
        checkoutRequestId: String(
            callback.CheckoutRequestID || ""
        ),
        merchantRequestId: String(
            callback.MerchantRequestID || ""
        ),
        resultCode: String(
            callback.ResultCode ?? ""
        ),
        resultDescription: String(
            callback.ResultDesc || ""
        ),
        metadata: normalizedMetadata,
    });
}

function callbacksMatch(firstPayload, secondPayload) {
    const first = getCallbackFingerprint(firstPayload);
    const second = getCallbackFingerprint(secondPayload);

    return first !== null && second !== null && first === second;
}

async function markInboxProcessed(client, checkoutRequestId) {
    const result = await client.query(
        `
        UPDATE subscription_mpesa_callback_inbox
        SET
            processing_status = 'processed',
            processed_at = NOW(),
            last_error = NULL
        WHERE checkout_request_id = $1
          AND processing_status <> 'processed'
        `,
        [checkoutRequestId]
    );

    return result.rowCount;
}

async function markInboxFailed(checkoutRequestId, errorMessage) {
    await pool.query(
        `
        UPDATE subscription_mpesa_callback_inbox
        SET
            processing_status = 'failed',
            last_error = $2
        WHERE checkout_request_id = $1
          AND processing_status <> 'processed'
        `,
        [
            checkoutRequestId,
            String(errorMessage).slice(0, 2000),
        ]
    );
}

async function recordSubscriptionEvent(
    client,
    subscriptionId,
    eventType,
    description,
    metadata
) {
    await client.query(
        `
        INSERT INTO subscription_events (
            subscription_id,
            event_type,
            description,
            metadata
        )
        VALUES ($1, $2, $3, $4::jsonb)
        `,
        [
            subscriptionId,
            eventType,
            description,
            JSON.stringify(metadata),
        ]
    );
}

/*
 * Record a payment that Safaricom confirms was successful,
 * but which cannot safely activate or renew the subscription.
 *
 * The money received must not disappear from the payment records.
 * The invoice is recorded as paid, but the subscription is not
 * automatically changed.
 */
async function recordSuccessfulPaymentForManualReview(
    client,
    payment,
    invoice,
    callbackData
) {
    const updatePayment = await client.query(
        `
        UPDATE subscription_payments
        SET
            status = 'successful',
            provider_reference = $1,
            result_code = '0',
            result_description = $2,
            paid_at = NOW(),
            next_reconciliation_at = NULL,
            updated_at = NOW()
        WHERE id = $3
          AND status = 'pending'
        `,
        [
            callbackData.receipt,
            callbackData.description,
            payment.payment_id,
        ]
    );

    if (updatePayment.rowCount !== 1) {
        throw createError(
            "The successful payment could not be recorded for manual review."
        );
    }

    const updateInvoice = await client.query(
        `
        UPDATE subscription_invoices
        SET
            amount_paid = amount_due,
            status = 'paid',
            paid_at = NOW()
        WHERE id = $1
          AND payment_id = $2
          AND status = 'unpaid'
        `,
        [
            invoice.invoice_id,
            payment.payment_id,
        ]
    );

    if (updateInvoice.rowCount !== 1) {
        throw createError(
            "The paid invoice could not be recorded for manual review."
        );
    }

    await recordSubscriptionEvent(
        client,
        payment.subscription_id,
        "subscription_payment_manual_review",
        "M-Pesa confirmed payment, but automatic subscription activation requires manual review.",
        {
            payment_id: payment.payment_id,
            invoice_id: invoice.invoice_id,
            checkout_request_id: callbackData.checkoutRequestId,
            receipt_number: callbackData.receipt,
            amount: callbackData.amount,
            currency: payment.currency,
            reason: callbackData.manualReviewReason,
        }
    );

    await markInboxProcessed(
        client,
        callbackData.checkoutRequestId
    );

    return {
        status: "manual_review",
        duplicate: false,
        paymentId: payment.payment_id,
        reason: callbackData.manualReviewReason,
    };
}

/**
 * Process a Safaricom subscription callback.
 *
 * Payment, invoice, subscription, event and inbox changes
 * are committed in one database transaction.
 */
async function processSubscriptionMpesaCallback(payload) {
    const incomingCallback = payload?.Body?.stkCallback;

    if (
        !incomingCallback ||
        typeof incomingCallback !== "object" ||
        !incomingCallback.CheckoutRequestID ||
        incomingCallback.ResultCode === undefined ||
        incomingCallback.ResultCode === null
    ) {
        throw createError("Invalid M-Pesa subscription callback.");
    }

    const checkoutRequestId = String(
        incomingCallback.CheckoutRequestID
    );

    const incomingMerchantRequestId =
        incomingCallback.MerchantRequestID
            ? String(incomingCallback.MerchantRequestID)
            : null;

    if (
        checkoutRequestId.length > 100 ||
        (
            incomingMerchantRequestId &&
            incomingMerchantRequestId.length > 100
        )
    ) {
        throw createError("Invalid M-Pesa callback identifiers.");
    }

    const incomingResultCode = String(
        incomingCallback.ResultCode
    );

    if (!/^\d+$/.test(incomingResultCode)) {
        throw createError(
            "Invalid M-Pesa transaction result code."
        );
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        /*
         * 1. Ensure the inbox record exists.
         *
         * The unique checkout_request_id constraint prevents
         * two inbox records for the same STK request.
         */
        await client.query(
            `
            INSERT INTO subscription_mpesa_callback_inbox (
                checkout_request_id,
                merchant_request_id,
                payload,
                processing_status
            )
            VALUES ($1, $2, $3::jsonb, 'received')
            ON CONFLICT (checkout_request_id) DO NOTHING
            `,
            [
                checkoutRequestId,
                incomingMerchantRequestId,
                JSON.stringify(payload),
            ]
        );

        /*
         * 2. Re-read and lock the inbox record.
         *
         * This is important even after ON CONFLICT DO NOTHING:
         * another request may have inserted the record first.
         */
        const inboxResult = await client.query(
            `
            SELECT
                checkout_request_id,
                merchant_request_id,
                payload,
                processing_status
            FROM subscription_mpesa_callback_inbox
            WHERE checkout_request_id = $1
            FOR UPDATE
            `,
            [checkoutRequestId]
        );

        if (inboxResult.rows.length !== 1) {
            throw createError(
                "M-Pesa callback could not be stored in the inbox."
            );
        }

        const inbox = inboxResult.rows[0];

        /*
         * 3. Compare the new callback with the original callback.
         *
         * Never silently accept a different callback for an
         * existing checkout request.
         */
        if (!callbacksMatch(inbox.payload, payload)) {
            throw createError(
                "Conflicting M-Pesa callback received for this checkout request. Manual reconciliation is required."
            );
        }

        if (
            inbox.merchant_request_id &&
            incomingMerchantRequestId &&
            inbox.merchant_request_id !== incomingMerchantRequestId
        ) {
            throw createError(
                "Callback merchant identifier conflicts with the stored callback."
            );
        }

        if (inbox.processing_status === "processed") {
            await client.query("COMMIT");

            return {
                status: "already_processed",
                duplicate: true,
            };
        }

        /*
         * Always use the original stored payload.
         */
        const authoritativePayload = inbox.payload;
        const callback = authoritativePayload?.Body?.stkCallback;

        if (
            !callback ||
            String(callback.CheckoutRequestID) !== checkoutRequestId ||
            callback.ResultCode === undefined ||
            callback.ResultCode === null
        ) {
            throw createError(
                "Stored M-Pesa callback is invalid."
            );
        }

        const merchantRequestId = callback.MerchantRequestID
            ? String(callback.MerchantRequestID)
            : null;

        const resultCode = String(callback.ResultCode);

        if (!/^\d+$/.test(resultCode)) {
            throw createError(
                "Stored M-Pesa result code is invalid."
            );
        }

        const resultDescription = String(
            callback.ResultDesc || ""
        ).slice(0, 500);

        const metadata = getCallbackMetadata(callback);

        const receipt = metadata.MpesaReceiptNumber
            ? String(metadata.MpesaReceiptNumber).trim()
            : null;

        const amount =
            metadata.Amount !== undefined
                ? normalizeAmount(metadata.Amount)
                : null;

       let phone = null;

if (metadata.PhoneNumber !== undefined) {
    try {
        phone = normalizePhoneNumber(
            String(metadata.PhoneNumber)
        );
    } catch (error) {
        throw createError(
            "Invalid phone number received in M-Pesa callback. Manual reconciliation is required."
        );
    }
}

        /*
         * 4. Find and lock the subscription payment and subscription.
         */
        const paymentResult = await client.query(
            `
            SELECT
                sp.id AS payment_id,
                sp.subscription_id,
                sp.amount AS payment_amount,
                sp.currency,
                sp.payment_method,
                sp.status AS payment_status,
                sp.checkout_request_id,
                sp.merchant_request_id,
                sp.phone_number,
                sp.provider_reference,
                sp.result_code,

                s.status AS subscription_status,
                s.billing_cycle,
                s.is_grandfathered,
                s.cancel_at_period_end,
                s.current_period_end

            FROM subscription_payments sp

            JOIN subscriptions s
                ON s.id = sp.subscription_id

            WHERE sp.checkout_request_id = $1

            FOR UPDATE OF sp, s
            `,
            [checkoutRequestId]
        );

        /*
         * The callback may arrive before the payment record
         * can be matched. Keep it in the inbox for replay.
         */
        if (paymentResult.rows.length === 0) {
            await client.query("COMMIT");

            return {
                status: "stored_for_matching",
                duplicate: false,
                paymentId: null,
            };
        }

        const payment = paymentResult.rows[0];

        /*
         * 5. Verify payment identity.
         */
        if (payment.payment_method !== "mpesa") {
            throw createError(
                "The checkout identifier does not belong to an M-Pesa payment."
            );
        }

        if (
            !payment.merchant_request_id ||
            !merchantRequestId ||
            payment.merchant_request_id !== merchantRequestId
        ) {
            throw createError(
                "M-Pesa merchant request identifier mismatch."
            );
        }

        /*
         * 6. Handle payments that already have a final status.
         */
        if (
            payment.payment_status === "successful" ||
            payment.payment_status === "failed" ||
            payment.payment_status === "refunded"
        ) {
            const sameOutcome =
                payment.result_code === resultCode &&
                (
                    resultCode !== "0" ||
                    (
                        payment.provider_reference === receipt &&
                        payment.provider_reference !== null
                    )
                );

            if (!sameOutcome) {
                throw createError(
                    "Conflicting M-Pesa callback for a terminal payment. Manual reconciliation is required."
                );
            }

            await markInboxProcessed(
                client,
                checkoutRequestId
            );

            await client.query("COMMIT");

            return {
                status: payment.payment_status,
                duplicate: true,
                paymentId: payment.payment_id,
            };
        }

        if (payment.payment_status !== "pending") {
            throw createError(
                "Subscription payment is not pending."
            );
        }

        /*
         * 7. Lock the invoice associated with this payment.
         */
        const invoiceResult = await client.query(
            `
            SELECT
                id AS invoice_id,
                invoice_number,
                amount_due,
                amount_paid,
                currency,
                status AS invoice_status

            FROM subscription_invoices

            WHERE payment_id = $1
              AND subscription_id = $2

            FOR UPDATE
            `,
            [
                payment.payment_id,
                payment.subscription_id,
            ]
        );

        if (invoiceResult.rows.length !== 1) {
            throw createError(
                "The payment must have exactly one linked invoice."
            );
        }

        const invoice = invoiceResult.rows[0];

        if (invoice.invoice_status !== "unpaid") {
            throw createError(
                "The subscription invoice is not available for payment."
            );
        }

        /*
         * 8. Handle a definitive failed payment.
         */
        if (resultCode !== "0") {
            const failedPayment = await client.query(
                `
                UPDATE subscription_payments
                SET
                    status = 'failed',
                    result_code = $1,
                    result_description = $2,
                    next_reconciliation_at = NULL,
                    updated_at = NOW()
                WHERE id = $3
                  AND status = 'pending'
                `,
                [
                    resultCode,
                    resultDescription ||
                        "The M-Pesa subscription payment was unsuccessful.",
                    payment.payment_id,
                ]
            );

            if (failedPayment.rowCount !== 1) {
                throw createError(
                    "Payment failure could not be recorded."
                );
            }

            const releaseInvoice = await client.query(
                `
                UPDATE subscription_invoices
                SET payment_id = NULL
                WHERE id = $1
                  AND payment_id = $2
                  AND status = 'unpaid'
                `,
                [
                    invoice.invoice_id,
                    payment.payment_id,
                ]
            );

            if (releaseInvoice.rowCount !== 1) {
                throw createError(
                    "The unpaid invoice could not be released."
                );
            }

            await recordSubscriptionEvent(
                client,
                payment.subscription_id,
                "subscription_payment_failed",
                "The M-Pesa subscription payment was unsuccessful.",
                {
                    payment_id: payment.payment_id,
                    invoice_id: invoice.invoice_id,
                    checkout_request_id: checkoutRequestId,
                    result_code: resultCode,
                    result_description: resultDescription,
                }
            );

            await markInboxProcessed(
                client,
                checkoutRequestId
            );

            await client.query("COMMIT");

            return {
                status: "failed",
                duplicate: false,
                paymentId: payment.payment_id,
            };
        }

        /*
         * 9. Validate successful callback metadata.
         */
        if (
            !receipt ||
            receipt.length > 50 ||
            /\s/.test(receipt) ||
            amount === null ||
            !phone
        ) {
            throw createError(
                "Successful M-Pesa callback is missing valid payment metadata."
            );
        }

        const paymentAmount = Number(payment.payment_amount);
        const invoiceAmount = Number(invoice.amount_due);

        if (
            !Number.isSafeInteger(paymentAmount) ||
            !Number.isSafeInteger(invoiceAmount) ||
            paymentAmount <= 0 ||
            invoiceAmount <= 0
        ) {
            throw createError(
                "The stored subscription payment or invoice amount is invalid for M-Pesa."
            );
        }

        /*
         * 10. Verify amount, currency and phone number.
         */
        if (
            amount !== paymentAmount ||
            amount !== invoiceAmount ||
            payment.currency !== "KES" ||
            invoice.currency !== "KES" ||
            payment.phone_number !== phone
        ) {
            throw createError(
                "M-Pesa payment details do not match the subscription invoice. Manual reconciliation is required."
            );
        }

        /*
         * At this point, Safaricom has reported success and
         * the receipt, amount, currency and phone match.
         *
         * Do not discard this successful payment merely because
         * the subscription needs manual attention.
         */
        const callbackData = {
            checkoutRequestId,
            receipt,
            amount,
            description: resultDescription,
        };

        /*
         * 11. Determine whether automatic renewal is safe.
         */
        let manualReviewReason = null;

        if (payment.is_grandfathered) {
            manualReviewReason =
                "The subscription is grandfathered and should not be automatically charged.";
        } else if (payment.subscription_status === "cancelled") {
            manualReviewReason =
                "The subscription is already cancelled.";
        } else if (payment.cancel_at_period_end) {
            manualReviewReason =
                "The subscription is scheduled for cancellation.";
        } else if (
            payment.billing_cycle !== "monthly" &&
            payment.billing_cycle !== "annual"
        ) {
            manualReviewReason =
                "The subscription has an unsupported billing cycle.";
        }

        if (manualReviewReason) {
            callbackData.manualReviewReason = manualReviewReason;

            const manualReviewResult =
                await recordSuccessfulPaymentForManualReview(
                    client,
                    payment,
                    invoice,
                    callbackData
                );

            await client.query("COMMIT");

            return manualReviewResult;
        }

        /*
         * 12. Record the successful payment.
         */
        const updatePayment = await client.query(
            `
            UPDATE subscription_payments
            SET
                status = 'successful',
                provider_reference = $1,
                result_code = '0',
                result_description = $2,
                paid_at = NOW(),
                next_reconciliation_at = NULL,
                updated_at = NOW()
            WHERE id = $3
              AND status = 'pending'
            `,
            [
                receipt,
                resultDescription,
                payment.payment_id,
            ]
        );

        if (updatePayment.rowCount !== 1) {
            throw createError(
                "Payment status changed before callback processing completed."
            );
        }

        /*
         * 13. Mark the invoice as paid.
         */
        const updateInvoice = await client.query(
            `
            UPDATE subscription_invoices
            SET
                amount_paid = amount_due,
                status = 'paid',
                paid_at = NOW()
            WHERE id = $1
              AND payment_id = $2
              AND status = 'unpaid'
            `,
            [
                invoice.invoice_id,
                payment.payment_id,
            ]
        );

        if (updateInvoice.rowCount !== 1) {
            throw createError(
                "Invoice could not be marked as paid."
            );
        }

        /*
         * 14. Activate or renew the subscription.
         *
         * The billing cycle was validated above.
         * Existing future time is preserved.
         */
        const updateSubscription = await client.query(
            `
            UPDATE subscriptions
            SET
                status = 'active',

                start_date = COALESCE(start_date, NOW()),

                current_period_start =
                    CASE
                        WHEN current_period_end > NOW()
                            THEN current_period_end
                        ELSE NOW()
                    END,

                current_period_end =
                    CASE
                        WHEN current_period_end > NOW()
                             AND billing_cycle = 'annual'
                            THEN current_period_end + INTERVAL '1 year'

                        WHEN current_period_end > NOW()
                             AND billing_cycle = 'monthly'
                            THEN current_period_end + INTERVAL '1 month'

                        WHEN billing_cycle = 'annual'
                            THEN NOW() + INTERVAL '1 year'

                        WHEN billing_cycle = 'monthly'
                            THEN NOW() + INTERVAL '1 month'
                    END,

                next_billing_date =
                    CASE
                        WHEN current_period_end > NOW()
                             AND billing_cycle = 'annual'
                            THEN current_period_end + INTERVAL '1 year'

                        WHEN current_period_end > NOW()
                             AND billing_cycle = 'monthly'
                            THEN current_period_end + INTERVAL '1 month'

                        WHEN billing_cycle = 'annual'
                            THEN NOW() + INTERVAL '1 year'

                        WHEN billing_cycle = 'monthly'
                            THEN NOW() + INTERVAL '1 month'
                    END,

                grace_ends_at = NULL,
                updated_at = NOW()

            WHERE id = $1
              AND is_grandfathered = FALSE
              AND status <> 'cancelled'
              AND cancel_at_period_end = FALSE

            RETURNING id
            `,
            [payment.subscription_id]
        );

        if (updateSubscription.rowCount !== 1) {
            throw createError(
                "Subscription could not be activated or renewed."
            );
        }

        /*
         * 15. Record the successful subscription payment event.
         */
        await recordSubscriptionEvent(
            client,
            payment.subscription_id,
            "subscription_payment_successful",
            "Subscription payment received and verified successfully.",
            {
                payment_id: payment.payment_id,
                invoice_id: invoice.invoice_id,
                invoice_number: invoice.invoice_number,
                amount,
                currency: payment.currency,
                receipt_number: receipt,
                checkout_request_id: checkoutRequestId,
            }
        );

        /*
         * 16. Mark the inbox processed after all updates succeed.
         */
        await markInboxProcessed(
            client,
            checkoutRequestId
        );

        await client.query("COMMIT");

        return {
            status: "success",
            duplicate: false,
            paymentId: payment.payment_id,
        };

    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            console.error(
                "Subscription callback rollback failed:",
                rollbackError.message
            );
        }

        /*
         * Record the processing failure outside the rolled-back
         * transaction. Never downgrade an already processed row.
         */
        try {
            await markInboxFailed(
                checkoutRequestId,
                error.message
            );
        } catch (inboxError) {
            console.error(
                "Could not preserve subscription callback error:",
                inboxError.message
            );
        }

        throw error;

    } finally {
        client.release();
    }
}

module.exports = {
    processSubscriptionMpesaCallback,
};
