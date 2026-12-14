
const express = require("express");
const router = express.Router();

const knowledgeController = require("./knowledge.controller");
const uploadSingleDocument = require("./upload.middleware");

const requireAuth = require("../middleware/requireAuth");
const requireRole = require("../middleware/requireRole");

// All Knowledge Management endpoints require authentication
// and platform administrator privileges.
router.use(requireAuth);
router.use(requireRole("platform_admin"));

// Article management
router.post("/articles", knowledgeController.createArticle);
router.get("/articles", knowledgeController.listArticles);
router.get("/articles/:id", knowledgeController.getArticle);
router.patch("/articles/:id", knowledgeController.updateArticle);

// Article workflow
router.post(
    "/articles/:id/submit-review",
    knowledgeController.submitForReview
);

router.post(
    "/articles/:id/publish",
    knowledgeController.publishArticle
);

router.post(
    "/articles/:id/archive",
    knowledgeController.archiveArticle
);

// Restore an archived article to draft
router.post(
    "/articles/:id/restore",
    knowledgeController.restoreArticle
);

// Article versions
router.get(
    "/articles/:id/versions",
    knowledgeController.getArticleVersions
);

// Knowledge audit logs
router.get("/audit-logs", knowledgeController.getKnowledgeAuditLogs);

// Knowledge search
router.get("/admin/search", knowledgeController.searchAllArticles);

// Markdown import
router.post("/admin/import", knowledgeController.importMarkdownFile);
router.post("/admin/import-all", knowledgeController.importAllMarkdownFiles);

// Document upload and text extraction
router.post(
    "/admin/upload",
    uploadSingleDocument,
    knowledgeController.uploadDocument
);

module.exports = router;
