
const {
    getLandlordPaymentHistory,
} = require("../../services/landlordPaymentHistoryService");

const {
    getTenantPaymentHistory,
} = require("../../services/tenantPaymentHistoryService");

const PAYMENT_TOOLS = [
    {
        type: "function",
        function: {
            name: "get_my_payment_history",
            description:
                "Retrieve the authenticated landlord's or tenant's own payment history.",
            parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
            },
        },
    },
];

async function executeGetMyPaymentHistory({
    userContext,
    arguments: toolArguments = {},
}) {
    validateUserContext(userContext);
    validateEmptyArguments(toolArguments);

    let payments;

    switch (userContext.role) {
        case "landlord":
            payments = await getLandlordPaymentHistory(
                userContext.userId
            );
            break;

        case "tenant":
            payments = await getTenantPaymentHistory(
                userContext.userId
            );
            break;

        default:
            throw new Error(
                "Your role is not authorized to access payment history."
            );
    }

    return {
        success: true,
        count: payments.length,
        payments,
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
    PAYMENT_TOOLS,
    executeGetMyPaymentHistory,
};
