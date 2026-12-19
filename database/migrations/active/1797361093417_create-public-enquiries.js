
exports.up = (pgm) => {
    pgm.createTable("public_enquiries", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },

        full_name: {
            type: "varchar(150)",
            notNull: true,
        },

        email: {
            type: "varchar(254)",
            notNull: true,
        },

        phone: {
            type: "varchar(30)",
        },

        category: {
            type: "varchar(50)",
            notNull: true,
        },

        subject: {
            type: "varchar(200)",
            notNull: true,
        },

        message: {
            type: "text",
            notNull: true,
        },

        status: {
            type: "varchar(20)",
            notNull: true,
            default: "new",
        },

        handled_by: {
            type: "uuid",
            references: "users(id)",
            onDelete: "SET NULL",
        },

        handled_at: {
            type: "timestamptz",
        },

        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("NOW()"),
        },

        updated_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("NOW()"),
        },
    });

    pgm.addConstraint(
        "public_enquiries",
        "public_enquiries_category_check",
        `CHECK (
            category IN (
                'general_enquiry',
                'product_information',
                'pricing',
                'business_partnership',
                'technical_support',
                'other'
            )
        )`
    );

    pgm.addConstraint(
        "public_enquiries",
        "public_enquiries_status_check",
        `CHECK (
            status IN (
                'new',
                'in_progress',
                'responded',
                'closed'
            )
        )`
    );

    pgm.addConstraint(
        "public_enquiries",
        "public_enquiries_name_not_empty_check",
        "CHECK (length(trim(full_name)) > 0)"
    );

    pgm.addConstraint(
        "public_enquiries",
        "public_enquiries_subject_not_empty_check",
        "CHECK (length(trim(subject)) > 0)"
    );

    pgm.addConstraint(
        "public_enquiries",
        "public_enquiries_message_not_empty_check",
        "CHECK (length(trim(message)) > 0)"
    );

    pgm.createIndex(
        "public_enquiries",
        ["status", "created_at"],
        {
            name: "public_enquiries_status_created_idx",
        }
    );

    pgm.createIndex(
        "public_enquiries",
        "email",
        {
            name: "public_enquiries_email_idx",
        }
    );
};

exports.down = (pgm) => {
    pgm.dropTable("public_enquiries");
};
