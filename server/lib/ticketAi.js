/**
 * Ticket AI service — a minimal, low-resource RAG layer (qragy-inspired)
 * that answers FIRST inside support tickets, while the fair operator
 * routing stays completely untouched.
 *
 * Flow (when enabled by the owner):
 *   customer opens a ticket → the ticket is assigned to a HUMAN operator
 *   through the SAME fair routing as always (`pickOperatorForDepartment`),
 *   and the operator is a chat member from the first message — present,
 *   watching the thread live, free to take over whenever they want, and
 *   seeing the whole customer↔AI history. But the operator does not answer
 *   first: the assistant (synthetic `ai-assistant` user, role 'ai', violet
 *   badge) posts the token-free system welcome message and then answers the
 *   customer from the owner-curated knowledge base (Q&A pairs + uploaded
 *   text documents).
 *
 *   The AI session ends (ai_active → 0) the moment any of these happens:
 *     - the assigned OPERATOR REPLIES (their message is the handover —
 *       the assistant steps down immediately),
 *     - the customer presses "Request human support",
 *     - the assistant cannot answer from the knowledge base (similarity
 *       gate / model `[[ESCALATE]]` / provider failure),
 *     - the per-session AI reply quota (`maxAiMessages`) runs out, or
 *     - the ticket is referred or closed.
 *   A closed-then-reopened ticket starts a FRESH AI session (welcome again,
 *   quota reset).
 *
 * Design laws:
 *   - Zero new npm dependencies: the LLM/embedding providers are called with
 *     raw `fetch()` against an OpenAI-compatible endpoint (BYOK — the owner
 *     pastes base URL + API key + models in the admin panel). Works with
 *     OpenAI, OpenRouter, Groq, Ollama, LM Studio, vLLM, …
 *   - Minimal CRAG: retrieval similarity gates the answer. If nothing in the
 *     knowledge base is similar enough (or the model itself answers
 *     `[[ESCALATE]]`), the assigned operator takes over instead of the
 *     assistant hallucinating an answer.
 *   - The welcome message NEVER consumes AI tokens: it is posted directly
 *     from the configuration without any LLM call, and it is excluded from
 *     the quota (which counts real answers via `tickets.ai_replies`).
 *   - The ticket and messenger cores stay untouched: the fair routing, the
 *     ticket lifecycle and the message pipeline behave exactly as before;
 *     this module only reads tickets, flips its own state columns
 *     (`tickets.ai_active` / `tickets.ai_replies`, migration 051) and posts
 *     messages through the existing createMessage stack.
 *   - AI identity is a real `users` row (role 'ai', username `ai-assistant`)
 *     but NOT a chat member — the thread stays the classic customer↔operator
 *     DM, the customer's counterpart is their operator, and the assistant's
 *     messages render through the existing user-join stack with the violet
 *     bot badge.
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
    setTicketAiStateByChatId,
    incrementTicketAiReplies,
    // Fair routing is only a FALLBACK here: it runs at ticket creation
    // (departments route), never inside this service. It is consulted when
    // the assigned operator account no longer exists at hand-off time.
    setTicketOperatorByChatId,
    pickOperatorForDepartment,
    getDepartmentById,
    // Chat plumbing (db.js)
    findChatById,
    listChatMembers,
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

  // Session state of a ticket: `active` is the AI responder flag
  // (tickets.ai_active, migration 051) — NOT who owns the ticket. The
  // ticket's operator is always the human assigned by fair routing.
  async function getAiState(chatId) {
    const ticket = await awaitMaybe(getTicketByChatId(chatId));
    if (!ticket) return { active: false, ticket: null };
    return { active: Boolean(ticket.aiActive), ticket };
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

  function buildSystemPrompt(cfg, { hasKnowledge = true } = {}) {
    return [
      "You are the AI support assistant inside an organization's ticket system.",
      hasKnowledge
        ? "Answer ONLY from the SUPPORT KNOWLEDGE section below — never invent facts, never give procedural guesses."
        : "No knowledge-base entry matched this question — answer from your own general support knowledge, plainly and safely; never invent account-specific facts (orders, payments, balances, credentials).",
      "If you cannot answer, OR the user explicitly asks for a human operator/support agent, OR the issue is account-specific (personal data, billing disputes, complaints, access problems), respond with exactly " +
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

  // While the assistant composes an answer (retrieval + LLM round-trip can
  // take seconds), broadcast the standard typing signal for the synthetic
  // ai-assistant user. The customer's chat window renders it through the
  // existing "typing…" indicator — no special AI UI. Stop is emitted in a
  // finally so the indicator never sticks after a hand-off or a failure.
  function emitAiTyping(chatId, aiUser, isTyping) {
    if (typeof emitChatEvent !== "function") return;
    try {
      emitChatEvent(chatId, {
        type: "chat_typing",
        chatId,
        username: aiUser.username,
        nickname: aiUser.nickname || aiUser.username,
        isTyping: Boolean(isTyping),
        createdAt: new Date().toISOString(),
      });
    } catch {
      // typing signals are best-effort
    }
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

  // ── Hand-off to the assigned human operator ─────────────────────────────
  //
  // The operator is ALREADY assigned (fair routing ran at ticket creation)
  // and is already a chat member watching the thread. Hand-off therefore
  // means: end the AI session (ai_active → 0), announce it in-thread as a
  // NORMAL assistant message (no referral banner — the ticket was never
  // "referred": the operator owned it from the first message), and ping
  // the operator exactly like any other new message in one of their chats
  // (unread badge + push). The customer keeps their counterpart — no group
  // conversion, no re-routing.
  //
  // Only fallback: if the assigned operator account no longer exists
  // (deleted mid-conversation), fair routing picks a replacement.
  async function escalateToOperator(chatId, { source } = {}) {
    const state = await getAiState(chatId);
    const ticket = state.ticket;
    if (!ticket) {
      return { escalated: false, reason: "not_a_ticket" };
    }
    if (String(ticket.status || "").toLowerCase() === "closed") {
      return { escalated: false, reason: "ticket_closed" };
    }
    if (!state.active) {
      return {
        escalated: false,
        reason: "already_human",
        operator: await awaitMaybe(findUserById(ticket.operatorId)),
      };
    }

    // Deactivate FIRST — one hand-off even under concurrent triggers.
    await awaitMaybe(setTicketAiStateByChatId(chatId, false));

    const aiUser = await ensureAiUser();

    // Resolve the operator who receives the ticket. Normally this is the
    // operator fair routing assigned at creation; fall back to routing
    // only if that account vanished.
    let operator = await awaitMaybe(findUserById(ticket.operatorId));
    if (
      !operator ||
      String(operator.role || "").toLowerCase() === AI_ROLE
    ) {
      const department = await awaitMaybe(getDepartmentById(ticket.departmentId));
      operator = await awaitMaybe(pickOperatorForDepartment(ticket.departmentId));
      if (operator) {
        await awaitMaybe(setTicketOperatorByChatId(chatId, operator.id));
      } else {
        err(
          `ticket ${chatId}: no operator available at hand-off (${source || "auto"}) — messages stay in the thread`,
        );
      }
    }

    if (operator) {
      // In-thread handoff note: a NORMAL assistant message (not the
      // [[system:referred]] banner). The operator owned the ticket from the
      // first message — there is no "referral" here, so announcing one
      // confused customers. A regular message also keeps the unread badge
      // and push semantics of any other chat message, which is exactly the
      // notification contract the operator relies on.
      const referralName = operator.nickname || operator.username;
      const handoffNote =
        `گفت‌وگوی شما اکنون به همکار ما «${referralName}» سپرده شد؛ به‌زودی پاسخ خود را دریافت می‌کنید.\n—\n` +
        `Your conversation is now with our colleague "${referralName}" — they will reply to you shortly.`;
      const messageId = await awaitMaybe(
        postAiMessage(chatId, aiUser, handoffNote),
      );
      // The operator is notified exactly like before: unread message in
      // their chat page + chat-list ping + push.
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
                body: "An AI-assisted ticket was handed over to you",
                data: { chatId },
              }),
            );
          } catch {
            // push is best-effort
          }
        })();
      }
    } else {
      // No operator at all: still flip the list so the customer sees the
      // session ended, but nothing to announce to.
      await awaitMaybe(
        emitChatEvent(chatId, { type: "chat_list_changed", chatId }),
      );
      // Never leave the customer hanging: say the thread is waiting for a
      // human instead of going silent.
      try {
        const messageId = await awaitMaybe(
          postAiMessage(
            chatId,
            aiUser,
            "در حال حاضر اپراتوری در دسترس نیست؛ پیام شما در تیکت ثبت شده و به‌محض حضور اپراتور بررسی می‌شود.\n—\nNo operator is available right now; your message is recorded in the ticket and will be reviewed as soon as an operator is available.",
          ),
        );
        void messageId;
      } catch {
        // best-effort
      }
    }

    try {
      const auditResult = writeAdminAuditLog?.({
        actorUserId: aiUser.id,
        actorUsername: aiUser.username,
        action: "ticket.ai_escalate",
        targetType: "chat",
        targetLabel: String(chatId),
        details: {
          chatId,
          source: source || "auto",
          operator: operator ? operator.username : null,
        },
      });
      if (auditResult && typeof auditResult.catch === "function") auditResult.catch(() => {});
    } catch {
      // audit is best-effort
    }

    info(
      `ticket ${chatId} handed to ${operator ? operator.username : "(no operator)"} (${source || "auto"})`,
    );
    return {
      escalated: true,
      operator: operator
        ? { id: operator.id, username: operator.username, nickname: operator.nickname }
        : null,
      ticket: { status: ticket.status || "open", operatorId: ticket.operatorId },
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
    // Below-threshold / empty knowledge no longer escalates by itself — the
    // question goes to the model WITHOUT the knowledge context; only the
    // model's own [[ESCALATE]] judgment reports an escalation here.
    const hits = Array.isArray(retrieval.hits) ? retrieval.hits : [];
    const systemContent = hits.length
      ? `${buildSystemPrompt(cfg)}\n\nSUPPORT KNOWLEDGE:\n${hits
          .map((h, i) => `[[${i + 1}]] (score ${h.score.toFixed(3)}) ${h.text}`)
          .join("\n\n")}`
      : buildSystemPrompt(cfg, { hasKnowledge: false });
    const reply = await chatCompletion(
      [
        { role: "system", content: systemContent },
        { role: "user", content: String(question) },
      ],
      cfg,
    );
    const escalated = reply.startsWith(ESCALATE_MARKER);
    return {
      escalated,
      reply: escalated ? reply.replace(ESCALATE_MARKER, "").trim() : reply,
      sources: hits.map((h) => ({
        kind: h.row.kind,
        title: h.row.title || null,
        question: h.row.question || null,
        score: Number(h.score.toFixed(4)),
      })),
      bestScore: retrieval.bestScore ?? 0,
      latencyMs: Date.now() - startedAt,
      reason: escalated ? "model_escalated" : hits.length ? "answered" : "answered_general",
    };
  }

  /**
   * The assistant lives ONLY in the ticket window (the DM-shaped support
   * thread). A REFERRED ticket is a support GROUP — the assistant must never
   * speak there. Belt-and-braces on top of the refer route's stopAiSession:
   * even if a session somehow survived the referral, both entry points
   * refuse to answer inside the group shape.
   */
  async function isReferredGroup(chatId) {
    if (typeof findChatById !== "function") return false;
    const chat = await awaitMaybe(findChatById(chatId));
    return Boolean(
      chat &&
        String(chat.type || "").toLowerCase() === "group" &&
        String(chat.channel || "").toLowerCase() === "support",
    );
  }

  /**
   * Begin (or restart) an AI session on a ticket: flip ai_active on, reset
   * the per-session reply counter, and post the welcome message. The
   * welcome NEVER consumes AI tokens — it is posted straight from the
   * configuration with no LLM call — and it never counts against the
   * quota, which only counts real answers (tickets.ai_replies).
   */
  async function startAiSession({ chatId, postWelcome = true } = {}) {
    try {
      const cfg = await loadConfig();
      if (!cfg.enabled) return { started: false, reason: "disabled" };
      const ticket = await awaitMaybe(getTicketByChatId(chatId));
      if (!ticket) return { started: false, reason: "not_a_ticket" };
      if (String(ticket.status || "").toLowerCase() === "closed") {
        return { started: false, reason: "ticket_closed" };
      }
      if (!isConfigured(cfg)) {
        // Enabled but not configured: NEVER start a session — no welcome,
        // no "request human support" button — otherwise the customer sees
        // the button vanish and a hand-off note the moment they write
        // (field-reported). The ticket stays a classic operator-handled one.
        return { started: false, reason: "unconfigured" };
      }
      if (await isReferredGroup(chatId)) {
        // A referred (group-shaped) ticket never re-opens an AI session —
        // the assistant is not a member of the referral group.
        await awaitMaybe(setTicketAiStateByChatId(chatId, false));
        return { started: false, reason: "referred_group" };
      }
      await awaitMaybe(setTicketAiStateByChatId(chatId, true));
      const aiUser = await ensureAiUser();
      if (postWelcome && cfg.welcomeMessage && cfg.welcomeMessage.trim()) {
        await postAiMessage(chatId, aiUser, cfg.welcomeMessage.trim());
      }
      info(`ticket ${chatId}: AI session started`);
      return { started: true, reason: "started" };
    } catch (e) {
      err("startAiSession failed", e?.message || e);
      return { started: false, reason: "error", error: e?.message || String(e) };
    }
  }

  /** End the AI session without any announcement (operator replied, referral, close). */
  async function stopAiSession(chatId) {
    try {
      await awaitMaybe(setTicketAiStateByChatId(chatId, false));
      return { stopped: true };
    } catch (e) {
      err("stopAiSession failed", e?.message || e);
      return { stopped: false, reason: "error" };
    }
  }

  /**
   * Hook called by the message entry point AFTER a STAFF message is
   * persisted and broadcast. A human reply in the thread IS the handover:
   * the operator took the mic, so the assistant steps down immediately.
   * Never throws into the caller.
   */
  async function onStaffMessage({ chatId, user }) {
    try {
      const cfg = await loadConfig();
      if (!cfg.enabled) return { deactivated: false, reason: "disabled" };
      const senderRole = String(user?.role || "").toLowerCase();
      // Only human staff replies take over; the assistant never talks to
      // itself, and customer messages go through onCustomerMessage.
      if (!senderRole || senderRole === AI_ROLE || senderRole === "user") {
        return { deactivated: false, reason: "sender_not_staff" };
      }
      const state = await getAiState(chatId);
      if (!state.active) return { deactivated: false, reason: "not_ai_active" };
      if (String(state.ticket?.status || "").toLowerCase() === "closed") {
        await awaitMaybe(setTicketAiStateByChatId(chatId, false));
        return { deactivated: true, reason: "ticket_closed" };
      }
      await awaitMaybe(setTicketAiStateByChatId(chatId, false));
      info(`ticket ${chatId}: operator ${user?.username} replied — AI session ended`);
      return { deactivated: true, reason: "operator_replied" };
    } catch (e) {
      err("onStaffMessage failed", e?.message || e);
      return { deactivated: false, reason: "error", error: e?.message || String(e) };
    }
  }

  /**
   * The single hook called by BOTH message entry points after a CUSTOMER
   * message is persisted and broadcast. `startSession` is passed by the
   * support-request route when this message created the ticket or reopened
   * a closed one — the flow then repeats from the welcome message.
   * Never throws into the caller: every failure degrades to either a
   * hand-off to the assigned operator or silence (the customer can always
   * press "request human support").
   */
  async function onCustomerMessage({ chatId, user, text, startSession = false }) {
    try {
      const cfg = await loadConfig();
      if (!cfg.enabled) return { handled: false, reason: "disabled" };

      const state = await getAiState(chatId);
      if (!state.ticket) return { handled: false, reason: "not_a_ticket" };
      if (String(state.ticket?.status || "").toLowerCase() === "closed") {
        return { handled: false, reason: "ticket_closed" };
      }
      if (await isReferredGroup(chatId)) {
        // Referred group: the customer talks to the staff directly — the
        // assistant never answers here, and a stale session is shut down.
        if (state.active) await awaitMaybe(setTicketAiStateByChatId(chatId, false));
        return { handled: false, reason: "referred_group" };
      }
      // Only plain customers drive the assistant; staff messages never do.
      const senderRole = String(user?.role || "").toLowerCase();
      if (senderRole === AI_ROLE || senderRole === "owner" || senderRole === "operator") {
        return { handled: false, reason: "sender_not_customer" };
      }
      // A fresh session requires a usable provider: an enabled-but-
      // unconfigured deployment must not wave the AI button around and then
      // hand off on the customer's very first message. Without a provider
      // the ticket simply stays a classic operator-handled one.
      if (startSession && !isConfigured(cfg)) {
        return { handled: false, reason: "unconfigured" };
      }
      if (!state.active && !startSession) {
        return { handled: false, reason: "not_ai_active" };
      }

      const aiUser = await ensureAiUser();

      if (startSession) {
        await awaitMaybe(setTicketAiStateByChatId(chatId, true));
        // Token-free welcome: posted from config, no LLM call, no quota.
        if (cfg.welcomeMessage && cfg.welcomeMessage.trim()) {
          await postAiMessage(chatId, aiUser, cfg.welcomeMessage.trim());
        }
      }

      // Quota: after N AI answers in this session the operator takes over.
      const quota = Number(cfg.maxAiMessages || 0);
      // A fresh session just reset the counter — its quota starts at zero
      // regardless of what any previous session consumed.
      const used = startSession ? 0 : Number(state.ticket.aiReplies || 0);
      if (quota > 0 && used >= quota) {
        await postAiMessage(
          chatId,
          aiUser,
          "شما به سقف گفت‌وگو با دستیار هوشمند رسیده‌اید؛ درخواست شما به اپراتور انسانی ارجاع می‌شود.\n—\nYou have reached the AI assistant conversation limit; your request is being transferred to your operator.",
        );
        const handoff = await escalateToOperator(chatId, { source: "quota" });
        return { handled: true, escalated: handoff.escalated, reason: "quota_reached" };
      }

      const question = String(text || "").slice(0, 4000);
      if (!question.trim()) return { handled: true, reason: "empty_text" };

      if (!isConfigured(cfg)) {
        // Half-configured deployment: never leave the customer hanging.
        const handoff = await escalateToOperator(chatId, { source: "unconfigured" });
        return { handled: true, escalated: handoff.escalated, reason: "unconfigured" };
      }

      // From here on the customer waits on the assistant: signal typing for
      // the whole retrieval + LLM round-trip, and always signal stop when
      // the attempt ends (answer posted, hand-off announced, or failure) so
      // the indicator never sticks.
      emitAiTyping(chatId, aiUser, true);
      try {
        // CRAG-lite retrieval: below-threshold (or empty) knowledge does NOT
        // escalate anymore — the question still goes to the model, just
        // WITHOUT the SUPPORT KNOWLEDGE section. Only the model's own
        // judgment ([[ESCALATE]]) or a provider failure hands the ticket
        // off, so a configured assistant actually answers the first message
        // (field report: the button vanished and a "referred" note appeared
        // the moment the customer wrote).
        let retrieval;
        try {
          retrieval = await retrieve(question, cfg);
        } catch (e) {
          err("retrieval failed — answering without knowledge context", e?.message || e);
          retrieval = { hits: [], emptyKnowledgeBase: false, bestScore: 0, error: true };
        }

        const hits =
          !retrieval.error && Array.isArray(retrieval.hits) ? retrieval.hits : [];

        let reply = null;
        let usedModel = false;
        try {
          const history = await buildHistory(chatId, aiUser.id);
          const systemContent = hits.length
            ? `${buildSystemPrompt(cfg)}\n\nSUPPORT KNOWLEDGE:\n${hits
                .map((h, i) => `[[${i + 1}]] ${h.text}`)
                .join("\n\n")}`
            : buildSystemPrompt(cfg, { hasKnowledge: false });
          reply = await chatCompletion(
            [
              { role: "system", content: systemContent },
              ...history,
              { role: "user", content: question },
            ],
            cfg,
          );
          usedModel = true;
        } catch (e) {
          err("LLM call failed — handing off", e?.message || e);
        }

        const escalatedReply = usedModel && reply && reply.startsWith(ESCALATE_MARKER);
        if (escalatedReply) {
          reply = reply.replace(ESCALATE_MARKER, "").trim();
        }

        if (usedModel && reply && !escalatedReply) {
          await postAiMessage(chatId, aiUser, reply);
          await awaitMaybe(incrementTicketAiReplies(chatId));
          return {
            handled: true,
            escalated: false,
            reason: hits.length ? "answered" : "answered_general",
          };
        }

        if (usedModel && escalatedReply && reply) {
          await postAiMessage(chatId, aiUser, reply);
        }
        const handoff = await escalateToOperator(chatId, {
          source: escalatedReply ? "model" : "no_answer",
        });
        return {
          handled: true,
          escalated: handoff.escalated,
          operatorAvailable: handoff.operator ? true : false,
          reason: escalatedReply ? "model_escalated" : "no_answer",
        };
      } finally {
        emitAiTyping(chatId, aiUser, false);
      }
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
    // Only a USABLE provider (enabled AND fully configured) may claim new
    // tickets — an enabled-but-unconfigured assistant would greet the
    // customer and then hand off on their first message.
    const cfg = await loadConfig();
    return Boolean(cfg.enabled && isConfigured(cfg));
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
    // AI identity + session state
    ensureAiUser,
    getAiState,
    startAiSession,
    stopAiSession,
    // knowledge
    listKnowledge,
    ingestFile,
    ingestQaPair,
    deleteKnowledge,
    clearKnowledge,
    knowledgeStats,
    // pipeline
    onCustomerMessage,
    onStaffMessage,
    dryRun,
    escalateToOperator,
    shouldHandleNewTickets,
  };
}

export { isConfigured as isTicketAiConfigured, CONFIG_KEYS as TICKET_AI_CONFIG_KEYS };
