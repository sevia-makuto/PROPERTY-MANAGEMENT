
const pool = require("../config/db");

const {
    getTenantFinancialSummary,
} = require("./tenantFinancialService");

const {
    normalizePhoneNumber,
    initiateStkPush,
    queryStkPush,
} = require("./mpesaService");

function createError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

async function verifyMpesaDatabase(client) {
    const approvedDatabase =
        process.env.MPESA_ALLOWED_DATABASE;

    if (!approvedDatabase) {
        throw new Error(
            "MPESA_ALLOWED_DATABASE is not configured."
        );
    }

    const result = await client.query(
        "SELECT current_database() AS database_name"
    );

    const actualDatabase =
        result.rows[0].database_name;

    if (actualDatabase !== approvedDatabase) {
        throw new Error(
            "M-Pesa operation blocked. Connected database '" +
            actualDatabase +
            "' does not match the approved database '" +
            approvedDatabase +
            "'."
        );
    }
}

function createAccountReference(transactionId) {
    const reference = String(transactionId)
        .replace(/-/g, "")
        .slice(0, 12)
        .toUpperCase();

    if (!/^[A-F0-9]{12}$/.test(reference)) {
        throw new Error(
            "Could not generate a valid M-Pesa account reference."
        );
    }

    return reference;
}

function validateWholeShillingAmount(value) {
    const amount = Number(value);

    if (
        !Number.isSafeInteger(amount) ||
        amount <= 0
    ) {
        throw createError(
            "Payment amount must be a positive whole number of Kenyan shillings."
        );
    }

    return amount;
}

function getBalanceAmount(value) {
    const amount = Number(value);

    if (!Number.isFinite(amount) || amount <= 0) {
        throw createError(
            "There is no outstanding balance to pay."
        );
    }

    if (!Number.isSafeInteger(amount)) {
        throw createError(
            "The outstanding balance contains cents. Please enter a custom whole-shilling amount."
        );
    }

    return amount;
}

async function updateTransactionAfterDaraja(
    transactionId,
    darajaResponse
) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        await client.query("BEGIN");

        const result = await client.query(
            `
            UPDATE mpesa_transactions
            SET
                merchant_request_id = $1,
                checkout_request_id = $2,
                status = 'pending',
                updated_at = NOW()
            WHERE id = $3
              AND status = 'initiated'
            RETURNING id
            `,
            [
                darajaResponse.merchantRequestId,
                darajaResponse.checkoutRequestId,
                transactionId,
            ]
        );

        if (result.rowCount !== 1) {
            throw new Error(
                "Could not save the Safaricom request identifiers."
            );
        }

        await client.query("COMMIT");

    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            console.error(
                "M-Pesa transaction update rollback failed:",
                rollbackError.message
            );
        }

        throw error;

    } finally {
        client.release();
    }
}

async function markTransactionAfterFailure(
    transactionId,
    error,
    darajaResponse = null,
    uncertain = false
) {
    const client = await pool.connect();

    try {
        await verifyMpesaDatabase(client);

        const status = uncertain ? "timed_out" : "failed";

        const description = String(
            error?.message || "M-Pesa request failed."
        ).slice(0, 500);

        await client.query(
            `
            UPDATE mpesa_transactions
            SET
                merchant_request_id =
                    COALESCE($1, merchant_request_id),

                checkout_request_id =
                    COALESCE($2, checkout_request_id),

                status = $3,
                result_description = $4,
                updated_at = NOW()

            WHERE id = $5
              AND status IN (
                  'initiated',
                  'pending',
                  'timed_out'
              )
            `,
            [
                darajaResponse?.merchantRequestId || null,
                darajaResponse?.checkoutRequestId || null,
                status,
                description,
                transactionId,
            ]
        );

    } finally {
        client.release();
    }
}

async function initiateTenantMpesaPayment(userId, input) {
    if (!userId) {
        throw createError(
            "Authentication is required.",
            401
        );
    }

    if (!input || typeof input !== "object") {
        throw createError(
            "Invalid payment request."
        );
    }

    const {
        property_tenant_id: propertyTenantId,
        amount_mode: amountMode,
        amount: customAmount,
        phone_number: phoneOverride,
    } = input;

    if (!propertyTenantId) {
        throw createError(
            "Property tenant association ID is required."
        );
    }

    if (!["balance", "custom"].includes(amountMode)) {
        throw createError(
            "Amount mode must be balance or custom."
        );
    }

    if (
        amountMode === "custom" &&
        customAmount === undefined
    ) {
        throw createError(
            "A custom payment amount is required."
        );
    }

    const client = await pool.connect();

    let transactionId;
    let amount;
    let normalizedPhone;
    let accountReference;

    try {
        await verifyMpesaDatabase(client);

        await client.query("BEGIN");

        const associationResult = await client.query(
            `
            SELECT
                pt.id AS property_tenant_id,
                pt.tenant_id,
                pt.property_id,
                pt.status AS association_status,

                tp.user_id AS tenant_user_id,
                tp.phone AS registered_phone,

                p.is_active AS property_is_active,

                l.id AS lease_id,
                l.status AS lease_status,
                l.start_date,
                l.end_date,

                u.id AS unit_id,
                u.unit_number,
                u.status AS unit_status

            FROM property_tenants pt

            JOIN tenant_profiles tp
                ON tp.id = pt.tenant_id

            JOIN properties p
                ON p.id = pt.property_id

            JOIN leases l
                ON l.property_tenant_id = pt.id
               AND l.tenant_id = pt.tenant_id
               AND l.property_id = pt.property_id

            JOIN units u
                ON u.id = l.unit_id
               AND u.property_id = pt.property_id

            WHERE pt.id = $1
              AND tp.user_id = $2

              AND pt.status = 'active'
              AND p.is_active = TRUE

              AND l.status = 'active'
              AND l.start_date <= CURRENT_DATE
              AND (
                  l.end_date IS NULL
                  OR l.end_date > CURRENT_DATE
              )

              AND u.status = 'active'

            FOR UPDATE OF pt
            `,
            [propertyTenantId, userId]
        );

        if (associationResult.rowCount === 0) {
            throw createError(
                "No eligible active property association, lease and unit were found for this tenant.",
                403
            );
        }

        if (associationResult.rowCount > 1) {
            throw createError(
                "Multiple active leases were found for this association. Resolve the lease records before initiating payment.",
                409
            );
        }

        const association = associationResult.rows[0];

        const existingTransaction = await client.query(
            `
            SELECT id, status
            FROM mpesa_transactions
            WHERE property_tenant_id = $1
              AND status IN (
                  'initiated',
                  'pending',
                  'timed_out'
              )
            ORDER BY created_at DESC
            LIMIT 1
            `,
            [propertyTenantId]
        );

        if (existingTransaction.rowCount > 0) {
            throw createError(
                "An earlier M-Pesa request is unresolved. Reconcile it before initiating another STK Push.",
                409
            );
        }

        if (amountMode === "balance") {
            const financialSummary =
                await getTenantFinancialSummary(userId);

            const selectedProperty =
                financialSummary.properties.find(
                    property =>
                        property.property_tenant_id ===
                        propertyTenantId
                );

            if (!selectedProperty) {
                throw createError(
                    "Financial information for this property could not be found.",
                    404
                );
            }

            amount = getBalanceAmount(
                selectedProperty.net_amount_payable
            );

        } else {
            amount = validateWholeShillingAmount(
                customAmount
            );
        }

        const phoneNumber =
            phoneOverride !== undefined &&
            phoneOverride !== null
                ? phoneOverride
                : association.registered_phone;

        if (!phoneNumber) {
            throw createError(
                "No phone number is available. Provide a phone number for this payment."
            );
        }

        normalizedPhone =
            normalizePhoneNumber(phoneNumber);

        const insertResult = await client.query(
            `
            INSERT INTO mpesa_transactions (
                property_tenant_id,
                amount,
                phone_number,
                status
            )
            VALUES ($1, $2, $3, 'initiated')
            RETURNING id
            `,
            [
                propertyTenantId,
                amount,
                normalizedPhone,
            ]
        );

        transactionId = insertResult.rows[0].id;

        accountReference =
            createAccountReference(transactionId);

        await client.query("COMMIT");

    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            console.error(
                "M-Pesa transaction initiation rollback failed:",
                rollbackError.message
            );
        }

        throw error;

    } finally {
        client.release();
    }

    let darajaResponse = null;
    let darajaAccepted = false;

    try {
        darajaResponse = await initiateStkPush({
            phoneNumber: normalizedPhone,
            amount,
            accountReference,
            transactionDesc: "RentPayment",
        });

        darajaAccepted = true;

        if (
            typeof darajaResponse.merchantRequestId !== "string" ||
            !darajaResponse.merchantRequestId.trim() ||
            typeof darajaResponse.checkoutRequestId !== "string" ||
            !darajaResponse.checkoutRequestId.trim()
        ) {
            throw new Error(
                "Daraja accepted the request but returned incomplete request identifiers."
            );
        }

        await updateTransactionAfterDaraja(
            transactionId,
            darajaResponse
        );

        return {
            success: true,
            message: "STK Push request sent successfully.",
            transaction_id: transactionId,
            amount,
            phone_number: normalizedPhone,
            account_reference: accountReference,
            customer_message:
                darajaResponse.customerMessage,
            status: "pending",
        };

    } catch (error) {
        const errorMessage = String(
            error?.message || ""
        );

        const uncertain =
            darajaAccepted ||
            errorMessage.startsWith(
                "Unable to send STK Push request"
            ) ||
            errorMessage.toLowerCase().includes(
                "invalid stk push response"
            ) ||
            (
                Number.isInteger(error?.httpStatus) &&
                error.httpStatus >= 500 &&
                error.httpStatus <= 599
            );

        try {
            await markTransactionAfterFailure(
                transactionId,
                error,
                darajaResponse,
                uncertain
            );
        } catch (updateError) {
            console.error(
                "Could not update failed M-Pesa transaction:",
                updateError.message
            );
        }

        if (uncertain) {
            throw createError(
                "The STK Push outcome is uncertain. Do not retry yet. The transaction must be reconciled first.",
                503
            );
        }

        throw createError(
            errorMessage || "M-Pesa request failed.",
            error.statusCode || 400
        );
    }
}

// Tenant checks the status of their own STK Push transaction.
async function getTenantMpesaTransactionStatus(
    userId,
    transactionId
) {
    if (!userId) {
        throw createError(
            "Authentication is required.",
            401
        );
    }

    if (
        typeof transactionId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(transactionId)
    ) {
        throw createError(
            "A valid transaction ID is required."
        );
    }

    const client = await pool.connect();

    let transaction;

    try {
        await verifyMpesaDatabase(client);

        const result = await client.query(
            `
            SELECT
                mt.id,
                mt.property_tenant_id,
                mt.amount,
                mt.phone_number,
                mt.status,
                mt.checkout_request_id,
                mt.result_code,
                mt.result_description,
                mt.mpesa_receipt_number,
                mt.payment_id,
                mt.created_at,

                tp.user_id AS tenant_user_id

            FROM mpesa_transactions mt

            JOIN property_tenants pt
                ON pt.id = mt.property_tenant_id

            JOIN tenant_profiles tp
                ON tp.id = pt.tenant_id

            WHERE mt.id = $1
              AND tp.user_id = $2
            `,
            [transactionId, userId]
        );

        if (result.rowCount === 0) {
            throw createError(
                "M-Pesa transaction not found for this tenant.",
                404
            );
        }

        transaction = result.rows[0];

    } finally {
        client.release();
    }

    // Do not query Safaricom again for a terminal transaction.
    if (
        ["successful", "failed"].includes(transaction.status)
    ) {
        return {
            transaction_id: transaction.id,
            status: transaction.status,
            amount: Number(transaction.amount),
            receipt_number:
                transaction.mpesa_receipt_number,
            payment_id: transaction.payment_id,
            result_code: transaction.result_code,
            result_description:
                transaction.result_description,
            message: "This transaction has already been processed.",
        };
    }

    if (!transaction.checkout_request_id) {
        throw createError(
            "Safaricom's CheckoutRequestID has not been saved for this transaction. Its outcome cannot be queried yet.",
            409
        );
    }

    // Ask Daraja for the current STK Push outcome.
    const queryResult = await queryStkPush(
        transaction.checkout_request_id
    );

    const resultCode =
        queryResult.resultCode === null ||
        queryResult.resultCode === undefined
            ? null
            : String(queryResult.resultCode);

    // A definitive non-zero result means the STK payment failed.
    if (
        resultCode !== null &&
        resultCode !== "0" &&
        /^\d+$/.test(resultCode)
    ) {
        const updateClient = await pool.connect();

        try {
            await verifyMpesaDatabase(updateClient);

            await updateClient.query(
                `
                UPDATE mpesa_transactions
                SET
                    status = 'failed',
                    result_code = $1,
                    result_description = $2,
                    updated_at = NOW()
                WHERE id = $3
                  AND status IN (
                      'initiated',
                      'pending',
                      'timed_out'
                  )
                `,
                [
                    resultCode,
                    String(
                        queryResult.resultDescription ||
                        queryResult.responseDescription ||
                        "Safaricom reported that the STK Push was not completed."
                    ).slice(0, 500),
                    transaction.id,
                ]
            );

        } finally {
            updateClient.release();
        }

        return {
            transaction_id: transaction.id,
            status: "failed",
            result_code: resultCode,
            result_description:
                queryResult.resultDescription ||
                queryResult.responseDescription,
            message: "Safaricom reports that this STK Push was not completed.",
        };
    }

    // ResultCode 0 does not provide the receipt and callback
    // metadata required by our payment-confirmation workflow.
    // Keep the local transaction unresolved until the callback
    // is processed or another verified reconciliation process
    // supplies the missing payment details.
    if (resultCode === "0") {
        return {
            transaction_id: transaction.id,
            status: transaction.status,
            safaricom_result_code: resultCode,
            safaricom_result_description:
                queryResult.resultDescription,
            message:
                "Safaricom reports a successful STK result. The payment is awaiting callback metadata before it can be recorded and allocated.",
        };
    }

    return {
        transaction_id: transaction.id,
        status: transaction.status,
        safaricom_result_code: resultCode,
        safaricom_result_description:
            queryResult.resultDescription ||
            queryResult.responseDescription,
        message:
            "The STK Push is still unresolved. Check again later; do not initiate another payment yet.",
    };
}

module.exports = {
    initiateTenantMpesaPayment,
    getTenantMpesaTransactionStatus,
};
