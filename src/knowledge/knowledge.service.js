
const pool = require("../config/db");

const ALLOWED_ROLES = [
    "landlord",
    "property_manager",
    "tenant",
    "platform_admin",
];

const ALLOWED_VISIBILITIES = ["public", "internal"];

const ALLOWED_STATUSES = [
    "draft",
    "review",
    "published",
    "archived",
];

const ARTICLE_FIELDS = [
    "title",
    "slug",
    "category",
    "summary",
    "content",
    "visibility",
    "audience_roles",
];

class KnowledgeError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = "KnowledgeError";
        this.statusCode = statusCode;
    }
}

async function withTransaction(callback) {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const result = await callback(client);

        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

function createSlug(value) {
    return value
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function validateActor(actorId) {
    if (!actorId) {
        throw new KnowledgeError(
            "An authenticated administrator is required.",
            401
        );
    }
}

function validateArticleData(data, partial = false) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new KnowledgeError("Invalid article data.");
    }

    const allowedFields = new Set(ARTICLE_FIELDS);

    for (const key of Object.keys(data)) {
        if (!allowedFields.has(key)) {
            throw new KnowledgeError(
                `Field '${key}' cannot be changed.`
            );
        }
    }

    if (!partial || data.title !== undefined) {
        if (
            typeof data.title !== "string" ||
            !data.title.trim() ||
            data.title.trim().length > 200
        ) {
            throw new KnowledgeError(
                "Title is required and must not exceed 200 characters."
            );
        }
    }

    if (!partial || data.category !== undefined) {
        if (
            typeof data.category !== "string" ||
            !data.category.trim() ||
            data.category.trim().length > 50
        ) {
            throw new KnowledgeError(
                "Category is required and must not exceed 50 characters."
            );
        }
    }

    if (!partial || data.content !== undefined) {
        if (
            typeof data.content !== "string" ||
            !data.content.trim()
        ) {
            throw new KnowledgeError("Article content is required.");
        }
    }

    if (data.slug !== undefined && data.slug !== null) {
        if (
            typeof data.slug !== "string" ||
            !data.slug.trim() ||
            data.slug.trim().length > 220
        ) {
            throw new KnowledgeError("Invalid article slug.");
        }

        if (!createSlug(data.slug)) {
            throw new KnowledgeError("Invalid article slug.");
        }
    }

    if (data.summary !== undefined && data.summary !== null) {
        if (
            typeof data.summary !== "string" ||
            data.summary.length > 500
        ) {
            throw new KnowledgeError(
                "Summary must not exceed 500 characters."
            );
        }
    }

    if (
        data.visibility !== undefined &&
        !ALLOWED_VISIBILITIES.includes(data.visibility)
    ) {
        throw new KnowledgeError("Invalid article visibility.");
    }

    if (data.audience_roles !== undefined) {
        if (
            !Array.isArray(data.audience_roles) ||
            data.audience_roles.length === 0 ||
            data.audience_roles.some(
                role => !ALLOWED_ROLES.includes(role)
            ) ||
            new Set(data.audience_roles).size !==
                data.audience_roles.length
        ) {
            throw new KnowledgeError("Invalid audience roles.");
        }
    }
}

async function writeAuditLog(
    client,
    articleId,
    actorId,
    action,
    details = {}
) {
    await client.query(
        `INSERT INTO knowledge_audit_logs
            (article_id, actor_id, action, details)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [
            articleId,
            actorId,
            action,
            JSON.stringify(details),
        ]
    );
}

async function getArticleForUpdate(client, articleId) {
    const result = await client.query(
        `SELECT *
         FROM support_articles
         WHERE id = $1
         FOR UPDATE`,
        [articleId]
    );

    if (result.rows.length === 0) {
        throw new KnowledgeError("Article not found.", 404);
    }

    return result.rows[0];
}

async function saveVersionSnapshot(
    client,
    article,
    version,
    actorId,
    changeNote
) {
    await client.query(
        `INSERT INTO support_article_versions (
            article_id,
            version,
            title,
            category,
            summary,
            content,
            visibility,
            audience_roles,
            status,
            changed_by,
            change_note
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'published', $9, $10)
        ON CONFLICT (article_id, version) DO NOTHING`,
        [
            article.id,
            version,
            article.title,
            article.category,
            article.summary,
            article.content,
            article.visibility,
            article.audience_roles,
            actorId,
            changeNote || "Published article version",
        ]
    );
}

async function createArticle(data, actorId) {
    validateActor(actorId);
    validateArticleData(data);

    const slug = createSlug(data.slug || data.title);

    if (!slug) {
        throw new KnowledgeError(
            "A valid article slug could not be generated."
        );
    }

    try {
        return await withTransaction(async client => {
            const result = await client.query(
                `INSERT INTO support_articles (
                    title,
                    slug,
                    category,
                    summary,
                    content,
                    visibility,
                    audience_roles,
                    status,
                    version,
                    is_published,
                    created_by,
                    updated_at
                )
                VALUES (
                    $1, $2, $3, $4, $5, $6, $7,
                    'draft', 1, false, $8, NOW()
                )
                RETURNING *`,
                [
                    data.title.trim(),
                    slug,
                    data.category.trim(),
                    data.summary?.trim() || null,
                    data.content.trim(),
                    data.visibility || "public",
                    data.audience_roles || ALLOWED_ROLES,
                    actorId,
                ]
            );

            const article = result.rows[0];

            await writeAuditLog(
                client,
                article.id,
                actorId,
                "article_created",
                {
                    title: article.title,
                    slug: article.slug,
                }
            );

            return article;
        });
    } catch (error) {
        if (error.code === "23505") {
            throw new KnowledgeError(
                "An article with this slug already exists.",
                409
            );
        }

        throw error;
    }
}

async function listArticles({
    status,
    category,
    search,
    page = 1,
    limit = 20,
} = {}) {
    if (status && !ALLOWED_STATUSES.includes(status)) {
        throw new KnowledgeError("Invalid article status.");
    }

    const safePage = Math.max(
        1,
        Number.parseInt(page, 10) || 1
    );

    const safeLimit = Math.min(
        100,
        Math.max(1, Number.parseInt(limit, 10) || 20)
    );

    const offset = (safePage - 1) * safeLimit;

    const conditions = [];
    const values = [];

    if (status) {
        values.push(status);
        conditions.push(`status = $${values.length}`);
    }

    if (category) {
        values.push(category);
        conditions.push(`category = $${values.length}`);
    }

    if (search) {
        values.push(`%${search}%`);

        conditions.push(
            `(title ILIKE $${values.length}
              OR summary ILIKE $${values.length}
              OR content ILIKE $${values.length})`
        );
    }

    const whereClause = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

    const countResult = await pool.query(
        `SELECT COUNT(*)::integer AS total
         FROM support_articles
         ${whereClause}`,
        values
    );

    const result = await pool.query(
        `SELECT
            id,
            title,
            slug,
            category,
            summary,
            status,
            visibility,
            audience_roles,
            version,
            is_published,
            created_by,
            reviewed_by,
            reviewed_at,
            published_by,
            published_at,
            archived_at,
            created_at,
            updated_at
         FROM support_articles
         ${whereClause}
         ORDER BY updated_at DESC
         LIMIT $${values.length + 1}
         OFFSET $${values.length + 2}`,
        [...values, safeLimit, offset]
    );

    const total = countResult.rows[0].total;

    return {
        articles: result.rows,
        pagination: {
            page: safePage,
            limit: safeLimit,
            total,
            totalPages: Math.ceil(total / safeLimit),
        },
    };
}

async function getArticle(articleId) {
    const result = await pool.query(
        `SELECT *
         FROM support_articles
         WHERE id = $1`,
        [articleId]
    );

    if (result.rows.length === 0) {
        throw new KnowledgeError("Article not found.", 404);
    }

    return result.rows[0];
}

async function updateArticle(
    articleId,
    data,
    actorId,
    changeNote
) {
    validateActor(actorId);
    validateArticleData(data, true);

    const suppliedFields = Object.keys(data);

    if (suppliedFields.length === 0) {
        throw new KnowledgeError(
            "No article changes were provided."
        );
    }

    try {
        return await withTransaction(async client => {
            const article = await getArticleForUpdate(
                client,
                articleId
            );

            if (article.status === "archived") {
                throw new KnowledgeError(
                    "Archived articles cannot be edited."
                );
            }

            if (article.status === "published") {
                await saveVersionSnapshot(
                    client,
                    article,
                    article.version,
                    actorId,
                    changeNote || "Previous published version"
                );
            }

            const updateValues = [];
            const assignments = [];

            for (const field of suppliedFields) {
                let value = data[field];

                if (field === "slug") {
                    value = createSlug(value);
                } else if (typeof value === "string") {
                    value = value.trim();
                }

                updateValues.push(value);

                assignments.push(
                    `${field} = $${updateValues.length}`
                );
            }

            updateValues.push(articleId);
            const idParameter = updateValues.length;

            const result = await client.query(
                `UPDATE support_articles
                 SET ${assignments.join(", ")},
                     status = 'draft',
                     is_published = false,
                     published_at = NULL,
                     published_by = NULL,
                     reviewed_at = NULL,
                     reviewed_by = NULL,
                     archived_at = NULL,
                     updated_at = NOW()
                 WHERE id = $${idParameter}
                 RETURNING *`,
                updateValues
            );

            const updatedArticle = result.rows[0];

            await writeAuditLog(
                client,
                articleId,
                actorId,
                "article_updated",
                {
                    changed_fields: suppliedFields,
                    previous_status: article.status,
                    new_status: "draft",
                    change_note: changeNote || null,
                }
            );

            return updatedArticle;
        });
    } catch (error) {
        if (error.code === "23505") {
            throw new KnowledgeError(
                "An article with this slug already exists.",
                409
            );
        }

        throw error;
    }
}

async function submitForReview(articleId, actorId) {
    validateActor(actorId);

    return withTransaction(async client => {
        const article = await getArticleForUpdate(
            client,
            articleId
        );

        if (article.status !== "draft") {
            throw new KnowledgeError(
                "Only draft articles can be submitted for review."
            );
        }

        const result = await client.query(
            `UPDATE support_articles
             SET status = 'review',
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [articleId]
        );

        await writeAuditLog(
            client,
            articleId,
            actorId,
            "article_submitted_for_review"
        );

        return result.rows[0];
    });
}

async function publishArticle(articleId, actorId) {
    validateActor(actorId);

    return withTransaction(async client => {
        const article = await getArticleForUpdate(
            client,
            articleId
        );

        if (article.status !== "review") {
            throw new KnowledgeError(
                "Only articles under review can be published."
            );
        }

        const previousVersion = await client.query(
            `SELECT EXISTS (
                SELECT 1
                FROM support_article_versions
                WHERE article_id = $1
                  AND version = $2
            ) AS has_previous_version`,
            [articleId, article.version]
        );

        const hasPreviousVersion =
            previousVersion.rows[0].has_previous_version;

        const nextVersion = hasPreviousVersion
            ? article.version + 1
            : article.version;

        await saveVersionSnapshot(
            client,
            article,
            nextVersion,
            actorId,
            nextVersion === 1
                ? "Initial publication"
                : "Newly published version"
        );

        const result = await client.query(
            `UPDATE support_articles
             SET status = 'published',
                 is_published = true,
                 version = $2,
                 published_by = $3,
                 published_at = NOW(),
                 reviewed_by = $3,
                 reviewed_at = NOW(),
                 archived_at = NULL,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [articleId, nextVersion, actorId]
        );

        await writeAuditLog(
            client,
            articleId,
            actorId,
            "article_published",
            {
                version: nextVersion,
            }
        );

        return result.rows[0];
    });
}

async function archiveArticle(articleId, actorId) {
    validateActor(actorId);

    return withTransaction(async client => {
        const article = await getArticleForUpdate(
            client,
            articleId
        );

        if (article.status === "archived") {
            throw new KnowledgeError(
                "Article is already archived."
            );
        }

        if (article.status === "published") {
            await saveVersionSnapshot(
                client,
                article,
                article.version,
                actorId,
                "Article archived"
            );
        }

        const result = await client.query(
            `UPDATE support_articles
             SET status = 'archived',
                 is_published = false,
                 published_at = NULL,
                 published_by = NULL,
                 archived_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [articleId]
        );

        await writeAuditLog(
            client,
            articleId,
            actorId,
            "article_archived",
            {
                previous_status: article.status,
            }
        );

        return result.rows[0];
    });
}

/**
 * Restore an archived article.
 *
 * Restored articles always return to draft.
 * They must pass through review and publication again.
 */
async function restoreArticle(articleId, actorId) {
    validateActor(actorId);

    return withTransaction(async client => {
        const article = await getArticleForUpdate(
            client,
            articleId
        );

        if (article.status !== "archived") {
            throw new KnowledgeError(
                "Only archived articles can be restored."
            );
        }

        const result = await client.query(
            `UPDATE support_articles
             SET status = 'draft',
                 is_published = false,
                 published_at = NULL,
                 published_by = NULL,
                 reviewed_at = NULL,
                 reviewed_by = NULL,
                 archived_at = NULL,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [articleId]
        );

        await writeAuditLog(
            client,
            articleId,
            actorId,
            "article_restored",
            {
                previous_status: "archived",
                new_status: "draft",
                previous_version: article.version,
            }
        );

        return result.rows[0];
    });
}

async function getArticleVersions(articleId) {
    const article = await pool.query(
        `SELECT id
         FROM support_articles
         WHERE id = $1`,
        [articleId]
    );

    if (article.rows.length === 0) {
        throw new KnowledgeError("Article not found.", 404);
    }

    const result = await pool.query(
        `SELECT
            id,
            article_id,
            version,
            title,
            category,
            summary,
            content,
            visibility,
            audience_roles,
            status,
            changed_by,
            change_note,
            created_at
         FROM support_article_versions
         WHERE article_id = $1
         ORDER BY version DESC`,
        [articleId]
    );

    return result.rows;
}

async function getKnowledgeAuditLogs({
    articleId,
    page = 1,
    limit = 50,
} = {}) {
    const safePage = Math.max(
        1,
        Number.parseInt(page, 10) || 1
    );

    const safeLimit = Math.min(
        100,
        Math.max(1, Number.parseInt(limit, 10) || 50)
    );

    const offset = (safePage - 1) * safeLimit;

    const values = [];
    let whereClause = "";

    if (articleId) {
        values.push(articleId);
        whereClause = "WHERE kal.article_id = $1";
    }

    const countResult = await pool.query(
        `SELECT COUNT(*)::integer AS total
         FROM knowledge_audit_logs kal
         ${whereClause}`,
        values
    );

    const result = await pool.query(
        `SELECT
            kal.id,
            kal.article_id,
            sa.title AS article_title,
            kal.actor_id,
            u.full_name AS actor_name,
            kal.action,
            kal.details,
            kal.created_at
         FROM knowledge_audit_logs kal
         LEFT JOIN support_articles sa
            ON sa.id = kal.article_id
         LEFT JOIN users u
            ON u.id = kal.actor_id
         ${whereClause}
         ORDER BY kal.created_at DESC
         LIMIT $${values.length + 1}
         OFFSET $${values.length + 2}`,
        [...values, safeLimit, offset]
    );

    const total = countResult.rows[0].total;

    return {
        logs: result.rows,
        pagination: {
            page: safePage,
            limit: safeLimit,
            total,
            totalPages: Math.ceil(total / safeLimit),
        },
    };
}


module.exports = {
    KnowledgeError,
    createArticle,
    listArticles,
    getArticle,
    updateArticle,
    submitForReview,
    publishArticle,
    archiveArticle,
    restoreArticle,
    getArticleVersions,
    getKnowledgeAuditLogs,
};
