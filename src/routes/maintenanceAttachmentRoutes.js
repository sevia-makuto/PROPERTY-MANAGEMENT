
const express = require("express");
const { z } = require("zod");
const fs = require("fs");
const multer = require("multer");

const pool = require("../config/db");
const requireAuth = require("../middleware/requireAuth");

const {
    upload,
    savePrivateUpload,
} = require("../middleware/maintenanceUpload");

const router = express.Router();

// ==========================================
// TENANT AUTHORIZATION
// ==========================================

function requireTenant(req, res, next) {
    if (req.session?.role !== "tenant") {
        return res.status(403).json({
            message: "Only tenants can upload maintenance request attachments",
        });
    }

    next();
}

// ==========================================
// MULTER ERROR HANDLING
// ==========================================

function uploadMaintenanceFile(req, res, next) {
    upload.single("file")(req, res, (error) => {
        if (!error) {
            return next();
        }

        if (error instanceof multer.MulterError) {
            if (error.code === "LIMIT_FILE_SIZE") {
                return res.status(413).json({
                    message: "The file is too large. Maximum allowed size is 5 MB.",
                });
            }

            if (error.code === "LIMIT_FILE_COUNT") {
                return res.status(400).json({
                    message: "Only one file can be uploaded at a time.",
                });
            }

            return res.status(400).json({
                message: "File upload failed",
                error: error.message,
            });
        }

        return res.status(400).json({
            message: error.message || "The uploaded file is not allowed",
        });
    });
}

// ==========================================
// TENANT: UPLOAD MAINTENANCE REQUEST ATTACHMENT
// ==========================================

router.post(
    "/requests/:id/attachments",
    requireAuth,
    requireTenant,
    uploadMaintenanceFile,
    async (req, res) => {
        const idValidation = z.string().uuid().safeParse(req.params.id);

        if (!idValidation.success) {
            return res.status(400).json({
                message: "Invalid maintenance request ID",
            });
        }

        if (!req.file) {
            return res.status(400).json({
                message: "Please select a file to upload",
            });
        }

        let client;
        let savedFile;
        let transactionStarted = false;
        let transactionCommitted = false;

        try {
            client = await pool.connect();

            await client.query("BEGIN");
            transactionStarted = true;

            // Lock the request and verify that this tenant submitted it.
            const requestResult = await client.query(
                `SELECT
                    id,
                    status,
                    submitted_by
                 FROM maintenance_requests
                 WHERE id = $1
                    AND submitted_by = $2
                 FOR UPDATE`,
                [
                    idValidation.data,
                    req.session.userId,
                ]
            );

            if (requestResult.rows.length === 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(404).json({
                    message: "Maintenance request not found or you do not have permission to access it",
                });
            }

            const maintenanceRequest = requestResult.rows[0];

            // Attachments are allowed while the request is still active.
            const allowedStatuses = [
                "open",
                "assigned",
                "in_progress",
                "resolved",
            ];

            if (!allowedStatuses.includes(maintenanceRequest.status)) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return res.status(409).json({
                    message: "Attachments cannot be added to a closed or rejected maintenance request",
                });
            }

            // Verify file signature and save it outside the public web directory.
            savedFile = await savePrivateUpload(req.file);

            const attachmentResult = await client.query(
                `INSERT INTO maintenance_attachments (
                    maintenance_request_id,
                    uploaded_by,
                    file_name,
                    file_key,
                    mime_type,
                    file_size_bytes
                )
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING
                    id,
                    maintenance_request_id,
                    uploaded_by,
                    file_name,
                    mime_type,
                    file_size_bytes,
                    created_at`,
                [
                    maintenanceRequest.id,
                    req.session.userId,
                    savedFile.file_name,
                    savedFile.file_key,
                    savedFile.mime_type,
                    savedFile.file_size_bytes,
                ]
            );

            await client.query("COMMIT");
            transactionStarted = false;
            transactionCommitted = true;

            return res.status(201).json({
                message: "Maintenance attachment uploaded successfully",
                attachment: attachmentResult.rows[0],
            });

        } catch (error) {
            if (transactionStarted && client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Attachment transaction rollback error:",
                        rollbackError.message
                    );
                }
            }

            // Remove the private file if its database record was not committed.
            if (savedFile && !transactionCommitted) {
                try {
                    await fs.promises.unlink(savedFile.file_path);
                } catch (cleanupError) {
                    if (cleanupError.code !== "ENOENT") {
                        console.error(
                            "Attachment file cleanup error:",
                            cleanupError.message
                        );
                    }
                }
            }

            console.error(
                "Upload maintenance attachment error:",
                error.message
            );

            return res.status(500).json({
                message: "Failed to upload maintenance attachment",
            });

        } finally {
            if (client) {
                client.release();
            }
        }
    }
);

module.exports = router;
