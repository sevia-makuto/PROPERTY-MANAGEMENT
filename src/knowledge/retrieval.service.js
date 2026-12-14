
const pool = require("../config/db");

const ALLOWED_ROLES = [
    "landlord",
    "property_manager",
    "tenant",
    "platform_admin",
];

const ARTICLE_STATUSES = [
    "draft",
    "review",
    "published",
    "archived",
];

const VISIBILITIES = ["public", "internal"];

class RetrievalError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = "RetrievalError";
        this.statusCode = statusCode;
    }
}

function validateRole(role) {
    if (!ALLOWED_ROLES.includes(role)) {
        throw new RetrievalError("Invalid user role.", 403);
    }
}

function validatePagination(limit, offset) {
    return {
        limit: Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10)),
        offset: Math.max(0, Number.parseInt(offset, 10) || 0),
    };
}

/**
 * AI knowledge retrieval.
 *
 * Only published articles are used as official AI guidance.
 * Platform admins can access all published articles,
 * including internal articles and all audience groups.
 */
async function searchKnowledge({
    query,
    role,
    limit = 5,
} = {}) {
    if (typeof query !== "string" || !query.trim()) {
        throw new RetrievalError("A search query is required.");
    }

    validateRole(role);

    const safeLimit = Math.min(
        10,
        Math.max(1, Number.parseInt(limit, 10) || 5)
    );

    const result = await pool.query(
        `WITH search_query AS (
            SELECT websearch_to_tsquery('english', $1) AS query
        )
        SELECT
            a.id,
            a.title,
            a.slug,
            a.category,
            a.summary,
            a.content,
            a.version,
            a.published_at,
            ts_rank(a.search_vector, search_query.query) AS relevance
        FROM support_articles a
        CROSS JOIN search_query
        WHERE
            a.status = 'published'
            AND a.is_published = true
            AND a.search_vector @@ search_query.query
            AND (
                $2 = 'platform_admin'
                OR (
                    a.visibility = 'public'
                    AND $2 = ANY(a.audience_roles)
                )
            )
        ORDER BY relevance DESC, a.published_at DESC
        LIMIT $3`,
        [query.trim(), role, safeLimit]
    );

    return {
        query: query.trim(),
        total: result.rows.length,
        sources: result.rows,
    };
}

/**
 * Administrator-only document management search.
 *
 * Includes every status, visibility and audience group.
 * The caller must also be protected by platform_admin
 * authorization at the route level.
 */
async function searchKnowledgeForAdmin({
    query = "",
    status,
    visibility,
    category,
    limit = 20,
    offset = 0,
} = {}) {
    const pagination = validatePagination(limit, offset);

    if (status && !ARTICLE_STATUSES.includes(status)) {
        throw new RetrievalError("Invalid article status.");
    }

    if (visibility && !VISIBILITIES.includes(visibility)) {
        throw new RetrievalError("Invalid article visibility.");
    }

    const result = await pool.query(
        `SELECT
            a.id,
            a.title,
            a.slug,
            a.category,
            a.summary,
            a.status,
            a.visibility,
            a.audience_roles,
            a.version,
            a.is_published,
            a.created_at,
            a.updated_at,
            a.published_at,
            a.archived_at,
            COUNT(*) OVER() AS total_count
         FROM support_articles a
         WHERE
            (
                $1 = ''
                OR a.title ILIKE '%' || $1 || '%'
                OR a.summary ILIKE '%' || $1 || '%'
                OR a.content ILIKE '%' || $1 || '%'
                OR a.category ILIKE '%' || $1 || '%'
            )
            AND ($2::text IS NULL OR a.status = $2)
            AND ($3::text IS NULL OR a.visibility = $3)
            AND ($4::text IS NULL OR a.category = $4)
         ORDER BY a.updated_at DESC
         LIMIT $5 OFFSET $6`,
        [
            query.trim(),
            status || null,
            visibility || null,
            category || null,
            pagination.limit,
            pagination.offset,
        ]
    );

    return {
        articles: result.rows,
        pagination: {
            limit: pagination.limit,
            offset: pagination.offset,
            total: result.rows.length
                ? Number(result.rows[0].total_count)
                : 0,
        },
    };
}

/**
 * Retrieve a published article for AI or help content.
 */
async function getArticleBySlug(slug, role) {
    if (typeof slug !== "string" || !slug.trim()) {
        throw new RetrievalError("A valid article slug is required.");
    }

    validateRole(role);

    const result = await pool.query(
        `SELECT
            id,
            title,
            slug,
            category,
            summary,
            content,
            version,
            published_at
         FROM support_articles
         WHERE slug = $1
           AND status = 'published'
           AND is_published = true
           AND (
                $2 = 'platform_admin'
                OR (
                    visibility = 'public'
                    AND $2 = ANY(audience_roles)
                )
           )
         LIMIT 1`,
        [slug.trim(), role]
    );

    if (!result.rows.length) {
        throw new RetrievalError("Article not found.", 404);
    }

    return result.rows[0];
}

module.exports = {
    RetrievalError,
    searchKnowledge,
    searchKnowledgeForAdmin,
    getArticleBySlug,
};
