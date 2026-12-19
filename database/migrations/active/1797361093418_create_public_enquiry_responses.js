
exports.up = (pgm) => {
    pgm.createTable("public_enquiry_responses", {
        id: {
            type: "uuid",
            primaryKey: true,
            default: pgm.func("gen_random_uuid()"),
        },

        enquiry_id: {
            type: "uuid",
            notNull: true,
            references: "public_enquiries(id)",
            onDelete: "RESTRICT",
        },

        sent_by: {
            type: "uuid",
            notNull: true,
            references: "users(id)",
            onDelete: "RESTRICT",
        },

        recipient_email: {
            type: "varchar(254)",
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

        delivery_status: {
            type: "varchar(20)",
            notNull: true,
            default: "pending",
        },

        provider_message_id: {
            type: "varchar(255)",
        },

        error_message: {
            type: "text",
        },

        sent_at: {
            type: "timestamptz",
        },

        created_at: {
            type: "timestamptz",
            notNull: true,
            default: pgm.func("NOW()"),
        },
    });

    pgm.addConstraint(
        "public_enquiry_responses",
        "public_enquiry_responses_delivery_status_check",
        `CHECK (
            delivery_status IN (
                'pending',
                'sent',
                'failed'
            )
        )`
    );

    pgm.addConstraint(
        "public_enquiry_responses",
        "public_enquiry_responses_subject_not_empty_check",
        "CHECK (length(trim(subject)) > 0)"
    );

    pgm.addConstraint(
        "public_enquiry_responses",
        "public_enquiry_responses_message_not_empty_check",
        "CHECK (length(trim(message)) > 0)"
    );

    pgm.createIndex(
        "public_enquiry_responses",
        ["enquiry_id", "created_at"],
        {
            name: "public_enquiry_responses_enquiry_created_idx",
        }
    );

    pgm.createIndex(
        "public_enquiry_responses",
        ["sent_by", "created_at"],
        {
            name: "public_enquiry_responses_admin_created_idx",
        }
    );

    pgm.createIndex(
        "public_enquiry_responses",
        "delivery_status",
        {
            name: "public_enquiry_responses_delivery_status_idx",
        }
    );
};

exports.down = (pgm) => {
    pgm.dropTable("public_enquiry_responses");
};
