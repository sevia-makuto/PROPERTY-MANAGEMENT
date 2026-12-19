
const pool = require("../../config/db");

const PROPERTY_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
];

const UNIT_STATUSES = [
    "active",
    "maintenance",
    "inactive",
    "archived",
    "all",
];

function validateUserContext(userContext) {
    if (
        !userContext ||
        !userContext.userId ||
        !PROPERTY_ROLES.includes(userContext.role)
    ) {
        throw new Error(
            "Authenticated property-management access is required."
        );
    }
}

function validateStatus(status, allowedStatuses) {
    if (!allowedStatuses.includes(status)) {
        throw new Error("Invalid status filter.");
    }
}

// ======================================================
// GET PROPERTIES ACCESSIBLE TO THE AUTHENTICATED USER
// ======================================================

async function executeGetMyProperties({
    userContext,
    arguments: toolArguments = {},
}) {
    validateUserContext(userContext);

    const status = toolArguments.status || "active";

    validateStatus(status, ["active", "archived", "all"]);

    let query;
    let values;

    if (userContext.role === "landlord") {
        query = `
            SELECT
                p.id,
                p.property_name,
                p.description,
                p.address,
                p.county,
                p.town,
                p.is_active,
                p.created_at,
                p.updated_at
            FROM properties p
            JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
            WHERE lp.user_id = $1
            AND (
                $2 = 'all'
                OR ($2 = 'active' AND p.is_active = TRUE)
                OR ($2 = 'archived' AND p.is_active = FALSE)
            )
            ORDER BY p.created_at DESC
        `;

        values = [userContext.userId, status];

    } else if (userContext.role === "property_manager") {
        query = `
            SELECT
                p.id,
                p.property_name,
                p.description,
                p.address,
                p.county,
                p.town,
                p.is_active,
                p.created_at,
                p.updated_at,
                u.full_name AS landlord_name,
                u.email AS landlord_email,
                pm.assigned_at
            FROM property_managers pm
            JOIN properties p
                ON p.id = pm.property_id
            JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
            JOIN users u
                ON u.id = lp.user_id
            WHERE pm.manager_user_id = $1
            AND pm.status = 'approved'
            AND pm.revoked_at IS NULL
            AND (
                $2 = 'all'
                OR ($2 = 'active' AND p.is_active = TRUE)
                OR ($2 = 'archived' AND p.is_active = FALSE)
            )
            ORDER BY pm.assigned_at DESC
        `;

        values = [userContext.userId, status];

    } else {
        query = `
            SELECT
                p.id,
                p.property_name,
                p.description,
                p.address,
                p.county,
                p.town,
                p.is_active,
                p.created_at,
                p.updated_at,
                u.full_name AS landlord_name,
                u.email AS landlord_email
            FROM properties p
            JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
            JOIN users u
                ON u.id = lp.user_id
            WHERE
                $1 = 'all'
                OR ($1 = 'active' AND p.is_active = TRUE)
                OR ($1 = 'archived' AND p.is_active = FALSE)
            ORDER BY p.created_at DESC
        `;

        values = [status];
    }

    const result = await pool.query(query, values);

    return {
        success: true,
        status_filter: status,
        count: result.rows.length,
        properties: result.rows,
    };
}

// ======================================================
// GET UNITS BELONGING TO AN ACCESSIBLE PROPERTY
// ======================================================

async function getPropertyUnits(userContext, args = {}) {
    validateUserContext(userContext);

    const { propertyId, status = "active" } = args;

    if (!propertyId) {
        throw new Error("A property UUID is required.");
    }

    validateStatus(status, UNIT_STATUSES);

    let accessQuery;
    let accessValues;

    if (userContext.role === "landlord") {
        accessQuery = `
            SELECT
                p.id,
                p.property_name,
                p.address,
                p.county,
                p.town
            FROM properties p
            JOIN landlord_profiles lp
                ON lp.id = p.landlord_id
            WHERE p.id = $1
            AND lp.user_id = $2
        `;

        accessValues = [propertyId, userContext.userId];

    } else if (userContext.role === "property_manager") {
        accessQuery = `
            SELECT
                p.id,
                p.property_name,
                p.address,
                p.county,
                p.town
            FROM properties p
            JOIN property_managers pm
                ON pm.property_id = p.id
            WHERE p.id = $1
            AND pm.manager_user_id = $2
            AND pm.status = 'approved'
            AND pm.revoked_at IS NULL
        `;

        accessValues = [propertyId, userContext.userId];

    } else {
        accessQuery = `
            SELECT
                p.id,
                p.property_name,
                p.address,
                p.county,
                p.town
            FROM properties p
            WHERE p.id = $1
        `;

        accessValues = [propertyId];
    }

    const propertyResult = await pool.query(
        accessQuery,
        accessValues
    );

    if (propertyResult.rows.length === 0) {
        throw new Error(
            "Property not found or you do not have access to it."
        );
    }

    const property = propertyResult.rows[0];

    const unitsResult = await pool.query(
        `
            SELECT
                id,
                property_id,
                unit_number,
                monthly_rent,
                description,
                status,
                created_at,
                updated_at
            FROM units
            WHERE property_id = $1
            AND ($2 = 'all' OR status = $2)
            ORDER BY unit_number ASC
        `,
        [propertyId, status]
    );

    return {
        success: true,
        property,
        property_id: propertyId,
        status_filter: status,
        count: unitsResult.rows.length,
        units: unitsResult.rows,
    };
}

// ======================================================
// GET UNITS ACROSS ALL ACCESSIBLE PROPERTIES
// ======================================================

async function getMyUnits(userContext, args = {}) {
    validateUserContext(userContext);

    const status = args.status || "active";

    validateStatus(status, UNIT_STATUSES);

    // Platform administrators can retrieve all platform units.
    if (userContext.role === "platform_admin") {
        return getAllUnits(userContext, {
            status,
            search: "",
        });
    }

    // Get only properties accessible to this user.
    const propertyResult = await executeGetMyProperties({
        userContext,
        arguments: {
            status: "active",
        },
    });

    const properties = propertyResult.properties;

    if (properties.length === 0) {
        return {
            success: true,
            status_filter: status,
            property_count: 0,
            total_units: 0,
            properties: [],
            message: "No accessible active properties were found.",
        };
    }

    // Retrieve units for each accessible property.
    // getPropertyUnits performs its own authorization check.
    const propertyUnits = await Promise.all(
        properties.map(async (property) => {
            const result = await getPropertyUnits(
                userContext,
                {
                    propertyId: property.id,
                    status,
                }
            );

            return {
                property: result.property,
                count: result.count,
                units: result.units,
            };
        })
    );

    const totalUnits = propertyUnits.reduce(
        (total, item) => total + item.count,
        0
    );

    return {
        success: true,
        status_filter: status,
        property_count: propertyUnits.length,
        total_units: totalUnits,
        properties: propertyUnits,
    };
}

// ======================================================
// GET ALL UNITS - PLATFORM ADMIN ONLY
// ======================================================

async function getAllUnits(userContext, args = {}) {
    if (
        !userContext ||
        !userContext.userId ||
        userContext.role !== "platform_admin"
    ) {
        throw new Error(
            "Only platform administrators can retrieve all platform units."
        );
    }

    const status = args.status || "all";
    const search = (args.search || "").trim();

    validateStatus(status, UNIT_STATUSES);

    const result = await pool.query(
        `
            SELECT
                u.id,
                u.property_id,
                u.unit_number,
                u.monthly_rent,
                u.description,
                u.status,
                u.created_at,
                u.updated_at,

                p.property_name,
                p.address,
                p.town,
                p.county,
                p.is_active AS property_is_active,

                lp.id AS landlord_profile_id,
                usr.id AS landlord_user_id,
                usr.full_name AS landlord_name,
                usr.email AS landlord_email

            FROM units u

            JOIN properties p
                ON p.id = u.property_id

            JOIN landlord_profiles lp
                ON lp.id = p.landlord_id

            JOIN users usr
                ON usr.id = lp.user_id

            WHERE
                ($1 = 'all' OR u.status = $1)

                AND (
                    $2 = ''
                    OR u.unit_number ILIKE '%' || $2 || '%'
                    OR p.property_name ILIKE '%' || $2 || '%'
                    OR p.address ILIKE '%' || $2 || '%'
                    OR p.town ILIKE '%' || $2 || '%'
                    OR p.county ILIKE '%' || $2 || '%'
                    OR usr.full_name ILIKE '%' || $2 || '%'
                    OR usr.email ILIKE '%' || $2 || '%'
                )

            ORDER BY
                p.property_name ASC,
                u.unit_number ASC
        `,
        [status, search]
    );

    return {
        success: true,
        status_filter: status,
        search,
        count: result.rows.length,
        units: result.rows,
    };
}

module.exports = {
    executeGetMyProperties,
    getPropertyUnits,
    getMyUnits,
    getAllUnits,
};
