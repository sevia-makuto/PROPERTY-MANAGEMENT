
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const UPLOAD_DIRECTORY = path.resolve(
    __dirname,
    "../../private_uploads"
);

fs.mkdirSync(UPLOAD_DIRECTORY, {
    recursive: true,
});

const MAX_FILE_SIZE = 5 * 1024 * 1024;

const FILE_TYPES = {
    "application/pdf": {
        extension: ".pdf",
        validate: buffer =>
            buffer.subarray(0, 5).toString() === "%PDF-",
    },

    "image/jpeg": {
        extension: ".jpg",
        validate: buffer =>
            buffer.length >= 3 &&
            buffer[0] === 0xff &&
            buffer[1] === 0xd8 &&
            buffer[2] === 0xff,
    },

    "image/png": {
        extension: ".png",
        validate: buffer =>
            buffer.length >= 8 &&
            buffer.subarray(0, 8).equals(
                Buffer.from([
                    0x89, 0x50, 0x4e, 0x47,
                    0x0d, 0x0a, 0x1a, 0x0a,
                ])
            ),
    },

    "image/webp": {
        extension: ".webp",
        validate: buffer =>
            buffer.length >= 12 &&
            buffer.subarray(0, 4).toString() === "RIFF" &&
            buffer.subarray(8, 12).toString() === "WEBP",
    },
};

const storage = multer.memoryStorage();

const upload = multer({
    storage,

    limits: {
        fileSize: MAX_FILE_SIZE,
        files: 1,
    },

    fileFilter: (req, file, callback) => {
        if (!FILE_TYPES[file.mimetype]) {
            return callback(
                new Error(
                    "Only PDF, JPEG, PNG and WebP files are allowed"
                )
            );
        }

        callback(null, true);
    },
});

async function savePrivateUpload(file) {
    if (!file || !file.buffer) {
        throw new Error("No uploaded file was provided");
    }

    const fileType = FILE_TYPES[file.mimetype];

    if (!fileType || !fileType.validate(file.buffer)) {
        throw new Error(
            "The uploaded file content does not match an accepted file type"
        );
    }

    // Remove any directory information from the original filename.
    const originalName = String(file.originalname || "upload")
        .replace(/\\/g, "/")
        .split("/")
        .pop()
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 255) || "upload";

    const fileKey = `${crypto.randomUUID()}${fileType.extension}`;

    const filePath = path.join(
        UPLOAD_DIRECTORY,
        fileKey
    );

    await fs.promises.writeFile(
        filePath,
        file.buffer,
        {
            flag: "wx",
            mode: 0o600,
        }
    );

    return {
        file_key: fileKey,
        file_name: originalName,
        mime_type: file.mimetype,
        file_size_bytes: file.size,
        file_path: filePath,
    };
}

function getPrivateUploadPath(fileKey) {
    if (
        typeof fileKey !== "string" ||
        !/^[a-f0-9-]{36}\.(pdf|jpg|png|webp)$/i.test(fileKey)
    ) {
        throw new Error("Invalid stored file key");
    }

    const filePath = path.resolve(
        UPLOAD_DIRECTORY,
        fileKey
    );

    if (path.dirname(filePath) !== UPLOAD_DIRECTORY) {
        throw new Error("Invalid file path");
    }

    return filePath;
}

module.exports = {
    upload,
    savePrivateUpload,
    getPrivateUploadPath,
};
