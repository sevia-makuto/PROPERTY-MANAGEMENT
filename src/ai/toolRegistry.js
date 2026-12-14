
const leaseTools = require("./tools/lease.tools");
const tenantTools = require("./tools/tenant.tools");
const propertyTools = require("./tools/property.tools");

const ALL_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
    "tenant",
];

const TENANT_ROLES = ["tenant"];

const PROPERTY_ACCESS_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
];

const PROPERTY_MANAGEMENT_ROLES = [
    "platform_admin",
    "landlord",
    "property_manager",
];

const TOOL_REGISTRY = [
    // LEASE TOOLS

    {
        name: "get_leases",
        description:
            "Retrieve leases accessible to the authenticated user. " +
            "Filter by lease status.",
        allowedRoles: ALL_ROLES,
        parameters: {
            type: "object",
            properties: {
                status: {
                    type: "string",
                    enum: [
                        "all",
                        "scheduled",
                        "active",
                        "ended",
                        "cancelled",
                    ],
                },
            },
            required: ["status"],
            additionalProperties: false,
        },
        handler: (context, args) =>
            leaseTools.getLeases(context, args.status),
    },

    {
        name: "get_lease_by_id",
        description:
            "Retrieve detailed information about a specific accessible lease.",
        allowedRoles: ALL_ROLES,
        parameters: {
            type: "object",
            properties: {
                leaseId: {
                    type: "string",
                    description: "The UUID of the lease.",
                },
            },
            required: ["leaseId"],
            additionalProperties: false,
        },
        handler: (context, args) =>
            leaseTools.getLeaseById(context, args.leaseId),
    },

    {
        name: "get_lease_history",
        description:
            "Retrieve the renewal history of a particular lease.",
        allowedRoles: ALL_ROLES,
        parameters: {
            type: "object",
            properties: {
                leaseId: {
                    type: "string",
                    description: "The UUID of a lease in the renewal chain.",
                },
            },
            required: ["leaseId"],
            additionalProperties: false,
        },
        handler: (context, args) =>
            leaseTools.getLeaseHistory(context, args.leaseId),
    },

    // PROPERTY TOOLS

    {
        name: "get_my_properties",
        description:
            "List properties owned or managed by the authenticated user. " +
            "Use for property-listing requests. Does not require a property UUID.",
        allowedRoles: PROPERTY_MANAGEMENT_ROLES,
        parameters: {
            type: "object",
            properties: {
                status: {
                    type: "string",
                    enum: ["active", "archived", "all"],
                },
            },
            required: [],
            additionalProperties: false,
        },
        handler: (context, args) =>
            propertyTools.executeGetMyProperties({
                userContext: context,
                arguments: args,
            }),
    },

    {
        name: "get_my_units",
        description:
            "MANDATORY tool for general unit-listing requests. " +
            "Use when the user asks 'show me active units', " +
            "'list my units', or asks for units across their properties. " +
            "Does not require propertyId. Retrieves units across " +
            "properties accessible to the authenticated user. " +
            "Do not use get_property_units for general unit-listing requests.",
        allowedRoles: PROPERTY_ACCESS_ROLES,
        parameters: {
            type: "object",
            properties: {
                status: {
                    type: "string",
                    enum: [
                        "active",
                        "maintenance",
                        "inactive",
                        "archived",
                        "all",
                    ],
                    description: "Unit status filter.",
                },
            },
            required: [],
            additionalProperties: false,
        },
        handler: (context, args) =>
            propertyTools.getMyUnits(context, args),
    },

    {
        name: "get_property_units",
        description:
            "Retrieve units belonging to ONE specific property. " +
            "Use only when the user identifies a particular property " +
            "and its actual UUID is available. Requires propertyId.",
        allowedRoles: PROPERTY_ACCESS_ROLES,
        parameters: {
            type: "object",
            properties: {
                propertyId: {
                    type: "string",
                    description: "The actual property UUID.",
                },
                status: {
                    type: "string",
                    enum: [
                        "active",
                        "maintenance",
                        "inactive",
                        "archived",
                        "all",
                    ],
                },
            },
            required: ["propertyId"],
            additionalProperties: false,
        },
        handler: (context, args) =>
            propertyTools.getPropertyUnits(context, args),
    },

    {
        name: "get_all_units",
        description:
            "Retrieve units across the entire platform. " +
            "Platform administrators only.",
        allowedRoles: ["platform_admin"],
        parameters: {
            type: "object",
            properties: {
                status: {
                    type: "string",
                    enum: [
                        "active",
                        "maintenance",
                        "inactive",
                        "archived",
                        "all",
                    ],
                },
                search: {
                    type: "string",
                },
            },
            required: [],
            additionalProperties: false,
        },
        handler: (context, args) =>
            propertyTools.getAllUnits(context, args),
    },

    // TENANT TOOLS

    {
        name: "get_my_tenant_profile",
        description: "Retrieve the authenticated tenant's profile.",
        allowedRoles: TENANT_ROLES,
        parameters: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
        },
        handler: (context) =>
            tenantTools.getMyTenantProfile(context),
    },

    {
        name: "get_tenants_by_property",
        description:
            "Retrieve tenants associated with a property accessible to the user.",
        allowedRoles: PROPERTY_ACCESS_ROLES,
        parameters: {
            type: "object",
            properties: {
                propertyId: {
                    type: "string",
                },
            },
            required: ["propertyId"],
            additionalProperties: false,
        },
        handler: (context, args) =>
            tenantTools.getTenantsByProperty(context, args.propertyId),
    },

    {
        name: "get_my_tenant_financial_summary",
        description:
            "Retrieve the authenticated tenant's financial summary.",
        allowedRoles: TENANT_ROLES,
        parameters: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
        },
        handler: (context) =>
            tenantTools.getMyTenantFinancialSummary(context),
    },

    {
        name: "get_my_tenant_rent_charges",
        description:
            "Retrieve rent charges belonging to the authenticated tenant.",
        allowedRoles: TENANT_ROLES,
        parameters: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
        },
        handler: (context) =>
            tenantTools.getMyTenantRentCharges(context),
    },

    {
        name: "get_my_tenant_payment_history",
        description:
            "Retrieve the authenticated tenant's payment history.",
        allowedRoles: TENANT_ROLES,
        parameters: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
        },
        handler: (context) =>
            tenantTools.getMyTenantPaymentHistory(context),
    },
];

// Prevent accidental duplicate tool definitions.
const toolNames = TOOL_REGISTRY.map((tool) => tool.name);

if (new Set(toolNames).size !== toolNames.length) {
    throw new Error("Duplicate AI tool names detected.");
}

function getAvailableTools(role) {
    if (!ALL_ROLES.includes(role)) {
        throw new Error("Invalid or unsupported user role.");
    }

    return TOOL_REGISTRY
        .filter((tool) => tool.allowedRoles.includes(role))
        .map((tool) => ({
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
            },
        }));
}

function getToolByName(name, role) {
    if (!ALL_ROLES.includes(role)) {
        throw new Error("Invalid or unsupported user role.");
    }

    const tool = TOOL_REGISTRY.find(
        (item) => item.name === name
    );

    if (!tool) {
        throw new Error("Requested AI tool does not exist.");
    }

    if (!tool.allowedRoles.includes(role)) {
        throw new Error("You are not authorized to use this AI tool.");
    }

    return tool;
}

module.exports = {
    getAvailableTools,
    getToolByName,
};
