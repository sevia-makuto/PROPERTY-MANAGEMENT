
const pool = require("../config/db");

const {
  normalizePhoneNumber,
  initiateStkPush,
} = require("./mpesaService");

const {
  processSubscriptionMpesaCallback,
} = require("./subscriptionMpesaCallbackService");

const FIRST_RECONCILIATION_DELAY_MINUTES = 2;

function createError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function isDefinitiveStkRejection(error) {
  if (!error || error.outcomeUncertain === true) {
    return false;
  }

  if (error.mpesaStage !== "stk_response") {
    return false;
  }

  const responseCode = error.darajaResponse?.ResponseCode;

  return (
    responseCode !== undefined &&
    responseCode !== null &&
    /^\d+$/.test(String(responseCode)) &&
    String(responseCode) !== "0"
  );
}

async function recordManualReview({
  paymentId,
  description,
  metadata = {},
}) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `
      UPDATE subscription_payments
      SET
        result_description = $2,
        updated_at = NOW()
      WHERE id = $1
        AND status = 'pending'
      `,
      [paymentId, description]
    );

    await client.query(
      `
      INSERT INTO subscription_events (
        subscription_id,
        event_type,
        description,
        metadata
      )
      SELECT
        p.subscription_id,
        'subscription_payment_manual_review',
        $2,
        $3::jsonb
      FROM subscription_payments p
      WHERE p.id = $1
        AND NOT EXISTS (
          SELECT 1
          FROM subscription_events e
          WHERE e.event_type = 'subscription_payment_manual_review'
            AND e.metadata->>'payment_id' = $4::text
        )
      `,
      [
        paymentId,
        description,
        JSON.stringify({
          payment_id: paymentId,
          ...metadata,
        }),
        paymentId,
      ]
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function markPaymentFailed({
  paymentId,
  invoiceId,
  responseCode = null,
  description,
}) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const paymentResult = await client.query(
      `
      UPDATE subscription_payments
      SET
        status = 'failed',
        result_code = $2,
        result_description = $3,
        updated_at = NOW()
      WHERE id = $1
        AND status = 'pending'
      RETURNING id, subscription_id
      `,
      [paymentId, responseCode, description]
    );

    if (paymentResult.rowCount !== 1) {
      await client.query("ROLLBACK");
      return false;
    }

    const failedPayment = paymentResult.rows[0];

    // Release the invoice so it can be paid again.
    await client.query(
      `
      UPDATE subscription_invoices
      SET payment_id = NULL
      WHERE id = $1
        AND payment_id = $2
        AND status = 'unpaid'
      `,
      [invoiceId, paymentId]
    );

    // Record the failed payment against its subscription.
    await client.query(
      `
      INSERT INTO subscription_events (
        subscription_id,
        event_type,
        description,
        metadata
      )
      VALUES (
        $1,
        'subscription_payment_failed',
        $2,
        $3::jsonb
      )
      `,
      [
        failedPayment.subscription_id,
        description,
        JSON.stringify({
          payment_id: paymentId,
          invoice_id: invoiceId,
          response_code: responseCode,
        }),
      ]
    );

    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function getPaymentStatus(paymentId) {
  const result = await pool.query(
    `
    SELECT status
    FROM subscription_payments
    WHERE id = $1
    `,
    [paymentId]
  );

  return result.rows[0]?.status ?? null;
}

async function initiateSubscriptionMpesaPayment({
  userId,
  invoiceId,
  phoneNumber,
}) {
  if (!userId || !invoiceId || !phoneNumber) {
    throw createError(
      "Missing required payment information."
    );
  }

  let normalizedPhone;

  try {
    normalizedPhone = normalizePhoneNumber(phoneNumber);
  } catch (error) {
    throw createError(error.message, 400);
  }

  const client = await pool.connect();

  let payment;
  let landlordId;
  let invoiceAmount;
  let invoiceNumber;
  let subscriptionId;

  try {
    await client.query("BEGIN");

    // Resolve the authenticated user to their landlord profile.
    const landlordResult = await client.query(
      `
      SELECT id
      FROM landlord_profiles
      WHERE user_id = $1
      FOR UPDATE
      `,
      [userId]
    );

    if (landlordResult.rowCount !== 1) {
      throw createError(
        "Landlord profile was not found.",
        404
      );
    }

    landlordId = landlordResult.rows[0].id;

    // Verify invoice ownership and obtain the amount from the database.
    const invoiceResult = await client.query(
      `
      SELECT
        i.id,
        i.invoice_number,
        i.subscription_id,
        i.amount_due,
        i.currency,
        i.status AS invoice_status,
        s.status AS subscription_status,
        s.is_grandfathered,
        s.cancel_at_period_end,
        s.billing_cycle
      FROM subscription_invoices i
      JOIN subscriptions s
        ON s.id = i.subscription_id
      WHERE i.id = $1
        AND s.landlord_id = $2
      FOR UPDATE OF i, s
      `,
      [invoiceId, landlordId]
    );

    if (invoiceResult.rowCount !== 1) {
      throw createError(
        "Subscription invoice was not found.",
        404
      );
    }

    const invoice = invoiceResult.rows[0];

    if (invoice.is_grandfathered) {
      throw createError(
        "This subscription does not require a payment."
      );
    }

    if (invoice.invoice_status !== "unpaid") {
      throw createError(
        "This invoice is not available for payment."
      );
    }

    if (invoice.subscription_status === "expired") {
      throw createError(
        "This subscription has expired and cannot be renewed through this invoice."
      );
    }

    if (invoice.currency !== "KES") {
      throw createError(
        "Only KES subscription payments are supported."
      );
    }

    invoiceAmount = Number(invoice.amount_due);
    invoiceNumber = invoice.invoice_number;
    subscriptionId = invoice.subscription_id;

    if (
      !Number.isSafeInteger(invoiceAmount) ||
      invoiceAmount <= 0
    ) {
      throw createError(
        "The invoice has an invalid payment amount.",
        500
      );
    }

    // Prevent another pending payment for this subscription.
    const pendingResult = await client.query(
      `
      SELECT id
      FROM subscription_payments
      WHERE subscription_id = $1
        AND status = 'pending'
      LIMIT 1
      FOR UPDATE
      `,
      [subscriptionId]
    );

    if (pendingResult.rowCount > 0) {
      throw createError(
        "A subscription payment is already pending. Please wait for its result."
      );
    }

    // Create the pending payment before contacting Safaricom.
    const paymentResult = await client.query(
      `
      INSERT INTO subscription_payments (
        subscription_id,
        amount,
        currency,
        payment_method,
        status,
        phone_number,
        created_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        'KES',
        'mpesa',
        'pending',
        $3,
        NOW(),
        NOW()
      )
      RETURNING *
      `,
      [
        subscriptionId,
        invoiceAmount,
        normalizedPhone,
      ]
    );

    payment = paymentResult.rows[0];

    // Link the payment to the invoice.
    await client.query(
      `
      UPDATE subscription_invoices
      SET payment_id = $2
      WHERE id = $1
      `,
      [invoiceId, payment.id]
    );

    // Record the initiation event using the actual event-table schema.
    await client.query(
      `
      INSERT INTO subscription_events (
        subscription_id,
        event_type,
        description,
        metadata,
        performed_by
      )
      VALUES (
        $1,
        'subscription_payment_initiated',
        $2,
        $3::jsonb,
        $4
      )
      `,
      [
        subscriptionId,
        "Subscription M-Pesa payment initiated.",
        JSON.stringify({
          payment_id: payment.id,
          invoice_id: invoiceId,
          invoice_number: invoiceNumber,
          amount: invoiceAmount,
          phone_number: normalizedPhone,
        }),
        userId,
      ]
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  let stkResponse;

  try {
    stkResponse = await initiateStkPush({
      phoneNumber: normalizedPhone,
      amount: invoiceAmount,
      accountReference: `SUB${String(payment.id)
        .replace(/-/g, "")
        .slice(0, 9)}`,
      transactionDesc: "Subscription",
      callbackUrl: process.env.MPESA_SUBSCRIPTION_CALLBACK_URL,
    });
  } catch (error) {
    const stage = error.mpesaStage;

    const definitelyNotSent =
      stage === "preflight" ||
      stage === "authentication";

    const definitelyRejected =
      isDefinitiveStkRejection(error);

    if (definitelyNotSent || definitelyRejected) {
      const description =
        error.message ||
        "M-Pesa did not accept the STK Push request.";

      try {
        const markedFailed = await markPaymentFailed({
          paymentId: payment.id,
          invoiceId,
          responseCode:
            error.darajaResponse?.ResponseCode ?? null,
          description,
        });

        if (!markedFailed) {
          const currentStatus = await getPaymentStatus(
            payment.id
          );

          if (currentStatus === "successful") {
            return {
              payment_id: payment.id,
              invoice_id: invoiceId,
              invoice_number: invoiceNumber,
              amount: invoiceAmount,
              currency: "KES",
              status: "successful",
              customer_message:
                "Your subscription payment has been received successfully.",
            };
          }

          if (currentStatus !== "failed") {
            throw new Error(
              "Payment status changed while handling the M-Pesa response."
            );
          }
        }
      } catch (databaseError) {
        await recordManualReview({
          paymentId: payment.id,
          description:
            "M-Pesa request was not accepted, but the payment failure could not be safely saved. Manual review is required.",
          metadata: {
            original_error: description,
            database_error: databaseError.message,
            mpesa_stage: stage,
          },
        }).catch((reviewError) => {
          console.error(
            "Could not record payment manual review:",
            reviewError.message
          );
        });

        throw createError(
          "The payment request could not be completed. Its status needs verification before trying again.",
          503
        );
      }

      throw createError(
        definitelyNotSent
          ? `M-Pesa payment could not be started: ${description}`
          : `M-Pesa rejected the payment request: ${description}`,
        400
      );
    }

    // Unknown or uncertain outcome: do not mark failed.
    // Keep pending to prevent duplicate STK requests.
    await recordManualReview({
      paymentId: payment.id,
      description:
        "The M-Pesa STK Push outcome is uncertain. Payment remains pending and requires reconciliation.",
      metadata: {
        original_error: error.message,
        mpesa_stage: stage ?? "unknown",
        outcome_uncertain: error.outcomeUncertain === true,
      },
    }).catch((reviewError) => {
      console.error(
        "Could not record uncertain payment for manual review:",
        reviewError.message
      );
    });

    throw createError(
      "We could not confirm the M-Pesa request. Do not retry yet. The payment is being kept pending while its status is checked.",
      503
    );
  }

  const responseCode = String(
    stkResponse.responseCode ?? ""
  );

  if (
    responseCode !== "0" ||
    !stkResponse.checkoutRequestId ||
    !stkResponse.merchantRequestId
  ) {
    await recordManualReview({
      paymentId: payment.id,
      description:
        "M-Pesa returned an incomplete STK Push response. Payment remains pending for verification.",
      metadata: {
        response_code: responseCode,
        checkout_request_id:
          stkResponse.checkoutRequestId ?? null,
        merchant_request_id:
          stkResponse.merchantRequestId ?? null,
      },
    }).catch((error) => {
      console.error(
        "Could not record incomplete STK response:",
        error.message
      );
    });

    throw createError(
      "M-Pesa returned an incomplete response. The payment is pending verification. Please do not retry.",
      503
    );
  }

  try {
    const saveResult = await pool.query(
      `
      UPDATE subscription_payments
      SET
        checkout_request_id = $2,
        merchant_request_id = $3,
        provider_reference = $2,
        next_reconciliation_at =
          NOW() + ($4 * INTERVAL '1 minute'),
        updated_at = NOW()
      WHERE id = $1
        AND status = 'pending'
      RETURNING id
      `,
      [
        payment.id,
        stkResponse.checkoutRequestId,
        stkResponse.merchantRequestId,
        FIRST_RECONCILIATION_DELAY_MINUTES,
      ]
    );

    if (saveResult.rowCount !== 1) {
      throw new Error(
        "Payment status changed before the STK identifiers could be saved."
      );
    }
  } catch (error) {
    await recordManualReview({
      paymentId: payment.id,
      description:
        "Safaricom accepted the STK Push, but saving its identifiers failed. Do not initiate another STK Push; manual reconciliation is required.",
      metadata: {
        checkout_request_id:
          stkResponse.checkoutRequestId,
        merchant_request_id:
          stkResponse.merchantRequestId,
        database_error: error.message,
      },
    }).catch((reviewError) => {
      console.error(
        "Could not record STK identifier save failure:",
        reviewError.message
      );
    });

    throw createError(
      "M-Pesa accepted the payment request, but its reference could not be saved. Do not retry. The payment needs verification.",
      503
    );
  }

  // Process a callback that arrived before the STK identifiers
  // were saved to the payment record.
  try {
    const earlyCallbackResult = await pool.query(
      `
      SELECT id, payload
      FROM subscription_mpesa_callback_inbox
      WHERE checkout_request_id = $1
        AND processing_status IN ('received', 'failed')
      LIMIT 1
      `,
      [stkResponse.checkoutRequestId]
    );

    if (earlyCallbackResult.rowCount === 1) {
      await processSubscriptionMpesaCallback(
        earlyCallbackResult.rows[0].payload
      );
    }
  } catch (error) {
    console.error(
      "Early subscription callback processing failed:",
      error.message
    );
  }

  const finalPaymentResult = await pool.query(
    `
    SELECT
      id,
      status,
      checkout_request_id,
      merchant_request_id,
      next_reconciliation_at
    FROM subscription_payments
    WHERE id = $1
    `,
    [payment.id]
  );

  const finalPayment = finalPaymentResult.rows[0];

  if (!finalPayment) {
    throw createError(
      "The payment record could not be found after initiating M-Pesa.",
      500
    );
  }

  let customerMessage;

  switch (finalPayment.status) {
    case "successful":
      customerMessage =
        "Your subscription payment has been received successfully.";
      break;

    case "failed":
      customerMessage =
        "The M-Pesa payment was not completed.";
      break;

    default:
      customerMessage =
        stkResponse.customerMessage ||
        "Check your phone and enter your M-Pesa PIN to complete the payment. Your payment is pending confirmation.";
  }

  return {
    payment_id: finalPayment.id,
    invoice_id: invoiceId,
    invoice_number: invoiceNumber,
    amount: invoiceAmount,
    currency: "KES",
    phone_number: normalizedPhone,
    status: finalPayment.status,
    checkout_request_id:
      finalPayment.checkout_request_id,
    merchant_request_id:
      finalPayment.merchant_request_id,
    next_reconciliation_at:
      finalPayment.next_reconciliation_at,
    customer_message: customerMessage,
  };
}

module.exports = {
  initiateSubscriptionMpesaPayment,
};
