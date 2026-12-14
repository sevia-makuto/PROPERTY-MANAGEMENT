
exports.up = (pgm) => {
    // Extend existing support_articles into the Manageasy knowledge base.
    pgm.addColumns("support_articles", {
        slug: {
            type: "varchar(220)",
        },
        summary: {
            type: "varchar(500)",
        },
        status: {
            type: "varchar(20)",
            notNull: true,
            default: "draft",
        },
        visibility: {
            type: "varchar(20)",
            notNull: true,
            default: "public",
        },
        version: {
            type: "integer",
            notNull: true,
            default: 1,
        },
        audience_roles: {
            type: "text[]",
            notNull: true,
            default: pgm.func("ARRAY['landlord','property_manager','tenant','platform_admin']::text[]"),
        },
        reviewed_by: {
            type: "uuid",
            references: "users(id)",
            onDelete: "SET NULL",
        },
        reviewed_at: {
            type: "timestamptz",
        },
        published_by: {
            type: "uuid",
            references: "users(id)",
            onDelete: "SET NULL",
        },
        published_at: {
            type: "timestamptz",
        },
        archived_at: {
            type: "timestamptz",
        },
        search_vector: {
            type: "tsvector",
        },
    });

    pgm.addConstraint(
        "support_articles",
        "support_articles_status_check",
        "CHECK (status IN ('draft', 'review', 'published', 'archived'))"
    );

    pgm.addConstraint(
        "support_articles",
        "support_articles_visibility_check",
        "CHECK (visibility IN ('public', 'internal'))"
    );

    pgm.addConstraint(
        "support_articles",
        "support_articles_version_check",
        "CHECK (version > 0)"
    );

    pgm.addConstraint(
        "support_articles",
        "support_articles_published_consistency_check",
        `CHECK (
            (status = 'published' AND published_at IS NOT NULL)
            OR
            (status <> 'published' AND published_at IS NULL)
        )`
    );

    pgm.addConstraint(
        "support_articles",
        "support_articles_audience_roles_check",
        `CHECK (
            audience_roles <@ ARRAY[
                'landlord',
                'property_manager',
                'tenant',
                'platform_admin'
            ]::text[]
        )`
    );

    pgm.addConstraint(
        "support_articles",
        "support_articles_slug_not_empty_check",
        "CHECK (slug IS NULL OR length(trim(slug)) > 0)"
    );

    pgm.createIndex(
        "support_articles",
        "slug",
        {
            unique: true,
            where: "slug IS NOT NULL",
            name: "support_articles_slug_unique_idx",
        }
    );

    pgm.createIndex(
        "support_articles",
        "status",
        {
            name: "support_articles_status_idx",
        }
    );

    pgm.createIndex(
        "support_articles",
        "visibility",
        {
            name: "support_articles_visibility_idx",
        }
    );

    // Maintain searchable content using PostgreSQL full-text search.
    pgm.sql(`
        CREATE FUNCTION support_articles_update_search_vector()
        RETURNS trigger AS $$
        BEGIN
            NEW.search_vector :=
                setweight(to_tsvector('english', COALESCE(NEW.title, '')), 'A') ||
                setweight(to_tsvector('english', COALESCE(NEW.summary, '')), 'B') ||
                setweight(to_tsvector('english', COALESCE(NEW.category, '')), 'B') ||
                setweight(to_tsvector('english', COALESCE(NEW.content, '')), 'C');

            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
    `);

    pgm.sql(`
        CREATE TRIGGER support_articles_search_vector_trigger
        BEFORE INSERT OR UPDATE OF title, summary, category, content
        ON support_articles
        FOR EACH ROW
        EXECUTE FUNCTION support_articles_update_search_vector();
    `);

    pgm.sql(`
        UPDATE support_articles
        SET search_vector =
            setweight(to_tsvector('english', COALESCE(title, '')), 'A') ||
            setweight(to_tsvector('english', COALESCE(summary, '')), 'B') ||
            setweight(to_tsvector('english', COALESCE(category, '')), 'B') ||
            setweight(to_tsvector('english', COALESCE(content, '')), 'C');
    `);

    pgm.createIndex(
        "support_articles",
        "search_vector",
        {
            method: "GIN",
            name: "support_articles_search_vector_idx",
        }
    );

    // Preserve published article versions before an update.
    pgm.createTable("support_article_versions", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        article_id: {
            type: "uuid",
            notNull: true,
            references: "support_articles(id)",
            onDelete: "RESTRICT",
        },
        version: {
            type: "integer",
            notNull: true,
        },
        title: {
            type: "varchar(200)",
            notNull: true,
        },
        category: {
            type: "varchar(50)",
            notNull: true,
        },
        summary: {
            type: "varchar(500)",
        },
        content: {
            type: "text",
            notNull: true,
        },
        visibility: {
            type: "varchar(20)",
            notNull: true,
        },
        audience_roles: {
            type: "text[]",
            notNull: true,
        },
        status: {
            type: "varchar(20)",
            notNull: true,
        },
        changed_by: {
            type: "uuid",
            notNull: true,
            references: "users(id)",
            onDelete: "RESTRICT",
        },
        change_note: {
            type: "varchar(500)",
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("NOW()"),
        },
    });

    pgm.addConstraint(
        "support_article_versions",
        "support_article_versions_unique_version",
        "UNIQUE (article_id, version)"
    );

    pgm.addConstraint(
        "support_article_versions",
        "support_article_versions_status_check",
        "CHECK (status IN ('draft', 'review', 'published', 'archived'))"
    );

    pgm.createIndex(
        "support_article_versions",
        ["article_id", "created_at"],
        {
            name: "support_article_versions_history_idx",
        }
    );

    // Record administrative knowledge-base events.
    pgm.createTable("knowledge_audit_logs", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },
        article_id: {
            type: "uuid",
            references: "support_articles(id)",
            onDelete: "SET NULL",
        },
        actor_id: {
            type: "uuid",
            notNull: true,
            references: "users(id)",
            onDelete: "RESTRICT",
        },
        action: {
            type: "varchar(40)",
            notNull: true,
        },
        details: {
            type: "jsonb",
            notNull: true,
            default: pgm.func("'{}'::jsonb"),
        },
        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("NOW()"),
        },
    });

    pgm.createIndex(
        "knowledge_audit_logs",
        ["article_id", "created_at"],
        {
            name: "knowledge_audit_article_history_idx",
        }
    );
};

exports.down = (pgm) => {
    pgm.dropTable("knowledge_audit_logs");
    pgm.dropTable("support_article_versions");

    pgm.sql(`
        DROP TRIGGER IF EXISTS support_articles_search_vector_trigger
        ON support_articles;
    `);

    pgm.sql(`
        DROP FUNCTION IF EXISTS support_articles_update_search_vector();
    `);

    pgm.dropConstraint(
        "support_articles",
        "support_articles_slug_not_empty_check"
    );

    pgm.dropConstraint(
        "support_articles",
        "support_articles_audience_roles_check"
    );

    pgm.dropConstraint(
        "support_articles",
        "support_articles_published_consistency_check"
    );

    pgm.dropConstraint(
        "support_articles",
        "support_articles_version_check"
    );

    pgm.dropConstraint(
        "support_articles",
        "support_articles_visibility_check"
    );

    pgm.dropConstraint(
        "support_articles",
        "support_articles_status_check"
    );

    pgm.dropColumns("support_articles", [
        "slug",
        "summary",
        "status",
        "visibility",
        "version",
        "audience_roles",
        "reviewed_by",
        "reviewed_at",
        "published_by",
        "published_at",
        "archived_at",
        "search_vector",
    ]);
};
