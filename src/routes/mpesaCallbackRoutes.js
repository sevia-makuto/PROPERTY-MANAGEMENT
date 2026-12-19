
const express = require("express");

const {
    processMpesaCallback,
} = require("../services/mpesaCallbackService");

const {
    processSubscriptionMpesaCallback,
} = require("../services/subscriptionMpesaCallbackService");

const pool = require("../config/db");

const router = express.Router();

function getSubscriptionCallback(body) {
    const callback = body?.Body?.stkCallback;

    if (
        !callback ||
        typeof callback !== "object" ||
        Array.isArray(callback)
    ) {
        throw new Error("Invalid subscription callback structure.");
    }

    if (
        typeof callback.CheckoutRequestID !== "string" ||
        !callback.CheckoutRequestID.trim() ||
        callback.CheckoutRequestID.length > 100
    ) {
        throw new Error("Invalid CheckoutRequestID.");
    }

    if (
        callback.ResultCode === undefined ||
        callback.ResultCode === null ||
        !/^\d+$/.test(String(callback.ResultCode))
    ) {
        throw new Error("Invalid callback ResultCode.");
    }

    if (
        callback.MerchantRequestID !== undefined &&
        callback.MerchantRequestID !== null &&
        (
            typeof callback.MerchantRequestID !== "string" ||
            callback.MerchantRequestID.length > 100
        )
    ) {
        throw new Error("Invalid MerchantRequestID.");
    }

    return callback;
}

/**
 * Save the first callback or retrieve the original callback.
 *
 * A duplicate delivery must never overwrite the original payload.
 * The subscription callback service handles comparison and locking.
 */
async function saveSubscriptionCallback({
    checkoutRequestId,
    merchantRequestId,
    payload,
}) {
    await pool.query(
        `
        INSERT INTO subscription_mpesa_callback_inbox (
            checkout_request_id,
            merchant_request_id,
            payload,
            processing_status
        )
        VALUES ($1, $2, $3::jsonb, 'received')
        ON CONFLICT (checkout_request_id)
        DO NOTHING
        `,
        [
            checkoutRequestId,
            merchantRequestId,
            JSON.stringify(payload),
        ]
    );

    const result = await pool.query(
        `
        SELECT
            checkout_request_id,
            merchant_request_id,
            payload,
            processing_status
        FROM subscription_mpesa_callback_inbox
        WHERE checkout_request_id = $1
        LIMIT 1
        `,
        [checkoutRequestId]
    );

    if (result.rows.length !== 1) {
        throw new Error("Could not retrieve subscription callback.");
    }

    return result.rows[0];
}

async function markSubscriptionCallbackFailed(
    checkoutRequestId,
    errorMessage
) {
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
            String(errorMessage).slice(0, 4000),
        ]
    );
}

/**
 * Dedicated rent payment callback.
 * Keep rent and subscription processing separate.
 */
router.post("/callback", async (req, res) => {
    try {
        const result = await processMpesaCallback(req.body);

        console.log(
            "Rent M-Pesa callback processed:",
            result
        );

        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Accepted",
        });
    } catch (error) {
        console.error(
            "Rent M-Pesa callback processing failed:",
            error.message
        );

        return res.status(200).json({
            ResultCode: 1,
            ResultDesc: "Callback processing failed",
        });
    }
});

/**
 * Dedicated subscription payment callback.
 */
router.post("/subscription-callback", async (req, res) => {
    let checkoutRequestId;

    try {
        // STEP 1: Validate the incoming callback.
        const callback = getSubscriptionCallback(req.body);

        checkoutRequestId = callback.CheckoutRequestID;

        const merchantRequestId =
            callback.MerchantRequestID || null;

        // STEP 2: Save the first callback or retrieve the original.
        await saveSubscriptionCallback({
            checkoutRequestId,
            merchantRequestId,
            payload: req.body,
        });

        // STEP 3: Always pass the NEW incoming callback.
        //
        // The service is responsible for:
        // - Comparing it with the original stored callback.
        // - Rejecting conflicting duplicates.
        // - Locking the inbox row.
        // - Preventing duplicate payment processing.
        // - Leaving callbacks without matching payments available
        //   for later processing.
        const result = await processSubscriptionMpesaCallback(
            req.body
        );

        console.log(
            "Subscription M-Pesa callback processed:",
            result
        );

        return res.status(200).json({
            ResultCode: 0,
            ResultDesc: "Accepted",
        });
    } catch (error) {
        console.error(
            "Subscription M-Pesa callback processing failed:",
            error.message
        );

        if (checkoutRequestId) {
            try {
                await markSubscriptionCallbackFailed(
                    checkoutRequestId,
                    error.message ||
                        "Subscription callback processing failed."
                );
            } catch (inboxError) {
                console.error(
                    "Could not update subscription callback inbox:",
                    inboxError.message
                );
            }
        }

        return res.status(200).json({
            ResultCode: 1,
            ResultDesc: "Subscription callback processing failed",
        });
    }
});

module.exports = router;
