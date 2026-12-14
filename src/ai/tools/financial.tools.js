
const {
    getLandlordFinancialSummary,
} = require("../../services/landlordFinancialService");

const {
    getTenantFinancialSummary,
    getTenantRentCharges,
} = require("../../services/tenantFinancialService");

const FINANCIAL_TOOLS = [
    {
        type: "function",
        function: {
            name: "get_my_financial_summary",
            description:
                "Retrieve the authenticated landlord's or tenant's own financial summary.",
            parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_my_rent_charges",
            description:
                "Retrieve rent charges belonging to the authenticated tenant.",
            parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
            },
        },
    },
];

async function executeGetMyFinancialSummary({
    userContext,
    arguments: toolArguments = {},
}) {
    validateUserContext(userContext);
    validateEmptyArguments(toolArguments);

    switch (userContext.role) {
        case "landlord": {
            const summary = await getLandlordFinancialSummary(
                userContext.userId
            );

            return {
                success: true,
                summary,
            };
        }

        case "tenant": {
            const summary = await getTenantFinancialSummary(
                userContext.userId
            );

            return {
                success: true,
                summary,
            };
        }

        default:
            throw new Error(
                "Your role is not authorized to access this financial summary."
            );
    }
}

async function executeGetMyRentCharges({
    userContext,
    arguments: toolArguments = {},
}) {
    validateUserContext(userContext);
    validateEmptyArguments(toolArguments);

    if (userContext.role !== "tenant") {
        throw new Error(
            "Only tenants can retrieve their rent charges using this tool."
        );
    }

    const charges = await getTenantRentCharges(
        userContext.userId
    );

    return {
        success: true,
        charges,
        count: charges.length,
    };
}

function validateUserContext(userContext) {
    if (
        !userContext ||
        !userContext.userId ||
        !userContext.role
    ) {
        throw new Error("Authenticated user context is required.");
    }
}

function validateEmptyArguments(args) {
    if (
        !args ||
        typeof args !== "object" ||
        Array.isArray(args) ||
        Object.keys(args).length > 0
    ) {
        throw new Error("This tool does not accept arguments.");
    }
}

module.exports = {
    FINANCIAL_TOOLS,
    executeGetMyFinancialSummary,
    executeGetMyRentCharges,
};
