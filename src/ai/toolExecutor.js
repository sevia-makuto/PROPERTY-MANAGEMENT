
const { z } = require("zod");

const {
    getToolByName,
} = require("./toolRegistry");

const ALLOWED_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
    "tenant",
];

const uuidSchema = z.string().uuid();

const unitStatusSchema = z.enum([
    "active",
    "maintenance",
    "inactive",
    "archived",
    "all",
]);

const propertyStatusSchema = z.enum([
    "active",
    "archived",
    "all",
]);

const argumentSchemas = {

    // LEASE TOOLS

    get_leases: z.object({
        status: z.enum([
            "all",
            "scheduled",
            "active",
            "ended",
            "cancelled",
        ]),
    }).strict(),

    get_lease_by_id: z.object({
        leaseId: uuidSchema,
    }).strict(),

    get_lease_history: z.object({
        leaseId: uuidSchema,
    }).strict(),

    

    // PROPERTY TOOLS

    get_my_properties: z.object({
        status: propertyStatusSchema.optional(),
    }).strict(),

    get_property_units: z.object({
        propertyId: uuidSchema,
        status: unitStatusSchema.optional(),
    }).strict(),

    get_my_units: z.object({
    status: unitStatusSchema.optional(),
        }).strict(),

    get_all_units: z.object({
        status: unitStatusSchema.optional(),
        search: z.string().max(200).optional(),
    }).strict(),

    // TENANT TOOLS

    get_my_tenant_profile: z.object({}).strict(),

    get_tenants_by_property: z.object({
        propertyId: uuidSchema,
    }).strict(),

    get_my_tenant_financial_summary: z.object({}).strict(),

    get_my_tenant_rent_charges: z.object({}).strict(),

    get_my_tenant_payment_history: z.object({}).strict(),
};

// ======================================================
// VALIDATE AUTHENTICATED USER CONTEXT
// ======================================================

function validateUserContext(userContext) {
    if (
        !userContext ||
        !userContext.userId ||
        !ALLOWED_ROLES.includes(userContext.role)
    ) {
        throw new Error("Valid authenticated user context is required.");
    }
}

// ======================================================
// EXECUTE A REGISTERED AI TOOL
// ======================================================

async function executeTool({
    toolName,
    arguments: toolArguments,
    userContext,
}) {
    validateUserContext(userContext);

    if (
        typeof toolName !== "string" ||
        !toolName.trim()
    ) {
        throw new Error("A valid tool name is required.");
    }

    // 1. Find the requested tool and check role access.
    const tool = getToolByName(toolName, userContext.role);

    // 2. Find the validation schema.
    const schema = argumentSchemas[toolName];

    if (!schema) {
        throw new Error("No validation schema exists for this tool.");
    }

    // 3. Validate arguments.
    const validation = schema.safeParse(toolArguments);

    if (!validation.success) {
        return {
            success: false,
            error: "Invalid tool arguments.",
            details: validation.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
            })),
        };
    }

    // 4. Execute the backend function.
    try {
        const result = await tool.handler(
            userContext,
            validation.data
        );

        return {
            success: true,
            toolName,
            data: result,
        };

    } catch (error) {
        console.error(
            `AI tool execution error (${toolName}):`,
            error.message
        );

        return {
            success: false,
            toolName,
            error: error.message ||
                "The requested operation could not be completed.",
        };
    }
}

module.exports = {
    executeTool,
};
