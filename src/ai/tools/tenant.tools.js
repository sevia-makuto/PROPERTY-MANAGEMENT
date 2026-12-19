
const pool = require("../../config/db");

const {
    getTenantFinancialSummary,
    getTenantRentCharges,
} = require("../../services/tenantFinancialService");

const {
    getTenantPaymentHistory,
} = require("../../services/tenantPaymentHistoryService");

const ALLOWED_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
    "tenant",
];

function validateUserContext(userContext) {
    if (
        !userContext?.userId ||
        !ALLOWED_ROLES.includes(userContext.role)
    ) {
        throw new Error("Valid authenticated user context is required.");
    }
}

function validateUuid(value, fieldName) {
    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (typeof value !== "string" || !uuidPattern.test(value)) {
        throw new Error(`A valid ${fieldName} is required.`);
    }
}

// ======================================================
// 1. GET AUTHENTICATED TENANT'S PROFILE
// ======================================================

async function getMyTenantProfile(userContext) {
    validateUserContext(userContext);

    if (userContext.role !== "tenant") {
        throw new Error("This operation is available to tenants only.");
    }

    const result = await pool.query(
        `
        SELECT
            tp.id AS tenant_profile_id,
            tp.phone,
            tp.created_at AS profile_created_at,
            u.id AS user_id,
            u.full_name,
            u.email

        FROM tenant_profiles tp

        JOIN users u
            ON u.id = tp.user_id

        WHERE tp.user_id = $1
        AND u.is_active = TRUE

        LIMIT 1
        `,
        [userContext.userId]
    );

    if (result.rows.length === 0) {
        return null;
    }

    const tenant = result.rows[0];

    const propertiesResult = await pool.query(
        `
        SELECT
            pt.id AS association_id,
            pt.status AS association_status,
            pt.created_at AS associated_at,

            p.id AS property_id,
            p.property_name,
            p.address,
            p.county,
            p.town,

            landlord.full_name AS landlord_name

        FROM property_tenants pt

        JOIN properties p
            ON p.id = pt.property_id

        JOIN landlord_profiles lp
            ON lp.id = p.landlord_id

        JOIN users landlord
            ON landlord.id = lp.user_id

        WHERE pt.tenant_id = $1
        AND pt.status = 'active'
        AND p.is_active = TRUE

        ORDER BY pt.created_at DESC
        `,
        [tenant.tenant_profile_id]
    );

    return {
        tenant,
        properties: propertiesResult.rows,
    };
}

// ======================================================
// 2. GET TENANTS ASSOCIATED WITH A PROPERTY
// ======================================================

async function getTenantsByProperty(userContext, propertyId) {
    validateUserContext(userContext);
    validateUuid(propertyId, "property ID");

    const accessResult = await pool.query(
        `
        SELECT p.id

        FROM properties p

        WHERE p.id = $1
        AND (
            $2 = 'platform_admin'

            OR (
                $2 = 'landlord'
                AND p.landlord_id = (
                    SELECT lp.id
                    FROM landlord_profiles lp
                    WHERE lp.user_id = $3
                )
            )

            OR (
                $2 = 'property_manager'
                AND p.is_active = TRUE
                AND EXISTS (
                    SELECT 1
                    FROM property_managers pm
                    WHERE pm.property_id = p.id
                    AND pm.manager_user_id = $3
                    AND pm.status = 'approved'
                    AND pm.revoked_at IS NULL
                )
            )
        )
        `,
        [
            propertyId,
            userContext.role,
            userContext.userId,
        ]
    );

    if (accessResult.rows.length === 0) {
        return null;
    }

    const tenantsResult = await pool.query(
        `
        SELECT
            pt.id AS association_id,
            pt.status AS association_status,
            pt.created_at AS associated_at,

            tp.id AS tenant_profile_id,

            u.id AS user_id,
            u.full_name,
            u.email,
            tp.phone

        FROM property_tenants pt

        JOIN tenant_profiles tp
            ON tp.id = pt.tenant_id

        JOIN users u
            ON u.id = tp.user_id

        WHERE pt.property_id = $1

        ORDER BY pt.created_at DESC
        `,
        [propertyId]
    );

    return {
        propertyId,
        count: tenantsResult.rows.length,
        tenants: tenantsResult.rows,
    };
}

// ======================================================
// 3. GET AUTHENTICATED TENANT'S FINANCIAL SUMMARY
// ======================================================

async function getMyTenantFinancialSummary(userContext) {
    validateUserContext(userContext);

    if (userContext.role !== "tenant") {
        throw new Error("This operation is available to tenants only.");
    }

    return await getTenantFinancialSummary(userContext.userId);
}

// ======================================================
// 4. GET AUTHENTICATED TENANT'S RENT CHARGES
// ======================================================

async function getMyTenantRentCharges(userContext) {
    validateUserContext(userContext);

    if (userContext.role !== "tenant") {
        throw new Error("This operation is available to tenants only.");
    }

    return await getTenantRentCharges(userContext.userId);
}

// ======================================================
// 5. GET AUTHENTICATED TENANT'S PAYMENT HISTORY
// ======================================================

async function getMyTenantPaymentHistory(userContext) {
    validateUserContext(userContext);

    if (userContext.role !== "tenant") {
        throw new Error("This operation is available to tenants only.");
    }

    return await getTenantPaymentHistory(userContext.userId);
}

module.exports = {
    getMyTenantProfile,
    getTenantsByProperty,
    getMyTenantFinancialSummary,
    getMyTenantRentCharges,
    getMyTenantPaymentHistory,
};
