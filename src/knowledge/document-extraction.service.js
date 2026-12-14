
const mammoth = require("mammoth");
const { PDFParse } = require("pdf-parse");

class DocumentExtractionError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = "DocumentExtractionError";
        this.statusCode = statusCode;
    }
}

function normalizeExtractedText(text) {
    return String(text || "")
        .replace(/\u0000/g, "")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function getFileExtension(filename) {
    const extension = filename
        .toLowerCase()
        .split(".")
        .pop();

    return extension;
}

function getTitleFromContent(content, filename) {
    const heading = content.match(/^#\s+(.+)$/m);

    if (heading) {
        return heading[1].trim();
    }

    return filename.replace(/\.[^.]+$/, "").trim();
}

function getSummaryFromContent(content) {
    const paragraphs = content
        .split(/\n\s*\n/)
        .map(paragraph => paragraph.trim())
        .filter(paragraph => paragraph && !paragraph.startsWith("#"));

    return paragraphs[0]
        ? paragraphs[0].slice(0, 500)
        : "";
}

async function extractPdfText(buffer) {
    let parser;

    try {
        parser = new PDFParse({ data: buffer });

        const result = await parser.getText();

        return result.text || "";
    } catch (error) {
        throw new DocumentExtractionError(
            "Could not extract text from this PDF. It may be damaged, password-protected, or image-only."
        );
    } finally {
        if (parser) {
            await parser.destroy().catch(() => {});
        }
    }
}

async function extractDocxText(buffer) {
    try {
        const result = await mammoth.extractRawText({ buffer });

        return result.value || "";
    } catch (error) {
        throw new DocumentExtractionError(
            "Could not extract text from this Word document. Please check that the DOCX file is valid."
        );
    }
}

async function extractMarkdownText(buffer) {
    return buffer.toString("utf8");
}

async function extractDocument({ buffer, originalName }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new DocumentExtractionError("No valid document was received.");
    }

    if (!originalName || typeof originalName !== "string") {
        throw new DocumentExtractionError("The uploaded document must have a filename.");
    }

    const extension = getFileExtension(originalName);

    let extractedText;

    switch (extension) {
        case "pdf":
            if (buffer.subarray(0, 5).toString() !== "%PDF-") {
                throw new DocumentExtractionError("The uploaded file is not a valid PDF.");
            }

            extractedText = await extractPdfText(buffer);
            break;

        case "docx":
            // DOCX files are ZIP containers.
            if (
                buffer.length < 4 ||
                buffer[0] !== 0x50 ||
                buffer[1] !== 0x4b
            ) {
                throw new DocumentExtractionError("The uploaded file is not a valid DOCX document.");
            }

            extractedText = await extractDocxText(buffer);
            break;

        case "md":
            extractedText = await extractMarkdownText(buffer);
            break;

        default:
            throw new DocumentExtractionError(
                "Unsupported document type. Upload a PDF, DOCX, or Markdown file."
            );
    }

    const content = normalizeExtractedText(extractedText);

    if (!content) {
        throw new DocumentExtractionError(
            "No readable text was found in this document. Scanned PDFs may require OCR."
        );
    }

    return {
        filename: originalName,
        fileType: extension,
        title: getTitleFromContent(content, originalName),
        summary: getSummaryFromContent(content),
        content
    };
}

module.exports = {
    DocumentExtractionError,
    extractDocument
};
