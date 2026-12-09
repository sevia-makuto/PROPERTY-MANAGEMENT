
const pool = require("../config/db");

// ==========================================
// MONEY HELPERS
// ==========================================

function toMoney(value) {
    return Number(value || 0).toFixed(2);
}

function createError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

// ==========================================
// VERIFY LANDLORD
// ==========================================

async function getLandlordId(userId) {
    if (!userId) {
        throw createError("User ID is required.");
    }

    const result = await pool.query(
        `
        SELECT id
        FROM landlord_profiles
        WHERE user_id = $1
        `,
        [userId]
    );

    if (result.rowCount === 0) {
        throw createError("Landlord profile not found.", 404);
    }

    return result.rows[0].id;
}

// ==========================================
// LANDLORD FINANCIAL SUMMARY
// ==========================================

async function getLandlordPaymentSummary(userId) {
    const landlordId = await getLandlordId(userId);

    const result = await pool.query(
        `
        WITH landlord_properties AS (
            SELECT id
            FROM properties
            WHERE landlord_id = $1
        ),

        landlord_payments AS (
            SELECT p.*
            FROM payments p
            JOIN landlord_properties lp
                ON lp.id = p.property_id
        ),

        reversal_totals AS (
            SELECT
                pr.payment_id,
                SUM(pr.amount) AS total_reversed
            FROM payment_reversals pr
            JOIN landlord_payments p
                ON p.id = pr.payment_id
            GROUP BY pr.payment_id
        ),

        payment_summary AS (
            SELECT
                COUNT(*) AS total_payment_count,

                COUNT(*) FILTER (
                    WHERE p.status = 'pending'
                ) AS pending_payment_count,

                COUNT(*) FILTER (
                    WHERE p.status = 'confirmed'
                ) AS confirmed_payment_count,

                COUNT(*) FILTER (
                    WHERE p.status = 'partially_reversed'
                ) AS partially_reversed_payment_count,

                COUNT(*) FILTER (
                    WHERE p.status = 'reversed'
                ) AS reversed_payment_count,

                COUNT(*) FILTER (
                    WHERE p.status = 'failed'
                ) AS failed_payment_count,

                COALESCE(
                    SUM(
                        CASE
                            WHEN p.status IN (
                                'confirmed',
                                'partially_reversed',
                                'reversed'
                            )
                            THEN GREATEST(
                                p.amount - COALESCE(
                                    rt.total_reversed,
                                    0
                                ),
                                0
                            )
                            ELSE 0
                        END
                    ),
                    0
                ) AS total_received,

                COALESCE(
                    SUM(
                        CASE
                            WHEN p.status = 'pending'
                            THEN p.amount
                            ELSE 0
                        END
                    ),
                    0
                ) AS pending_amount,

                COALESCE(
                    SUM(
                        CASE
                            WHEN p.status = 'failed'
                            THEN p.amount
                            ELSE 0
                        END
                    ),
                    0
                ) AS failed_amount,

                COALESCE(
                    SUM(COALESCE(rt.total_reversed, 0)),
                    0
                ) AS total_reversed

            FROM landlord_payments p

            LEFT JOIN reversal_totals rt
                ON rt.payment_id = p.id
        ),

        allocation_summary AS (
            SELECT
                COALESCE(
                    SUM(
                        GREATEST(
                            pa.amount_allocated -
                            COALESCE(pr.amount_reversed, 0),
                            0
                        )
                    ),
                    0
                ) AS rent_collected

            FROM payment_allocations pa

            JOIN landlord_payments p
                ON p.id = pa.payment_id

            LEFT JOIN (
                SELECT
                    payment_allocation_id,
                    SUM(amount_reversed) AS amount_reversed
                FROM payment_reversal_allocations
                GROUP BY payment_allocation_id
            ) pr
                ON pr.payment_allocation_id = pa.id

            WHERE p.status IN (
                'confirmed',
                'partially_reversed',
                'reversed'
            )
        ),

        eligible_credit_entries AS (
            SELECT
                tc.id,
                tc.property_tenant_id,
                tc.payment_id,
                tc.amount,
                tc.created_at,

                GREATEST(
                    tc.amount - COALESCE(
                        applications.net_applied,
                        0
                    ),
                    0
                ) AS credit_before_removals,

                COALESCE(
                    removals.payment_credit_removed,
                    0
                ) AS payment_credit_removed

            FROM tenant_credit_ledger tc

            JOIN property_tenants pt
                ON pt.id = tc.property_tenant_id

            JOIN landlord_properties lp
                ON lp.id = pt.property_id

            JOIN payments p
                ON p.id = tc.payment_id
               AND p.property_tenant_id = tc.property_tenant_id

            LEFT JOIN LATERAL (
                SELECT
                    SUM(
                        caa.amount_applied -
                        COALESCE(
                            (
                                SELECT SUM(car.amount_reversed)
                                FROM credit_application_reversals car
                                WHERE car.credit_application_allocation_id = caa.id
                            ),
                            0
                        )
                    ) AS net_applied

                FROM credit_application_allocations caa

                WHERE caa.source_credit_entry_id = tc.id
            ) applications ON TRUE

            LEFT JOIN LATERAL (
                SELECT
                    SUM(-reversal_entry.amount) AS payment_credit_removed

                FROM tenant_credit_ledger reversal_entry

                WHERE reversal_entry.property_tenant_id = tc.property_tenant_id
                  AND reversal_entry.payment_id = tc.payment_id
                  AND reversal_entry.transaction_type = 'reversal'
                  AND reversal_entry.amount < 0
                  AND reversal_entry.reversal_id IS NOT NULL
            ) removals ON TRUE

            WHERE tc.transaction_type = 'overpayment'
              AND tc.amount > 0
              AND tc.payment_id IS NOT NULL
              AND p.status IN (
                  'confirmed',
                  'partially_reversed'
              )
        ),

        credit_entries_with_prior AS (
            SELECT
                ec.*,

                COALESCE(
                    SUM(ec.credit_before_removals) OVER (
                        PARTITION BY ec.payment_id
                        ORDER BY ec.created_at ASC, ec.id ASC
                        ROWS BETWEEN UNBOUNDED PRECEDING
                        AND 1 PRECEDING
                    ),
                    0
                ) AS previous_payment_credit

            FROM eligible_credit_entries ec
        ),

        available_credit_entries AS (
            SELECT
                property_tenant_id,

                GREATEST(
                    credit_before_removals -
                    LEAST(
                        credit_before_removals,
                        GREATEST(
                            payment_credit_removed -
                            previous_payment_credit,
                            0
                        )
                    ),
                    0
                ) AS available_credit

            FROM credit_entries_with_prior
        ),

        credit_summary AS (
            SELECT
                COALESCE(
                    SUM(association_credit.balance),
                    0
                ) AS available_tenant_credit

            FROM (
                SELECT
                    property_tenant_id,
                    GREATEST(
                        SUM(available_credit),
                        0
                    ) AS balance

                FROM available_credit_entries

                GROUP BY property_tenant_id
            ) association_credit
        )

        SELECT
            ps.*,
            als.rent_collected,
            cs.available_tenant_credit

        FROM payment_summary ps

        CROSS JOIN allocation_summary als
        CROSS JOIN credit_summary cs;
        `,
        [landlordId]
    );

    const row = result.rows[0];

    return {
        success: true,

        summary: {
            total_payment_count: Number(
                row.total_payment_count
            ),

            pending_payment_count: Number(
                row.pending_payment_count
            ),

            confirmed_payment_count: Number(
                row.confirmed_payment_count
            ),

            partially_reversed_payment_count: Number(
                row.partially_reversed_payment_count
            ),

            reversed_payment_count: Number(
                row.reversed_payment_count
            ),

            failed_payment_count: Number(
                row.failed_payment_count
            ),

            total_received: toMoney(row.total_received),

            pending_amount: toMoney(row.pending_amount),

            failed_amount: toMoney(row.failed_amount),

            total_reversed: toMoney(row.total_reversed),

            rent_collected: toMoney(row.rent_collected),

            available_tenant_credit: toMoney(
                row.available_tenant_credit
            ),
        },
    };
}

// ==========================================
// LANDLORD PAYMENT HISTORY
// ==========================================

async function getLandlordPayments(userId, filters = {}) {
    const landlordId = await getLandlordId(userId);

    const {
        propertyId,
        status,
        paymentMethod,
        search,
        fromDate,
        toDate,
    } = filters;

    // Pagination defaults.
    const page = Math.max(
        1,
        Number.parseInt(filters.page, 10) || 1
    );

    const limit = Math.min(
        100,
        Math.max(
            1,
            Number.parseInt(filters.limit, 10) || 20
        )
    );

    const offset = (page - 1) * limit;

    // Validate payment status.
    const allowedStatuses = [
        "pending",
        "confirmed",
        "partially_reversed",
        "reversed",
        "failed",
    ];

    if (status && !allowedStatuses.includes(status)) {
        throw createError("Invalid payment status.");
    }

    // Validate payment method.
    const allowedMethods = [
        "cash",
        "bank_transfer",
        "card",
        "mpesa",
        "other",
    ];

    if (
        paymentMethod &&
        !allowedMethods.includes(paymentMethod)
    ) {
        throw createError("Invalid payment method.");
    }

    // Validate date format.
    function validateDate(value, fieldName) {
        if (!value) return;

        if (
            typeof value !== "string" ||
            !/^\d{4}-\d{2}-\d{2}$/.test(value)
        ) {
            throw createError(
                `${fieldName} must use YYYY-MM-DD format.`
            );
        }

        const date = new Date(`${value}T00:00:00.000Z`);

        if (
            Number.isNaN(date.getTime()) ||
            date.toISOString().slice(0, 10) !== value
        ) {
            throw createError(
                `${fieldName} is not a valid date.`
            );
        }
    }

    validateDate(fromDate, "fromDate");
    validateDate(toDate, "toDate");

    if (fromDate && toDate && fromDate > toDate) {
        throw createError(
            "fromDate cannot be later than toDate."
        );
    }

    // Build safe parameterized filters.
    const conditions = ["pr.landlord_id = $1"];
    const values = [landlordId];

    function addFilter(condition, value) {
        values.push(value);

        conditions.push(
            condition.replace("?", `$${values.length}`)
        );
    }

    if (propertyId) {
        addFilter("p.property_id = ?", propertyId);
    }

    if (status) {
        addFilter("p.status = ?", status);
    }

    if (paymentMethod) {
        addFilter("p.payment_method = ?", paymentMethod);
    }

    if (fromDate) {
        addFilter("p.payment_date >= ?::date", fromDate);
    }

    if (toDate) {
        addFilter(
            "p.payment_date < (?::date + INTERVAL '1 day')",
            toDate
        );
    }

    if (
        typeof search === "string" &&
        search.trim()
    ) {
        const searchValue = `%${search.trim()}%`;

        const firstSearchParameter = values.length + 1;

        values.push(
            searchValue,
            searchValue,
            searchValue,
            searchValue
        );

        conditions.push(`
            (
                u.full_name ILIKE $${firstSearchParameter}
                OR u.email ILIKE $${firstSearchParameter + 1}
                OR pr.property_name ILIKE $${firstSearchParameter + 2}
                OR p.payment_reference ILIKE $${firstSearchParameter + 3}
            )
        `);
    }

    const whereClause = conditions.join(" AND ");

    // Retrieve matching payments and their complete
    // reversal history.
    const paymentsQuery = `
        SELECT
            p.id,
            p.amount,
            p.payment_method,
            p.payment_reference,
            p.status,
            p.payment_date,
            p.created_at,
            p.confirmed_at,
            p.confirmation_source,

            p.property_id,
            pr.property_name,

            p.tenant_id,
            u.full_name AS tenant_name,
            u.email AS tenant_email,

            p.property_tenant_id,

            COALESCE(
                reversal_totals.total_reversed,
                0
            ) AS total_reversed,

            COALESCE(
                reversal_totals.reversal_count,
                0
            ) AS reversal_count,

            reversal_totals.latest_reversal_date,

            COALESCE(
                reversal_totals.reversal_history,
                '[]'::json
            ) AS reversal_history,

            CASE
                WHEN p.status IN (
                    'confirmed',
                    'partially_reversed',
                    'reversed'
                )
                THEN GREATEST(
                    p.amount - COALESCE(
                        reversal_totals.total_reversed,
                        0
                    ),
                    0
                )
                ELSE 0
            END AS net_received

        FROM payments p

        JOIN properties pr
            ON pr.id = p.property_id

        JOIN landlord_profiles lp
            ON lp.id = pr.landlord_id

        JOIN tenant_profiles tp
            ON tp.id = p.tenant_id

        JOIN users u
            ON u.id = tp.user_id

        LEFT JOIN (
            SELECT
                payment_id,

                SUM(amount) AS total_reversed,

                COUNT(*) AS reversal_count,

                MAX(created_at) AS latest_reversal_date,

                JSON_AGG(
                    JSON_BUILD_OBJECT(
                        'id', id,
                        'amount', amount,
                        'reason', reason,
                        'external_reference', external_reference,
                        'reversed_by', reversed_by,
                        'created_at', created_at
                    )
                    ORDER BY created_at DESC, id DESC
                ) AS reversal_history

            FROM payment_reversals

            GROUP BY payment_id
        ) reversal_totals
            ON reversal_totals.payment_id = p.id

        WHERE ${whereClause}

        ORDER BY
            p.payment_date DESC,
            p.created_at DESC

        LIMIT $${values.length + 1}
        OFFSET $${values.length + 2};
    `;

    const paymentsResult = await pool.query(
        paymentsQuery,
        [...values, limit, offset]
    );

    // Retrieve the total number of matching records.
    const countQuery = `
        SELECT COUNT(*) AS total

        FROM payments p

        JOIN properties pr
            ON pr.id = p.property_id

        JOIN landlord_profiles lp
            ON lp.id = pr.landlord_id

        JOIN tenant_profiles tp
            ON tp.id = p.tenant_id

        JOIN users u
            ON u.id = tp.user_id

        WHERE ${whereClause};
    `;

    const countResult = await pool.query(
        countQuery,
        values
    );

    const total = Number(countResult.rows[0].total);

    const payments = paymentsResult.rows.map((payment) => ({
        id: payment.id,

        amount: toMoney(payment.amount),

        payment_method: payment.payment_method,

        payment_reference: payment.payment_reference,

        status: payment.status,

        payment_date: payment.payment_date,

        created_at: payment.created_at,

        confirmed_at: payment.confirmed_at,

        confirmation_source: payment.confirmation_source,

        total_reversed: toMoney(payment.total_reversed),

        net_received: toMoney(payment.net_received),

        // Reversal summary.
        reversal_count: Number(payment.reversal_count),

        latest_reversal_date: payment.latest_reversal_date,

        // Every reversal remains available for audit history.
        reversal_history: (payment.reversal_history || []).map(
            (reversal) => ({
                id: reversal.id,
                amount: toMoney(reversal.amount),
                reason: reversal.reason,
                external_reference: reversal.external_reference,
                reversed_by: reversal.reversed_by,
                created_at: reversal.created_at,
            })
        ),

        property: {
            id: payment.property_id,
            property_name: payment.property_name,
        },

        tenant: {
            id: payment.tenant_id,
            full_name: payment.tenant_name,
            email: payment.tenant_email,
        },

        property_tenant_id: payment.property_tenant_id,
    }));

    return {
        success: true,

        pagination: {
            page,
            limit,
            total,
            total_pages: Math.ceil(total / limit),
        },

        count: payments.length,

        payments,
    };
}

// ==========================================
// EXPORTS
// ==========================================

module.exports = {
    getLandlordPaymentSummary,
    getLandlordPayments,
};
