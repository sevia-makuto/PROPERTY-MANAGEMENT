
const fs = require("fs/promises");
const path = require("path");

const pool = require("../config/db");
const knowledgeService = require("./knowledge.service");

const KNOWLEDGE_BASE_DIR = path.resolve(
    __dirname,
    "../../knowledge-base"
);

const DEFAULT_AUDIENCE_ROLES = [
    "landlord",
    "property_manager",
    "tenant",
    "platform_admin",
];

const INTERNAL_AUDIENCE_ROLES = ["platform_admin"];

const PUBLIC_CATEGORIES = [
    "getting started",
    "authentication",
    "properties",
    "units",
    "tenants",
    "managers",
    "leases",
    "payments",
    "maintenance",
    "notifications",
    "support",
];

const INTERNAL_CATEGORIES = [
    "administration",
    "security",
    "technical",
];

class IngestionError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = "IngestionError";
        this.statusCode = statusCode;
    }
}

function normalizeFolderName(value) {
    return String(value || "")
        .replace(/[-_]+/g, " ")
        .trim()
        .toLowerCase();
}

function normalizeContent(content) {
    return String(content ?? "")
        .replace(/^\uFEFF/, "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .trimEnd();
}

function extractFrontmatter(content) {
    const lines = content.split(/\r?\n/);

    if (lines[0]?.replace(/^\uFEFF/, "").trim() !== "---") {
        return { metadata: {}, body: content };
    }

    const closingIndex = lines.findIndex(
        (line, index) => index > 0 && line.trim() === "---"
    );

    if (closingIndex === -1) {
        return { metadata: {}, body: content };
    }

    const metadata = {};
    let currentArrayKey = null;

    for (const line of lines.slice(1, closingIndex)) {
        const arrayItem = line.match(/^\s+-\s+(.+)\s*$/);

        if (arrayItem && currentArrayKey) {
            metadata[currentArrayKey].push(
                arrayItem[1].trim().replace(/^["']|["']$/g, "")
            );
            continue;
        }

        const field = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);

        if (!field) {
            currentArrayKey = null;
            continue;
        }

        const key = field[1].trim();
        const value = field[2].trim();

        if (!value) {
            metadata[key] = [];
            currentArrayKey = key;
        } else {
            metadata[key] = value.replace(/^["']|["']$/g, "");
            currentArrayKey = null;
        }
    }

    return {
        metadata,
        body: lines.slice(closingIndex + 1).join("\n"),
    };
}

function generateSlug(filePath) {
    const relativePath = path.relative(
        KNOWLEDGE_BASE_DIR,
        filePath
    );

    return relativePath
        .replace(/\.md$/i, "")
        .split(path.sep)
        .join("-")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
}

function extractTitle(content, filename) {
    const { metadata, body } = extractFrontmatter(content);

    if (metadata.title) {
        return metadata.title.trim();
    }

    const heading = body.match(/^#\s+(.+)$/m);

    if (heading) {
        return heading[1].trim();
    }

    return path.basename(filename, path.extname(filename))
        .replace(/[-_]+/g, " ");
}

function extractSummary(content) {
    const { metadata, body } = extractFrontmatter(content);

    if (
        typeof metadata.summary === "string" &&
        metadata.summary.trim()
    ) {
        return metadata.summary.trim().substring(0, 500);
    }

    const lines = body.split(/\r?\n/);

    for (const line of lines) {
        const trimmed = line.trim();

        if (
            !trimmed ||
            trimmed.startsWith("#") ||
            trimmed.startsWith("```") ||
            trimmed.startsWith("|") ||
            trimmed.startsWith("-") ||
            trimmed.startsWith("*")
        ) {
            continue;
        }

        const summary = trimmed
            .replace(/\*\*/g, "")
            .replace(/\*/g, "");

        if (summary.length > 0) {
            return summary.substring(0, 500);
        }
    }

    return null;
}

function getCategory(filePath, metadata = {}) {
    if (metadata.category) {
        return normalizeFolderName(metadata.category).substring(0, 50);
    }

    const relativePath = path.relative(
        KNOWLEDGE_BASE_DIR,
        path.dirname(filePath)
    );

    const folder = relativePath.split(path.sep)[0];

    if (!folder || folder === ".") {
        return "general";
    }

    return normalizeFolderName(folder).substring(0, 50);
}

function getDocumentAccess(category) {
    const normalizedCategory = normalizeFolderName(category);

    if (
        INTERNAL_CATEGORIES.includes(normalizedCategory) ||
        !PUBLIC_CATEGORIES.includes(normalizedCategory)
    ) {
        return {
            visibility: "internal",
            audience_roles: INTERNAL_AUDIENCE_ROLES,
        };
    }

    return {
        visibility: "public",
        audience_roles: DEFAULT_AUDIENCE_ROLES,
    };
}

async function validateFilePath(filePath) {
    if (typeof filePath !== "string" || !filePath.trim()) {
        throw new IngestionError(
            "A Markdown file path is required."
        );
    }

    const resolvedPath = path.resolve(filePath);

    const relativePath = path.relative(
        KNOWLEDGE_BASE_DIR,
        resolvedPath
    );

    if (
        !relativePath ||
        relativePath.startsWith("..") ||
        path.isAbsolute(relativePath)
    ) {
        throw new IngestionError(
            "The requested file is outside the knowledge base."
        );
    }

    if (path.extname(resolvedPath).toLowerCase() !== ".md") {
        throw new IngestionError(
            "Only Markdown (.md) files can be imported."
        );
    }

    let realPath;
    let realRoot;

    try {
        [realPath, realRoot] = await Promise.all([
            fs.realpath(resolvedPath),
            fs.realpath(KNOWLEDGE_BASE_DIR),
        ]);
    } catch {
        throw new IngestionError(
            "The requested Markdown file or knowledge base does not exist.",
            404
        );
    }

    const realRelativePath = path.relative(realRoot, realPath);

    if (
        !realRelativePath ||
        realRelativePath.startsWith("..") ||
        path.isAbsolute(realRelativePath)
    ) {
        throw new IngestionError(
            "The file resolves outside the knowledge base."
        );
    }

    const stats = await fs.stat(realPath);

    if (!stats.isFile()) {
        throw new IngestionError(
            "The requested path is not a file."
        );
    }

    return realPath;
}

function normalizeAudienceRoles(roles) {
    if (!Array.isArray(roles)) {
        return [];
    }

    return [...roles].map(String).sort();
}

function getChangedArticleFields(existing, incoming) {
    const changedFields = [];

    const fieldsToCompare = [
        "title",
        "slug",
        "category",
        "summary",
        "visibility",
    ];

    for (const field of fieldsToCompare) {
        const oldValue = existing[field] ?? null;
        const newValue = incoming[field] ?? null;

        if (oldValue !== newValue) {
            changedFields.push(field);
        }
    }

    if (
        normalizeContent(existing.content) !==
        normalizeContent(incoming.content)
    ) {
        changedFields.push("content");
    }

    const oldRoles = normalizeAudienceRoles(
        existing.audience_roles
    );

    const newRoles = normalizeAudienceRoles(
        incoming.audience_roles
    );

    if (
        JSON.stringify(oldRoles) !==
        JSON.stringify(newRoles)
    ) {
        changedFields.push("audience_roles");
    }

    return changedFields;
}

async function ingestMarkdownFile(filePath, actorId) {
    if (!actorId) {
        throw new IngestionError(
            "An authenticated administrator is required.",
            401
        );
    }

    const validatedPath = await validateFilePath(filePath);

    const content = await fs.readFile(validatedPath, "utf8");

    if (!content.trim()) {
        throw new IngestionError(
            "The Markdown document is empty."
        );
    }

    const filename = path.basename(validatedPath);
    const slug = generateSlug(validatedPath);

    const { metadata } = extractFrontmatter(content);

    const title = extractTitle(content, filename);
    const summary = extractSummary(content);
    const category = getCategory(validatedPath, metadata);
    const access = getDocumentAccess(category);

    const articleData = {
        title,
        slug,
        category,
        summary,
        content,
        visibility: access.visibility,
        audience_roles: access.audience_roles,
    };

    const existingResult = await pool.query(
        `SELECT
            id,
            title,
            slug,
            category,
            summary,
            content,
            visibility,
            audience_roles,
            status
         FROM support_articles
         WHERE slug = $1
         LIMIT 1`,
        [slug]
    );

    if (existingResult.rows.length > 0) {
        const existingArticle = existingResult.rows[0];

        const changedFields = getChangedArticleFields(
            existingArticle,
            articleData
        );

        console.log(
            `[Knowledge Ingestion] ${slug} changed fields:`,
            changedFields
        );

        if (changedFields.length === 0) {
            return {
                imported: false,
                synchronized: false,
                skipped: true,
                message: "Document is unchanged. No database update was necessary.",
                article: existingArticle,
            };
        }

        const article = await knowledgeService.updateArticle(
            existingArticle.id,
            articleData,
            actorId,
            "Synchronized from the Markdown knowledge-base file."
        );

        return {
            imported: false,
            synchronized: true,
            skipped: false,
            message: "Existing article synchronized. It has not been published.",
            article,
        };
    }

    const article = await knowledgeService.createArticle(
        articleData,
        actorId
    );

    return {
        imported: true,
        synchronized: false,
        skipped: false,
        message: "New Markdown document imported as a draft.",
        article,
    };
}

async function ingestKnowledgeBase(actorId) {
    if (!actorId) {
        throw new IngestionError(
            "An authenticated administrator is required.",
            401
        );
    }

    const results = [];

    async function walkDirectory(directory) {
        const entries = await fs.readdir(directory, {
            withFileTypes: true,
        });

        for (const entry of entries) {
            const fullPath = path.join(directory, entry.name);

            if (entry.isSymbolicLink()) {
                results.push({
                    filename: entry.name,
                    imported: false,
                    synchronized: false,
                    skipped: false,
                    error: "Symbolic links are not allowed in the knowledge base.",
                });
                continue;
            }

            if (entry.isDirectory()) {
                await walkDirectory(fullPath);
                continue;
            }

            if (
                entry.isFile() &&
                path.extname(entry.name).toLowerCase() === ".md"
            ) {
                try {
                    const result = await ingestMarkdownFile(
                        fullPath,
                        actorId
                    );

                    results.push({
                        filename: path.relative(
                            KNOWLEDGE_BASE_DIR,
                            fullPath
                        ),
                        ...result,
                    });
                } catch (error) {
                    results.push({
                        filename: path.relative(
                            KNOWLEDGE_BASE_DIR,
                            fullPath
                        ),
                        imported: false,
                        synchronized: false,
                        skipped: false,
                        error: error.message,
                    });
                }
            }
        }
    }

    await walkDirectory(KNOWLEDGE_BASE_DIR);

    return {
        total: results.length,
        imported: results.filter(item => item.imported).length,
        synchronized: results.filter(item => item.synchronized).length,
        skipped: results.filter(item => item.skipped).length,
        failed: results.filter(item => item.error).length,
        results,
    };
}

module.exports = {
    IngestionError,
    ingestMarkdownFile,
    ingestKnowledgeBase,
    getDocumentAccess,
};
