
const knowledgeService = require("./knowledge.service");
const retrievalService = require("./retrieval.service");
const ingestionService = require("./ingestion.service");
const documentExtractionService = require("./document-extraction.service");

function handleError(res, error) {
    console.error("Knowledge management error:", error);

    const statusCode = error.statusCode || 500;

    return res.status(statusCode).json({
        success: false,
        message:
            statusCode === 500
                ? "An unexpected error occurred while processing the knowledge article."
                : error.message,
    });
}

function getActorId(req) {
    return req.session.userId;
}

async function createArticle(req, res) {
    try {
        const article = await knowledgeService.createArticle(
            req.body,
            getActorId(req)
        );

        return res.status(201).json({
            success: true,
            message: "Knowledge article created successfully.",
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function listArticles(req, res) {
    try {
        const result = await knowledgeService.listArticles({
            status: req.query.status,
            category: req.query.category,
            search: req.query.search,
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({
            success: true,
            data: result.articles,
            pagination: result.pagination,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function getArticle(req, res) {
    try {
        const article = await knowledgeService.getArticle(req.params.id);

        return res.status(200).json({
            success: true,
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function updateArticle(req, res) {
    try {
        const { change_note, ...articleData } = req.body;

        const article = await knowledgeService.updateArticle(
            req.params.id,
            articleData,
            getActorId(req),
            change_note
        );

        return res.status(200).json({
            success: true,
            message: "Knowledge article updated successfully.",
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function submitForReview(req, res) {
    try {
        const article = await knowledgeService.submitForReview(
            req.params.id,
            getActorId(req)
        );

        return res.status(200).json({
            success: true,
            message: "Article submitted for review.",
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function publishArticle(req, res) {
    try {
        const article = await knowledgeService.publishArticle(
            req.params.id,
            getActorId(req)
        );

        return res.status(200).json({
            success: true,
            message: "Knowledge article published successfully.",
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function archiveArticle(req, res) {
    try {
        const article = await knowledgeService.archiveArticle(
            req.params.id,
            getActorId(req)
        );

        return res.status(200).json({
            success: true,
            message: "Knowledge article archived successfully.",
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

/**
 * Restore an archived article to draft status.
 */
async function restoreArticle(req, res) {
    try {
        const article = await knowledgeService.restoreArticle(
            req.params.id,
            getActorId(req)
        );

        return res.status(200).json({
            success: true,
            message: "Knowledge article restored successfully as a draft.",
            data: article,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function getArticleVersions(req, res) {
    try {
        const versions = await knowledgeService.getArticleVersions(
            req.params.id
        );

        return res.status(200).json({
            success: true,
            data: versions,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function getKnowledgeAuditLogs(req, res) {
    try {
        const result = await knowledgeService.getKnowledgeAuditLogs({
            articleId: req.query.article_id,
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({
            success: true,
            data: result.logs,
            pagination: result.pagination,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function searchAllArticles(req, res) {
    try {
        const {
            query = "",
            status,
            visibility,
            category,
            limit = 20,
            offset = 0,
        } = req.query;

        const result = await retrievalService.searchKnowledgeForAdmin({
            query,
            status,
            visibility,
            category,
            limit,
            offset,
        });

        return res.status(200).json({
            success: true,
            message: "Knowledge articles retrieved successfully.",
            data: result,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function importMarkdownFile(req, res) {
    try {
        const { filename } = req.body;

        if (typeof filename !== "string" || !filename.trim()) {
            return res.status(400).json({
                success: false,
                message: "A Markdown filename is required.",
            });
        }

        const path = require("path");

        const knowledgeBaseDirectory = path.resolve(
            __dirname,
            "../../knowledge-base"
        );

        const filePath = path.resolve(
            knowledgeBaseDirectory,
            filename
        );

        const result = await ingestionService.ingestMarkdownFile(
            filePath,
            req.session.userId
        );

        return res.status(result.imported ? 201 : 200).json({
            success: true,
            message: result.message || "Import processed.",
            data: result,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function importAllMarkdownFiles(req, res) {
    try {
        const result = await ingestionService.ingestKnowledgeBase(
            req.session.userId
        );

        return res.status(200).json({
            success: true,
            message: "Knowledge base import completed.",
            data: result,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

async function uploadDocument(req, res) {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please select a document to upload.",
            });
        }

        const extractedDocument =
            await documentExtractionService.extractDocument({
                buffer: req.file.buffer,
                originalName: req.file.originalname,
            });

        return res.status(200).json({
            success: true,
            message: "Document text extracted successfully. Review it before saving.",
            data: extractedDocument,
        });
    } catch (error) {
        return handleError(res, error);
    }
}

module.exports = {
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
    searchAllArticles,
    importMarkdownFile,
    importAllMarkdownFiles,
    uploadDocument,
};
