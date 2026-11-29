/**
 * Ticket AI service — a minimal, low-resource RAG layer (qragy-inspired)
 * that sits IN FRONT of the fair operator routing for support tickets.
 *
 * Flow (when enabled by the owner):
 *   customer opens a ticket → the chat's counterpart is the synthetic
 *   `ai-assistant` user (role 'ai') instead of an operator → the customer's
 *   messages are answered by the AI from the owner-curated knowledge base
 *   (Q&A pairs + uploaded text documents) → escalation to a REAL operator
 *   through the EXISTING fair routing (`pickOperatorForDepartment`) happens
 *   only when the AI cannot answer, the customer explicitly asks for a
 *   human, or the per-ticket AI message quota runs out.
 *
 * Design laws:
 *   - Zero new npm dependencies: the LLM/embedding providers are called with
 *     raw `fetch()` against an OpenAI-compatible endpoint (BYOK — the owner
 *     pastes base URL + API key + models in the admin panel). Works with
 *     OpenAI, OpenRouter, Groq, Ollama, LM Studio, vLLM, …
 *   - Minimal CRAG: retrieval similarity gates the answer. If nothing in the
 *     knowledge base is similar enough (or the model itself answers
 *     `[[ESCALATE]]`), the ticket is handed to the fair operator routing
 *     instead of hallucinating an answer.
 *   - The ticket and messenger cores stay untouched: this module never
 *     rewrites their logic, it only consumes their exported helpers and is
 *     itself consumed through ONE hook call in the two message entry points
 *     (`POST /api/messages` and `POST /api/support/request`).
 *   - AI identity is a real `users` row (role 'ai', username `ai-assistant`)
 *     so the entire existing stack — message joins, badges, SSE membership
 *     fan-out, encryption — keeps working unchanged.
 */

// ── Config (app_settings KV blob, same pattern as branding) ────────────────

export const TICKET_AI_CONFIG_KEY = "ticket_ai_config";
export const AI_USERNAME = "ai-assistant";
export const AI_ROLE = "ai";
export const ESCALATE_MARKER = "[[ESCALATE]]";

export const DEFAULT_TICKET_AI_CONFIG = {
  enabled: false,
  // Default welcome message (owner-editable in the admin panel).
  welcomeMessage:
    "سلام! من دستیار هوشمند پشتیبانی هستم. سؤالت را بپرسید؛ اگر نتوانم کمکت کنم، درخواست پشتیبانی انسانی بدهید تا اپراتور پاسخ دهد.",
  // Maximum AI replies per ticket before the conversation is handed to an
  // operator automatically (0 or empty = unlimited).
  maxAiMessages: 5,
  apiBaseUrl: "https://api.openai.com/v1",
  apiKey: "",
  chatModel: "gpt-4o-mini",
  embeddingModel: "text-embedding-3-small",
  // Minimum cosine similarity for a knowledge row to be used as context
  // (0..1). Below it the assistant escalates instead of guessing.
  similarityThreshold: 0.3,
  // Number of knowledge rows injected into the prompt.
  contextRows: 4,
  // Extra owner-written instructions appended to the system prompt.
  systemPrompt: "",
};

const CONFIG_KEYS = Object.keys(DEFAULT_TICKET_AI_CONFIG);

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const cfg = { ...DEFAULT_TICKET_AI_CONFIG };
  cfg.enabled = Boolean(src.enabled);
  cfg.welcomeMessage = String(src.welcomeMessage ?? cfg.welcomeMessage).slice(0, 2000);
  cfg.maxAiMessages = clampNumber(src.maxAiMessages, 0, 100, cfg.maxAiMessages);
  cfg.apiBaseUrl = String(src.apiBaseUrl ?? cfg.apiBaseUrl)
    .trim()
    .replace(/\/+$/, "")
    .slice(0, 500);
  cfg.apiKey = String(src.apiKey ?? "").slice(0, 500);
  cfg.chatModel = String(src.chatModel ?? cfg.chatModel).trim().slice(0, 200);
  cfg.embeddingModel = String(src.embeddingModel ?? cfg.embeddingModel).trim().slice(0, 200);
  cfg.similarityThreshold = clampNumber(src.similarityThreshold, 0, 0.95, cfg.similarityThreshold);
  cfg.contextRows = clampNumber(src.contextRows, 1, 12, cfg.contextRows);
  cfg.systemPrompt = String(src.systemPrompt ?? "").slice(0, 4000);
  return cfg;
}

function isConfigured(cfg) {
  return Boolean(cfg.apiBaseUrl && cfg.apiKey && cfg.chatModel && cfg.embeddingModel);
}

export function createTicketAiService(deps) {
  const {
    // KV settings passthrough (db.js)
    dbGetSetting,
    dbSetSetting,
    // Raw SQL helpers (db.js) — knowledge store + counters
    dbGetRow,
    dbGetAll,
    dbRun,
    // Users (db.js)
    findUserByUsername,
    findUserById,
    createUser,
    // Tickets + fair routing (db.js)
    getTicketByChatId,
    setTicketOperatorByChatId,
    pickOperatorForDepartment,
    getDepartmentById,
    // Chat plumbing (db.js)
    findChatById,
    addChatMember,
    setChatMemberRole,
    clearChatMemberLeft,
    unhideChat,
    convertSupportChatToGroup,
    listChatMembers,
    getChatMemberRole,
    // Messaging (db.js + publication stack)
    createMessage,
    listRecentMessages,
    // Realtime + push
    emitChatEvent,
    emitSseEvent,
    sendPushNotificationToUsers,
    isUserConnected,
    // Audit (optional)
    writeAdminAuditLog,
    // Logging (optional, defaults to console)
    logError,
    logInfo,
    // Fetch injection for tests (defaults to globalThis.fetch)
    fetchImpl,
  } = deps;

  const doFetch = fetchImpl || globalThis.fetch;
  const err = logError || ((...a) => console.error("[ticket-ai]", ...a));
  const info = logInfo || ((...a) => console.info("[ticket-ai]", ...a));
  const awaitMaybe = async (v) => await v;

  // ── Config ────────────────────────────────────────────────────────────────

  let configCache = null;

  async function loadConfig() {
    if (configCache) return configCache;
    let raw = null;
    try {
      raw = await awaitMaybe(dbGetSetting(TICKET_AI_CONFIG_KEY));
    } catch (e) {
      err("config load failed", e?.message || e);
    }
    let parsed = null;
    if (raw) {
      try {
        parsed = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
      } catch {
        parsed = null;
      }
    }
    configCache = sanitizeConfig(parsed);
    return configCache;
  }

  function invalidateConfigCache() {
    configCache = null;
  }

  async function saveConfig(patch) {
    const current = await loadConfig();
    const next = sanitizeConfig({ ...current, ...patch });
    await awaitMaybe(dbSetSetting(TICKET_AI_CONFIG_KEY, JSON.stringify(next)));
    invalidateConfigCache();
    return next;
  }

  // Public, masked view for the admin panel: never return the raw key.
  function maskConfig(cfg) {
    const key = String(cfg.apiKey || "");
    return {
      ...cfg,
      apiKey: "",
      hasApiKey: key.length > 0,
      apiKeyHint: key ? `••••${key.slice(-4)}` : "",
      providerReady: isConfigured(cfg),
    };
  }

  // ── AI identity ───────────────────────────────────────────────────────────

  async function ensureAiUser() {
    const existing = await awaitMaybe(findUserByUsername(AI_USERNAME));
    if (existing) return existing;
    // Unloginnable: the password hash is a random value that no password
    // maps to. Status 'offline' keeps the presence layer honest.
    const randomSecret = `${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random()
      .toString(16)
      .slice(2)}`;
    const id = await awaitMaybe(
      createUser(AI_USERNAME, randomSecret, "AI Assistant", null, null, {
        role: AI_ROLE,
        status: "offline",
      }),
    );
    info("created synthetic AI user", id);
    return await awaitMaybe(findUserByUsername(AI_USERNAME));
  }

  async function isAiHandled(chatId) {
    const ticket = await awaitMaybe(getTicketByChatId(chatId));
    if (!ticket) return { handled: false, ticket: null };
    const operatorId = ticket.operator_id ? String(ticket.operator_id) : null;
    if (!operatorId) return { handled: false, ticket };
    const op = await awaitMaybe(findUserById(operatorId));
    const handled = Boolean(op && String(op.role || "").toLowerCase() === AI_ROLE);
    return { handled, ticket, operator: op };
  }

  // ── Knowledge store ───────────────────────────────────────────────────────

  function generateId() {
    return globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  async function countKnowledge(kind) {
    const row = await awaitMaybe(
      dbGetRow("SELECT COUNT(*) AS n FROM ai_knowledge WHERE kind = ?", [kind]),
    );
    return Number(row?.n || 0);
  }

  async function listKnowledge(limit = 500) {
    const rows = await awaitMaybe(
      dbGetAll(
        `SELECT id, kind, question, answer, title, content, chunk_index, dimensions, created_at
         FROM ai_knowledge ORDER BY created_at DESC, id DESC LIMIT ?`,
        [Math.max(1, Math.min(2000, Number(limit) || 500))],
      ),
    );
    return (rows || []).map((r) => ({
      id: r.id,
      kind: r.kind,
      question: r.question || null,
      answerPreview: r.answer ? String(r.answer).slice(0, 300) : null,
      title: r.title || null,
      contentPreview: r.content ? String(r.content).slice(0, 300) : null,
      chunkIndex: r.chunk_index ?? null,
      dimensions: r.dimensions ?? null,
      createdAt: r.created_at,
    }));
  }

  async function insertKnowledgeRow({ kind, question, answer, title, content, chunkIndex, embedding }) {
    const id = generateId();
    await awaitMaybe(
      dbRun(
        `INSERT INTO ai_knowledge
           (id, kind, question, answer, title, content, chunk_index, embedding, dimensions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP::text)`,
        [
          id,
          kind,
          question || null,
          answer || null,
          title || null,
          content || null,
          chunkIndex ?? null,
          JSON.stringify(embedding),
          Array.isArray(embedding) ? embedding.length : null,
        ],
      ),
    );
    return id;
  }

  async function deleteKnowledge() {
    // The route passes :id; a missing id must not wipe the table.
    await awaitMaybe(dbRun("DELETE FROM ai_knowledge WHERE id = ?", [String(arguments[0] || "")]));
    return true;
  }

  async function clearKnowledge() {
    await awaitMaybe(dbRun("DELETE FROM ai_knowledge"));
  }

  // ── Embeddings + cosine ranking (the whole "vector DB") ──────────────────

  async function embedTexts(texts, cfg) {
    const url = `${cfg.apiBaseUrl}/embeddings`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({ model: cfg.embeddingModel, input: texts }),
        signal: controller.signal,
      });
    } catch (e) {
      const wrapped = new Error(
        e?.name === "AbortError"
          ? "Embedding request timed out."
          : `Embedding request failed: ${e?.message || e}`,
      );
      wrapped.status = e?.name === "AbortError" ? 504 : 502;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload?.error?.message || `Embedding API error (HTTP ${response.status}).`;
      const wrapped = new Error(message);
      wrapped.status = response.status === 401 || response.status === 403 ? 400 : 502;
      throw wrapped;
    }
    const vectors = (payload?.data || [])
      .slice()
      .sort((a, b) => (a.index || 0) - (b.index || 0))
      .map((d) => d?.embedding);
    if (!vectors.length || vectors.some((v) => !Array.isArray(v) || !v.length)) {
      const wrapped = new Error("Embedding API returned no usable vectors.");
      wrapped.status = 502;
      throw wrapped;
    }
    return vectors;
  }

  function cosineSimilarity(a, b) {
    let dot = 0;
    let na = 0;
    let nb = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    if (!na || !nb) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }

  async function retrieve(question, cfg) {
    const rows = await awaitMaybe(
      dbGetAll("SELECT id, kind, question, answer, title, content, embedding FROM ai_knowledge"),
    );
    const candidates = (rows || []).filter((r) => {
      try {
        return Array.isArray(JSON.parse(r.embedding || "null"));
      } catch {
        return false;
      }
    });
    if (!candidates.length) {
      return { hits: [], emptyKnowledgeBase: true };
    }

    // The retrieval text for a QA pair is its question plus answer prefix —
    // both phrasings of "what this row knows".
    const queryVector = (await embedTexts([question], cfg))[0];
    const hits = [];
    for (const row of candidates) {
      let vector;
      try {
        vector = JSON.parse(row.embedding);
      } catch {
        continue;
      }
      const text =
        row.kind === "qa"
          ? `${row.question || ""}\n${(row.answer || "").slice(0, 400)}`
          : `${row.title || ""}\n${row.content || ""}`;
      hits.push({ row, score: cosineSimilarity(queryVector, vector), text });
    }
    hits.sort((a, b) => b.score - a.score);
    const top = hits.slice(0, Math.max(1, cfg.contextRows));
    return {
      emptyKnowledgeBase: false,
      hits: top.filter((h) => h.score >= cfg.similarityThreshold),
      bestScore: hits.length ? hits[0].score : 0,
    };
  }

  // ── LLM call ─────────────────────────────────────────────────────────────

  function buildSystemPrompt(cfg) {
    return [
      "You are the AI support assistant inside an organization's ticket system.",
      "Answer ONLY from the SUPPORT KNOWLEDGE section below — never invent facts, never give procedural guesses.",
      "If the knowledge does not contain what is needed to answer, OR the user explicitly asks for a human operator/support agent, OR the issue is account-specific (personal data, billing disputes, complaints, access problems), respond with exactly " +
        ESCALATE_MARKER +
        " as the FIRST line, followed by one short polite sentence in the user's language saying a human support operator will take over.",
      "Otherwise answer directly in the same language the user wrote in (Persian users get Persian answers). Be concise and helpful.",
      cfg.systemPrompt ? `\nAdditional instructions from the support team:\n${cfg.systemPrompt}` : "",
    ]
      .join("\n")
      .trim();
  }

  async function chatCompletion(messages, cfg) {
    const url = `${cfg.apiBaseUrl}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    let response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: cfg.chatModel,
          messages,
          temperature: 0.3,
          max_tokens: 700,
        }),
        signal: controller.signal,
      });
    } catch (e) {
      const wrapped = new Error(
        e?.name === "AbortError"
          ? "LLM request timed out."
          : `LLM request failed: ${e?.message || e}`,
      );
      wrapped.status = e?.name === "AbortError" ? 504 : 502;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload?.error?.message || `LLM API error (HTTP ${response.status}).`;
      const wrapped = new Error(message);
      wrapped.status = response.status === 401 || response.status === 403 ? 400 : 502;
      throw wrapped;
    }
    const reply = (payload?.choices?.[0]?.message?.content || "").trim();
    if (!reply) {
      const wrapped = new Error("LLM returned an empty reply.");
      wrapped.status = 502;
      throw wrapped;
    }
    return reply;
  }

  // ── Outbound AI messages ─────────────────────────────────────────────────

  async function countAiMessages(chatId, aiUser) {
    const row = await awaitMaybe(
      dbGetRow("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ? AND user_id = ?", [
        String(chatId),
        String(aiUser.id),
      ]),
    );
    return Number(row?.n || 0);
  }

  async function postAiMessage(chatId, aiUser, text) {
    const messageId = await awaitMaybe(createMessage(chatId, aiUser.id, text));
    await awaitMaybe(
      emitChatEvent(chatId, {
        type: "chat_message",
        chatId,
        messageId,
        username: aiUser.username,
        userId: aiUser.id,
        body: text,
        chatChannel: "support",
      }),
    );
    // Push the customer (best-effort, same policy as the messenger routes:
    // only when they are not currently connected).
    try {
      const members = (await awaitMaybe(listChatMembers(chatId))) || [];
      const recipients = members
        .map((m) => m?.username)
        .filter((u) => u && u !== aiUser.username)
        .filter((u) => (typeof isUserConnected === "function" ? !isUserConnected(u) : true));
      if (recipients.length && typeof sendPushNotificationToUsers === "function") {
        await awaitMaybe(
          sendPushNotificationToUsers(recipients, {
            title: aiUser.nickname || aiUser.username,
            body: String(text).slice(0, 200),
            data: { chatId },
          }),
        );
      }
    } catch {
      // push is best-effort
    }
    return messageId;
  }

  // ── Escalation to the fair operator routing ──────────────────────────────

  async function escalateToOperator(chatId, { source } = {}) {
    const state = await isAiHandled(chatId);
    const ticket = state.ticket;
    if (!ticket) {
      return { escalated: false, reason: "not_a_ticket" };
    }
    if (String(ticket.status || "").toLowerCase() === "closed") {
      return { escalated: false, reason: "ticket_closed" };
    }
    if (!state.handled) {
      return { escalated: false, reason: "already_human", operator: state.operator };
    }

    const aiUser = await ensureAiUser();
    const department = await awaitMaybe(getDepartmentById(ticket.department_id));
    const operator = await awaitMaybe(pickOperatorForDepartment(ticket.department_id));
    if (!operator) {
      return { escalated: false, reason: "no_operator_available" };
    }

    // Mirror the referral flow: DM-shaped thread becomes a shared support
    // group owned by the operator (the customer must never own a staff
    // thread); the AI stays in as a plain member so the context survives.
    let converted = false;
    const chat = await awaitMaybe(findChatById(chatId));
    if (chat && String(chat.type || "").toLowerCase() === "dm") {
      const creatorName = ticket.customer_id
        ? (await awaitMaybe(findUserById(ticket.customer_id)))?.username
        : null;
      const groupName = creatorName
        ? `پشتیبانی (${creatorName})`
        : department?.name || "Support";
      await awaitMaybe(convertSupportChatToGroup(chatId, { name: groupName }));
      const members = (await awaitMaybe(listChatMembers(chatId))) || [];
      for (const member of members) {
        if (member?.id) {
          await awaitMaybe(setChatMemberRole(chatId, member.id, "member"));
        }
      }
      converted = true;
    }

    await awaitMaybe(clearChatMemberLeft(chatId, operator.id));
    await awaitMaybe(unhideChat(operator.id, chatId));
    await awaitMaybe(addChatMember(chatId, operator.id, "member"));
    await awaitMaybe(setChatMemberRole(chatId, operator.id, "owner"));
    await awaitMaybe(setTicketOperatorByChatId(chatId, operator.id));

    // In-thread system message: reuses the existing referral renderer
    // (`[[system:referred:<name>]]`) so both sides see the handoff in
    // context with zero new client code.
    const referralName = operator.nickname || operator.username;
    const messageId = await awaitMaybe(
      createMessage(chatId, aiUser.id, `[[system:referred:${referralName}]]`, null, null, null, {
        allowPlaintextSystemMessage: true,
      }),
    );
    await awaitMaybe(
      emitChatEvent(chatId, {
        type: "chat_message",
        chatId,
        messageId,
        username: aiUser.username,
        userId: aiUser.id,
        body: `[[system:referred:${referralName}]]`,
        chatChannel: "support",
      }),
    );
    await awaitMaybe(
      emitChatEvent(chatId, {
        type: "ticket_updated",
        chatId,
        chatChannel: "support",
        status: ticket.status || "open",
        referred: true,
        byUserId: aiUser.id,
        username: aiUser.username,
        toUsername: operator.username,
      }),
    );
    await awaitMaybe(
      emitChatEvent(chatId, { type: "chat_list_changed", chatId }),
    );
    if (typeof emitSseEvent === "function") {
      await awaitMaybe(emitSseEvent(operator.username, { type: "chat_list_changed", chatId }));
    }
    if (typeof sendPushNotificationToUsers === "function") {
      void (async () => {
        try {
          await awaitMaybe(
            sendPushNotificationToUsers([operator.username], {
              title: "ChatDesk",
              body: "An AI-handled ticket was escalated to you",
              data: { chatId },
            }),
          );
        } catch {
          // push is best-effort
        }
      })();
    }

    try {
      const auditResult = writeAdminAuditLog?.({
        actorUserId: aiUser.id,
        actorUsername: aiUser.username,
        action: "ticket.ai_escalate",
        targetType: "chat",
        targetLabel: String(chatId),
        details: { chatId, source: source || "auto", operator: operator.username, converted },
      });
      if (auditResult && typeof auditResult.catch === "function") auditResult.catch(() => {});
    } catch {
      // audit is best-effort
    }

    info(`ticket ${chatId} escalated to ${operator.username} (${source || "auto"})`);
    return {
      escalated: true,
      converted,
      operator: { id: operator.id, username: operator.username, nickname: operator.nickname },
      ticket: { status: ticket.status || "open", operatorId: operator.id },
    };
  }

  // ── The RAG answer pipeline ───────────────────────────────────────────────

  /**
   * Runs retrieval + LLM WITHOUT touching a ticket. Used by the admin panel
   * "test" box so the owner can verify BYOK credentials and knowledge
   * quality before enabling the layer.
   */
  async function dryRun(question) {
    const cfg = await loadConfig();
    if (!isConfigured(cfg)) {
      const e = new Error("AI provider is not configured (base URL, API key and models are required).");
      e.status = 400;
      throw e;
    }
    const startedAt = Date.now();
    const retrieval = await retrieve(String(question || "").slice(0, 4000), cfg);
    if (retrieval.emptyKnowledgeBase) {
      return {
        escalated: true,
        reply: null,
        sources: [],
        bestScore: 0,
        latencyMs: Date.now() - startedAt,
        reason: "empty_knowledge_base",
      };
    }
    if (!retrieval.hits.length) {
      return {
        escalated: true,
        reply: null,
        sources: [],
        bestScore: retrieval.bestScore,
        latencyMs: Date.now() - startedAt,
        reason: "below_similarity_threshold",
      };
    }
    const context = retrieval.hits
      .map((h, i) => `[[${i + 1}]] (score ${h.score.toFixed(3)}) ${h.text}`)
      .join("\n\n");
    const reply = await chatCompletion(
      [
        { role: "system", content: `${buildSystemPrompt(cfg)}\n\nSUPPORT KNOWLEDGE:\n${context}` },
        { role: "user", content: String(question) },
      ],
      cfg,
    );
    const escalated = reply.startsWith(ESCALATE_MARKER);
    return {
      escalated,
      reply: escalated ? reply.replace(ESCALATE_MARKER, "").trim() : reply,
      sources: retrieval.hits.map((h) => ({
        kind: h.row.kind,
        title: h.row.title || null,
        question: h.row.question || null,
        score: Number(h.score.toFixed(4)),
      })),
      bestScore: retrieval.bestScore,
      latencyMs: Date.now() - startedAt,
      reason: escalated ? "model_escalated" : "answered",
    };
  }

  /**
   * The single hook called by BOTH message entry points after a customer
   * message is persisted and broadcast. Never throws into the caller: every
   * failure degrades to either a posted apology + escalation or silence
   * (the customer can always press "request human support").
   */
  async function onCustomerMessage({ chatId, user, text, isNewTicket = false }) {
    try {
      const cfg = await loadConfig();
      if (!cfg.enabled) return { handled: false, reason: "disabled" };

      const state = await isAiHandled(chatId);
      if (!state.handled) return { handled: false, reason: "not_ai_handled" };
      if (String(state.ticket?.status || "").toLowerCase() === "closed") {
        return { handled: false, reason: "ticket_closed" };
      }
      // Only plain customers drive the assistant; staff messages never do.
      const senderRole = String(user?.role || "").toLowerCase();
      if (senderRole === AI_ROLE || senderRole === "owner" || senderRole === "operator") {
        return { handled: false, reason: "sender_not_customer" };
      }

      const aiUser = await ensureAiUser();

      // First message of a brand-new AI ticket: greet first.
      if (isNewTicket && cfg.welcomeMessage && cfg.welcomeMessage.trim()) {
        await postAiMessage(chatId, aiUser, cfg.welcomeMessage.trim());
      }

      // Quota: after N AI replies the conversation moves to a human.
      const aiCount = await countAiMessages(chatId, aiUser);
      const quota = Number(cfg.maxAiMessages || 0);
      if (quota > 0 && aiCount >= quota) {
        await postAiMessage(
          chatId,
          aiUser,
          "شما به سقف گفت‌وگو با دستیار هوشمند رسیده‌اید؛ درخواست شما به اپراتور انسانی ارجاع می‌شود.\n—\nYou have reached the AI assistant conversation limit; your request is being transferred to a human operator.",
        );
        const escalation = await escalateToOperator(chatId, { source: "quota" });
        return { handled: true, escalated: escalation.escalated, reason: "quota_reached" };
      }

      const question = String(text || "").slice(0, 4000);
      if (!question.trim()) return { handled: true, reason: "empty_text" };

      if (!isConfigured(cfg)) {
        // Half-configured deployment: never leave the customer hanging.
        const escalation = await escalateToOperator(chatId, { source: "unconfigured" });
        if (!escalation.escalated && escalation.reason === "no_operator_available") {
          await postAiMessage(
            chatId,
            aiUser,
            "در حال حاضر اپراتوری در دسترس نیست؛ لطفاً چند دقیقه دیگر دوباره درخواست دهید.\n—\nNo operator is available right now; please try again in a few minutes.",
          );
        }
        return { handled: true, escalated: escalation.escalated, reason: "unconfigured" };
      }

      // CRAG-lite retrieval gate.
      let retrieval;
      try {
        retrieval = await retrieve(question, cfg);
      } catch (e) {
        err("retrieval failed — escalating", e?.message || e);
        retrieval = { hits: [], emptyKnowledgeBase: false, bestScore: 0, error: true };
      }

      let reply = null;
      let usedModel = false;
      if (!retrieval.error && retrieval.hits && retrieval.hits.length) {
        try {
          const history = await buildHistory(chatId, aiUser.id);
          const context = retrieval.hits
            .map((h, i) => `[[${i + 1}]] ${h.text}`)
            .join("\n\n");
          reply = await chatCompletion(
            [
              {
                role: "system",
                content: `${buildSystemPrompt(cfg)}\n\nSUPPORT KNOWLEDGE:\n${context}`,
              },
              ...history,
              { role: "user", content: question },
            ],
            cfg,
          );
          usedModel = true;
        } catch (e) {
          err("LLM call failed — escalating", e?.message || e);
        }
      }

      const escalatedReply = usedModel && reply && reply.startsWith(ESCALATE_MARKER);
      if (escalatedReply) {
        reply = reply.replace(ESCALATE_MARKER, "").trim();
      }

      const shouldEscalate =
        retrieval.error ||
        !usedModel ||
        !retrieval.hits ||
        !retrieval.hits.length ||
        escalatedReply;

      if (usedModel && reply && !shouldEscalate) {
        await postAiMessage(chatId, aiUser, reply);
        return { handled: true, escalated: false, reason: "answered" };
      }

      if (usedModel && escalatedReply && reply) {
        await postAiMessage(chatId, aiUser, reply);
      }
      const escalation = await escalateToOperator(chatId, {
        source: escalatedReply ? "model" : "no_answer",
      });
      if (!escalation.escalated && escalation.reason === "no_operator_available") {
        await postAiMessage(
          chatId,
          aiUser,
          "در حال حاضر اپراتوری در دسترس نیست؛ لطفاً چند دقیقه دیگر دوباره درخواست دهید.\n—\nNo operator is available right now; please try again in a few minutes.",
        );
      }
      return {
        handled: true,
        escalated: escalation.escalated,
        reason: escalatedReply ? "model_escalated" : "no_answer",
      };
    } catch (e) {
      err("onCustomerMessage failed", e?.message || e);
      return { handled: false, reason: "error", error: e?.message || String(e) };
    }
  }

  async function buildHistory(chatId, aiUserId, limit = 8) {
    try {
      const rows = await awaitMaybe(listRecentMessages(chatId, limit));
      const recent = (rows || [])
        .filter((m) => m && m.body && !String(m.body).startsWith("[[system:"))
        .slice(-limit);
      return recent.map((m) => ({
        role: String(m.user_id) === String(aiUserId) ? "assistant" : "user",
        content: String(m.body).slice(0, 2000),
      }));
    } catch {
      return [];
    }
  }

  // ── Knowledge ingestion ──────────────────────────────────────────────────

  function chunkText(text, target = 800) {
    const paragraphs = String(text || "")
      .replace(/\r\n/g, "\n")
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const chunks = [];
    let current = "";
    for (const paragraph of paragraphs) {
      if ((current + "\n\n" + paragraph).length > target && current) {
        chunks.push(current.trim());
        current = paragraph;
      } else {
        current = current ? `${current}\n\n${paragraph}` : paragraph;
      }
      // A single giant paragraph is hard-split so no chunk exceeds 2×target.
      while (current.length > target * 2) {
        chunks.push(current.slice(0, target).trim());
        current = current.slice(target);
      }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks.filter(Boolean).slice(0, 500);
  }

  function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    const src = String(text || "").replace(/\r\n/g, "\n");
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        field = "";
        if (row.some((c) => c.trim())) rows.push(row);
        row = [];
      } else {
        field += ch;
      }
    }
    row.push(field);
    if (row.some((c) => c.trim())) rows.push(row);
    return rows;
  }

  /**
   * Ingest a knowledge file. Accepted types (documented in the admin panel):
   *   .txt / .md  → free text, split into chunks
   *   .csv        → `question,answer` header → Q&A pairs; otherwise text
   *   .json       → array of {question,answer} (also {q,a}) → Q&A pairs;
   *                 otherwise text
   */
  async function ingestFile({ filename, buffer, mimeType }) {
    const cfg = await loadConfig();
    if (!isConfigured(cfg)) {
      const e = new Error("AI provider must be configured before ingesting knowledge (an embedding model is required).");
      e.status = 400;
      throw e;
    }
    const name = String(filename || "knowledge.txt");
    const ext = (name.split(".").pop() || "").toLowerCase();
    const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
    if (!text.trim()) {
      const e = new Error("The file is empty.");
      e.status = 400;
      throw e;
    }

    let qaPairs = [];
    let plainText = null;

    if (ext === "csv") {
      const rows = parseCsv(text);
      const header = (rows[0] || []).map((c) => c.trim().toLowerCase());
      const qi = header.indexOf("question");
      const ai = header.indexOf("answer");
      if (qi !== -1 && ai !== -1) {
        qaPairs = rows
          .slice(1)
          .map((r) => ({ question: (r[qi] || "").trim(), answer: (r[ai] || "").trim() }))
          .filter((p) => p.question && p.answer);
      } else {
        plainText = text;
      }
    } else if (ext === "json") {
      try {
        const parsed = JSON.parse(text);
        const arr = Array.isArray(parsed) ? parsed : null;
        if (arr && arr.length && arr.every((item) => item && typeof item === "object")) {
          qaPairs = arr
            .map((item) => ({
              question: String(item.question ?? item.q ?? "").trim(),
              answer: String(item.answer ?? item.a ?? "").trim(),
            }))
            .filter((p) => p.question && p.answer);
        } else {
          plainText = typeof parsed === "string" ? parsed : text;
        }
      } catch {
        plainText = text;
      }
    } else {
      plainText = text;
    }

    if (!qaPairs.length && !plainText) {
      const e = new Error("Nothing ingestable was found in the file.");
      e.status = 400;
      throw e;
    }

    let inserted = 0;
    const embeddedDimension = await (async () => {
      // One probe embedding fixes the vector dimensionality for this batch.
      const vectors = await embedTexts(["dimension probe"], cfg);
      return vectors[0].length;
    })();

    if (qaPairs.length) {
      const vectors = await embedTexts(
        qaPairs.slice(0, 400).map((p) => `${p.question}\n${p.answer.slice(0, 400)}`),
        cfg,
      );
      for (let i = 0; i < qaPairs.slice(0, 400).length; i += 1) {
        await insertKnowledgeRow({
          kind: "qa",
          question: qaPairs[i].question,
          answer: qaPairs[i].answer,
          title: name,
          embedding: vectors[i],
        });
        inserted += 1;
      }
    }

    if (plainText) {
      const chunks = chunkText(plainText);
      if (chunks.length) {
        const vectors = await embedTexts(chunks.slice(0, 400), cfg);
        for (let i = 0; i < chunks.slice(0, 400).length; i += 1) {
          await insertKnowledgeRow({
            kind: "doc",
            title: name,
            content: chunks[i],
            chunkIndex: i,
            embedding: vectors[i],
          });
          inserted += 1;
        }
      }
    }

    return {
      inserted,
      kind: qaPairs.length ? "qa" : "doc",
      dimensions: embeddedDimension,
      truncated: qaPairs.length > 400 || chunkText(plainText || "").length > 400,
    };
  }

  async function ingestQaPair({ question, answer }) {
    const cfg = await loadConfig();
    if (!isConfigured(cfg)) {
      const e = new Error("AI provider must be configured before adding knowledge (an embedding model is required).");
      e.status = 400;
      throw e;
    }
    const q = String(question || "").trim().slice(0, 2000);
    const a = String(answer || "").trim().slice(0, 8000);
    if (!q || !a) {
      const e = new Error("Both question and answer are required.");
      e.status = 400;
      throw e;
    }
    const [vector] = await embedTexts([`${q}\n${a.slice(0, 400)}`], cfg);
    const id = await insertKnowledgeRow({ kind: "qa", question: q, answer: a, embedding: vector });
    return { id, dimensions: vector.length };
  }

  // ── Feature gate used by the support-request route ───────────────────────

  async function shouldHandleNewTickets() {
    const cfg = await loadConfig();
    return Boolean(cfg.enabled);
  }

  async function knowledgeStats() {
    const [qa, docs] = await Promise.all([countKnowledge("qa"), countKnowledge("doc")]);
    const dimRow = await awaitMaybe(
      dbGetRow("SELECT MAX(dimensions) AS d FROM ai_knowledge"),
    );
    return { qaCount: qa, docCount: docs, dimensions: dimRow?.d ? Number(dimRow.d) : null };
  }

  return {
    // config
    loadConfig,
    saveConfig,
    maskConfig,
    invalidateConfigCache,
    // AI identity
    ensureAiUser,
    isAiHandled,
    // knowledge
    listKnowledge,
    ingestFile,
    ingestQaPair,
    deleteKnowledge,
    clearKnowledge,
    knowledgeStats,
    // pipeline
    onCustomerMessage,
    dryRun,
    escalateToOperator,
    shouldHandleNewTickets,
  };
}

export { isConfigured as isTicketAiConfigured, CONFIG_KEYS as TICKET_AI_CONFIG_KEYS };
