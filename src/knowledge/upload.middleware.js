
const multer = require("multer");
const path = require("path");

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

const ALLOWED_EXTENSIONS = [".pdf", ".docx", ".md"];

const ALLOWED_MIME_TYPES = [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "text/markdown",
    "text/plain",
    "application/octet-stream"
];

const storage = multer.memoryStorage();

function fileFilter(req, file, callback) {
    const extension = path.extname(file.originalname).toLowerCase();

    if (!ALLOWED_EXTENSIONS.includes(extension)) {
        return callback(
            new Error("Only PDF, DOCX, and Markdown files are allowed.")
        );
    }

    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
        return callback(
            new Error("Unsupported file type.")
        );
    }

    callback(null, true);
}

const upload = multer({
    storage,
    fileFilter,
    limits: {
        fileSize: MAX_FILE_SIZE,
        files: 1
    }
});

function uploadSingleDocument(req, res, next) {
    upload.single("document")(req, res, error => {
        if (error) {
            if (error instanceof multer.MulterError) {
                if (error.code === "LIMIT_FILE_SIZE") {
                    return res.status(413).json({
                        success: false,
                        message: "Document is too large. Maximum size is 10 MB."
                    });
                }

                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }

            return res.status(400).json({
                success: false,
                message: error.message || "Document upload failed."
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please select a document to upload."
            });
        }

        next();
    });
}

module.exports = uploadSingleDocument;
