
const pool = require("../config/db");

const {
    allocateConfirmedPaymentInTransaction
} = require("./paymentAllocationService");

const {
    applyAvailableTenantCreditInTransaction
} = require("./tenantCreditService");

/**
 * Record a new pending payment for an authenticated tenant.
 */
async function recordPayment(paymentData, userId) {
    const {
        property_tenant_id,
        amount,
        payment_method,
        payment_reference,
    } = paymentData;

    const client = await pool.connect();
    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const tenantResult = await client.query(
            `
            SELECT
                tp.id AS tenant_id,
                u.id AS user_id
            FROM tenant_profiles tp
            JOIN users u ON u.id = tp.user_id
            WHERE u.id = $1
              AND u.role = 'tenant'
              AND u.is_active = TRUE
            FOR UPDATE OF tp, u
            `,
            [userId]
        );

        const tenant = tenantResult.rows[0];

        if (!tenant) {
            const error = new Error(
                "An active tenant account could not be found."
            );
            error.statusCode = 403;
            throw error;
        }

        const associationResult = await client.query(
            `
            SELECT
                pt.id AS property_tenant_id,
                pt.tenant_id,
                pt.property_id,
                pt.status AS association_status,
                p.is_active AS property_active
            FROM property_tenants pt
            JOIN properties p ON p.id = pt.property_id
            WHERE pt.id = $1
              AND pt.tenant_id = $2
            FOR UPDATE OF pt, p
            `,
            [property_tenant_id, tenant.tenant_id]
        );

        const association = associationResult.rows[0];

        if (!association) {
            const error = new Error(
                "Property-tenant association not found or access denied."
            );
            error.statusCode = 404;
            throw error;
        }

        if (association.association_status !== "active") {
            const error = new Error(
                "You cannot record a payment for an inactive tenant association."
            );
            error.statusCode = 409;
            throw error;
        }

        if (!association.property_active) {
            const error = new Error(
                "Payments cannot be recorded for an archived property."
            );
            error.statusCode = 409;
            throw error;
        }

        const paymentResult = await client.query(
            `
            INSERT INTO payments (
                amount,
                payment_method,
                payment_reference,
                status,
                recorded_by,
                property_tenant_id,
                tenant_id,
                property_id
            )
            VALUES ($1, $2, $3, 'pending', $4, $5, $6, $7)
            RETURNING *
            `,
            [
                amount,
                payment_method,
                payment_reference || null,
                userId,
                association.property_tenant_id,
                association.tenant_id,
                association.property_id,
            ]
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return paymentResult.rows[0];

    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Record payment rollback error:",
                    rollbackError.message
                );
            }
        }

        throw error;

    } finally {
        client.release();
    }
}

/**
 * Confirm a pending manual payment.
 *
 * Confirmation, existing-credit application and new-payment
 * allocation all happen in one database transaction.
 */
async function confirmPayment(paymentId, userId) {
    const client = await pool.connect();
    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        // 1. Verify the user's account and role.
        const userResult = await client.query(
            `
            SELECT id, role
            FROM users
            WHERE id = $1
              AND is_active = TRUE
            FOR SHARE
            `,
            [userId]
        );

        const user = userResult.rows[0];

        if (!user) {
            const error = new Error(
                "Your account is inactive or no longer exists."
            );
            error.statusCode = 403;
            throw error;
        }

        if (!["landlord", "property_manager"].includes(user.role)) {
            const error = new Error(
                "You are not authorized to confirm payments."
            );
            error.statusCode = 403;
            throw error;
        }

        // 2. Find and lock the payment.
        const paymentResult = await client.query(
            `
            SELECT
                id,
                amount,
                payment_method,
                status,
                property_id,
                property_tenant_id
            FROM payments
            WHERE id = $1
            FOR UPDATE
            `,
            [paymentId]
        );

        const payment = paymentResult.rows[0];

        if (!payment) {
            const error = new Error("Payment not found.");
            error.statusCode = 404;
            throw error;
        }

        if (payment.status !== "pending") {
            const error = new Error(
                "Only pending payments can be confirmed."
            );
            error.statusCode = 409;
            throw error;
        }

        // 3. M-Pesa requires validated callback confirmation.
        if (payment.payment_method === "mpesa") {
            const error = new Error(
                "M-Pesa payments can only be confirmed through a validated Safaricom callback."
            );
            error.statusCode = 409;
            throw error;
        }

        // 4. Lock and retrieve the property.
        const propertyResult = await client.query(
            `
            SELECT id, landlord_id
            FROM properties
            WHERE id = $1
            FOR SHARE
            `,
            [payment.property_id]
        );

        const property = propertyResult.rows[0];

        if (!property) {
            const error = new Error(
                "The property associated with this payment could not be found."
            );
            error.statusCode = 404;
            throw error;
        }

        // 5. Verify landlord ownership or active manager assignment.
        if (user.role === "landlord") {
            const landlordResult = await client.query(
                `
                SELECT id
                FROM landlord_profiles
                WHERE id = $1
                  AND user_id = $2
                FOR SHARE
                `,
                [property.landlord_id, userId]
            );

            if (landlordResult.rowCount === 0) {
                const error = new Error(
                    "You are not the owner of this property's payment."
                );
                error.statusCode = 403;
                throw error;
            }

        } else if (user.role === "property_manager") {
            const managerResult = await client.query(
                `
                SELECT id
                FROM property_managers
                WHERE manager_user_id = $1
                  AND property_id = $2
                  AND status = 'approved'
                  AND revoked_at IS NULL
                FOR UPDATE
                `,
                [userId, payment.property_id]
            );

            if (managerResult.rowCount === 0) {
                const error = new Error(
                    "You do not have an active assignment to this property."
                );
                error.statusCode = 403;
                throw error;
            }
        }

        // 6. Confirm the payment.
        const confirmedResult = await client.query(
            `
            UPDATE payments
            SET
                status = 'confirmed',
                confirmed_by = $1,
                confirmed_at = NOW(),
                confirmation_source = 'manual_verification'
            WHERE id = $2
            RETURNING *
            `,
            [userId, paymentId]
        );

        const confirmedPayment = confirmedResult.rows[0];

        // 7. Apply existing tenant credit before allocating new money.
        const creditApplication =
            await applyAvailableTenantCreditInTransaction(
                client,
                payment.property_tenant_id,
                userId
            );

        // 8. Allocate the newly confirmed payment.
        const allocation =
            await allocateConfirmedPaymentInTransaction(
                client,
                paymentId
            );

        // 9. Include financial results in the response.
        confirmedPayment.creditApplication = creditApplication;
        confirmedPayment.allocation = allocation;

        // 10. Commit all operations together.
        await client.query("COMMIT");
        transactionStarted = false;

        return confirmedPayment;

    } catch (error) {
        if (transactionStarted) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Confirm payment rollback error:",
                    rollbackError.message
                );
            }
        }

        throw error;

    } finally {
        client.release();
    }
}

module.exports = {
    recordPayment,
    confirmPayment,
};
