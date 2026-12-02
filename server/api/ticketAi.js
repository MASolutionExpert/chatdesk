/**
 * Ticket AI routes — admin configuration/knowledge management + the customer
 * escalation endpoint.
 *
 * Two surfaces, one module (the AI layer is its own domain, per the project's
 * two-logic separation law):
 *
 *   1. /api/admin/ticket-ai*      — owner-only. The /api/admin prefix is
 *      gated upstream by the admin-panel middlewares (kill-switch + owner
 *      session) registered by registerAdminPanelRoutes, which runs BEFORE
 *      this module in registerApiRoutes.
 *   2. /api/support/tickets/:chatId/escalate — any ticket member (typically
 *      the customer) ends the AI session and hands the ticket to its
 *      ASSIGNED operator (fair routing assigned them at creation; this
 *      endpoint just flips tickets.ai_active and notifies them exactly
 *      like any other new message).
 */

import multer from "multer";
import { validateUuidParams } from "../lib/uuidMiddleware.js";

// Knowledge files are small text documents — memory storage, 2 MB cap,
// extension allow-list enforced below AND by multer's fileFilter.
const KNOWLEDGE_UPLOAD_MAX_BYTES = 2 * 1024 * 1024;
const KNOWLEDGE_ACCEPTED_EXTENSIONS = ["txt", "md", "csv", "json"];

const knowledgeUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: KNOWLEDGE_UPLOAD_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = (file.originalname.split(".").pop() || "").toLowerCase();
    if (!KNOWLEDGE_ACCEPTED_EXTENSIONS.includes(ext)) {
      const e = new Error(
        `Unsupported knowledge file type (.${ext || "?"}). Accepted: .txt, .md, .csv, .json`,
      );
      e.status = 400;
      e.code = "unsupported_knowledge_type";
      return cb(e);
    }
    cb(null, true);
  },
});

function registerTicketAiRoutes(app, deps) {
  const {
    requireSession,
    requireSessionUsernameMatch,
    ticketAiService,
    findUserByUsername,
    findChatById,
    getChatMemberRole,
  } = deps;

  if (!ticketAiService) return;

  const awaitMaybe = async (v) => await v;

  function respondError(res, e, fallbackStatus = 500) {
    const status = Number(e?.status) || fallbackStatus;
    return res.status(status).json({ error: e?.message || "Request failed.", code: e?.code });
  }

  // ── Admin: configuration ──────────────────────────────────────────────────

  app.get("/api/admin/ticket-ai", async (req, res) => {
    try {
      const config = await ticketAiService.loadConfig();
      const stats = await ticketAiService.knowledgeStats();
      return res.json({ config: ticketAiService.maskConfig(config), stats });
    } catch (e) {
      return respondError(res, e);
    }
  });

  app.put("/api/admin/ticket-ai", async (req, res) => {
    try {
      const body = req.body || {};
      const patch = {};
      for (const key of [
        "enabled",
        "welcomeMessage",
        "maxAiMessages",
        "dailyAiLimit",
        "dailyLimitTimezone",
        "apiBaseUrl",
        "chatModel",
        "similarityThreshold",
        "contextRows",
        "semanticRetrievalEnabled",
        "relevanceFloor",
        // Review N15: the owner can turn the CRAG corrective loop off —
        // sanitizeConfig supported it, the PUT allow-list silently dropped
        // it.
        "cragEnabled",
        "systemPrompt",
        "smallTalkEnabled",
        "kbMissMessage",
      ]) {
        if (key in body) patch[key] = body[key];
      }
      // The API key is only touched when the field is explicitly present:
      // absent = keep the stored key (the panel sends it only when edited);
      // empty string = clear it.
      if ("apiKey" in body) patch.apiKey = String(body.apiKey ?? "");
      const config = await ticketAiService.saveConfig(patch);
      const stats = await ticketAiService.knowledgeStats();
      return res.json({ config: ticketAiService.maskConfig(config), stats });
    } catch (e) {
      return respondError(res, e);
    }
  });

  // Recent assistant-activity records (in-memory ring): the FINAL reason of
  // every customer turn, session start and staff takeover — the panel
  // renders these so a silent deployment ("panel test answers, real tickets
  // never do") can be diagnosed without reading the server logs.
  app.get("/api/admin/ticket-ai/turns", async (req, res) => {
    try {
      const limit = Number(req.query.limit || 60);
      const turns = await ticketAiService.recentAiTurns(limit);
      return res.json({ turns });
    } catch (e) {
      return respondError(res, e);
    }
  });

  // ── Admin: knowledge base ────────────────────────────────────────────────

  app.get("/api/admin/ticket-ai/knowledge", async (req, res) => {
    try {
      const limit = Number(req.query.limit || 500);
      const items = await ticketAiService.listKnowledge(limit);
      const stats = await ticketAiService.knowledgeStats();
      return res.json({ items, stats });
    } catch (e) {
      return respondError(res, e);
    }
  });

  app.post("/api/admin/ticket-ai/knowledge/qa", async (req, res) => {
    try {
      const { question, answer, departmentId } = req.body || {};
      const result = await ticketAiService.ingestQaPair({ question, answer, departmentId });
      return res.status(201).json(result);
    } catch (e) {
      return respondError(res, e);
    }
  });

  app.post(
    "/api/admin/ticket-ai/knowledge/file",
    knowledgeUpload.single("file"),
    async (req, res) => {
      try {
        if (!req.file) {
          return res
            .status(400)
            .json({ error: "A knowledge file is required.", code: "file_required" });
        }
        const result = await ticketAiService.ingestFile({
          filename: req.file.originalname,
          buffer: req.file.buffer,
          mimeType: req.file.mimetype,
          // Review S7: the panel's department selector rides along as a
          // multipart form field ("" = global).
          departmentId: req.body?.departmentId,
        });
        return res.status(201).json(result);
      } catch (e) {
        return respondError(res, e);
      }
    },
    // Multer errors (fileFilter rejection, size limit, …) arrive here —
    // surface them as JSON with the same code contract as the handler.
    (err, req, res, _next) => {
      if (err?.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          error: "The knowledge file exceeds the 2 MB limit.",
          code: "knowledge_file_too_large",
        });
      }
      return respondError(res, err);
    },
  );

  app.get("/api/admin/ticket-ai/knowledge/:id", validateUuidParams("id"), async (req, res) => {
    try {
      const item = await ticketAiService.getKnowledgeItem(req.params.id);
      if (!item) {
        return res.status(404).json({ error: "Knowledge entry not found.", code: "not_found" });
      }
      return res.json({ item });
    } catch (e) {
      return respondError(res, e);
    }
  });

  app.put("/api/admin/ticket-ai/knowledge/:id", validateUuidParams("id"), async (req, res) => {
    try {
      const body = req.body || {};
      const patch = {
        question: "question" in body ? body.question : undefined,
        answer: "answer" in body ? body.answer : undefined,
        content: "content" in body ? body.content : undefined,
      };
      // Review S7: department re-tagging — absent key keeps the stored tag.
      if ("departmentId" in body) patch.departmentId = body.departmentId;
      const item = await ticketAiService.updateKnowledgeItem(req.params.id, patch);
      return res.json({ item });
    } catch (e) {
      return respondError(res, e);
    }
  });

  app.delete("/api/admin/ticket-ai/knowledge/:id", validateUuidParams("id"), async (req, res) => {
    try {
      await ticketAiService.deleteKnowledge(req.params.id);
      return res.json({ ok: true });
    } catch (e) {
      return respondError(res, e);
    }
  });

  app.delete("/api/admin/ticket-ai/knowledge", async (req, res) => {
    try {
      await ticketAiService.clearKnowledge();
      return res.json({ ok: true });
    } catch (e) {
      return respondError(res, e);
    }
  });

  // ── Admin: embeddings rebuild (stale-row cure after an embedder switch) ──

  app.post("/api/admin/ticket-ai/rebuild-embeddings", async (req, res) => {
    try {
      const result = await ticketAiService.rebuildEmbeddings();
      return res.json(result);
    } catch (e) {
      return respondError(res, e);
    }
  });

  // ── Admin: BYOK provider tester (connection / auth / model checks) ────────
  //
  // Accepts the fields currently typed in the panel (base URL, API key,
  // chat model) as OVERRIDES so the owner can test a draft
  // configuration without saving it first; absent fields fall back to the
  // stored config. Never throws for a bad provider — the checks carry the
  // results.
  app.post("/api/admin/ticket-ai/test-provider", async (req, res) => {
    try {
      const body = req.body || {};
      const overrides = {};
      for (const key of ["apiBaseUrl", "apiKey", "chatModel"]) {
        if (key in body && body[key] !== null && body[key] !== undefined) {
          overrides[key] = String(body[key]);
        }
      }
      const result = await ticketAiService.testProvider(overrides);
      return res.json(result);
    } catch (e) {
      return respondError(res, e);
    }
  });

  // ── Admin: pipeline dry-run (BYOK credential + knowledge quality check) ──

  app.post("/api/admin/ticket-ai/test", async (req, res) => {
    try {
      const question = String(req.body?.question || "").trim();
      if (!question) {
        return res
          .status(400)
          .json({ error: "A test question is required.", code: "question_required" });
      }
      const result = await ticketAiService.dryRun(question.slice(0, 4000), {
        // Review S7: the panel test can exercise the department scope a real
        // ticket would get (empty/absent = global-only).
        departmentId: req.body?.departmentId ?? null,
      });
      return res.json(result);
    } catch (e) {
      return respondError(res, e);
    }
  });

  // ── Customer/staff: end the AI session, notify the assigned operator ─────

  app.post(
    "/api/support/tickets/:chatId/escalate",
    validateUuidParams("chatId"),
    async (req, res) => {
      const session = await requireSession(req, res);
      if (!session) return;

      const { creator } = req.body || {};
      if (!creator) {
        return res.status(400).json({ error: "Creator is required." });
      }
      if (!requireSessionUsernameMatch(res, session, creator)) return;

      const rawActor = findUserByUsername(String(creator).toLowerCase());
      const actor =
        rawActor && typeof rawActor.then === "function" ? await rawActor : rawActor;
      if (!actor) {
        return res.status(404).json({ error: "User not found." });
      }

      const rawChat = findChatById(req.params.chatId);
      const chat =
        rawChat && typeof rawChat.then === "function" ? await rawChat : rawChat;
      if (!chat || String(chat.channel || "") !== "support") {
        return res
          .status(400)
          .json({ error: "Only support conversations can be escalated.", code: "not_a_ticket" });
      }

      const rawRole = getChatMemberRole(req.params.chatId, actor.id);
      const memberRole =
        rawRole && typeof rawRole.then === "function" ? await rawRole : rawRole;
      if (!memberRole) {
        return res.status(403).json({ error: "Not a member of this chat." });
      }

      try {
        const result = await ticketAiService.escalateToOperator(req.params.chatId, {
          source: "customer_request",
        });
        if (!result.escalated) {
          if (result.reason === "not_a_ticket") {
            return res
              .status(400)
              .json({ error: "This chat has no ticket.", code: "not_a_ticket" });
          }
          if (result.reason === "ticket_closed") {
            return res
              .status(400)
              .json({ error: "This ticket is closed.", code: "ticket_closed" });
          }
          if (result.reason === "already_human") {
            return res.json({ chatId: req.params.chatId, escalated: false, alreadyHuman: true });
          }
          if (result.reason === "no_operator_available") {
            return res.status(503).json({
              error:
                "No operator is available for this department right now. Please try again later.",
              code: "no_operator_available",
            });
          }
        }
        return res.json({ chatId: req.params.chatId, ...result });
      } catch (e) {
        return respondError(res, e);
      }
    },
  );
}

export { registerTicketAiRoutes };
