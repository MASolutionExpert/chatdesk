import { useCallback, useEffect, useRef, useState } from "react";
import {
  CircleCheck,
  CloseCircle,
  LoaderCircle,
  Pencil,
  Plus,
  Refresh,
  Send,
  Sparkles,
  Trash,
  Upload,
  Zap,
} from "../../icons/lucide.js";
import {
  api,
  btnDanger,
  btnPrimary,
  btnSecondary,
  cardCls,
  inputCls,
  inputSmCls,
  labelCls,
} from "./adminShared.js";
import { useI18n } from "../../i18n/index.js";
import ConfirmModal from "../modals/ConfirmModal.jsx";

/**
 * AiTab — owner-only configuration surface for the ticket AI assistant
 * (the minimal RAG layer that answers customers FIRST inside a support
 * ticket, while the fairly-routed operator watches the thread and can take
 * over at any moment). Self-fetching: the config/knowledge payloads are
 * small and change only from this tab, so they stay out of the shared
 * admin cache.
 *
 * Sections: status/enable, assistant behavior (welcome message + limits),
 * BYOK provider (base URL, API key, chat model) with a
 * REAL staged connection tester, a live pipeline test box, and the
 * knowledge base (Q&A pairs + text file ingestion) — every entry viewable,
 * editable and deletable, with a one-click embeddings rebuild when the
 * embedder changes.
 */

function Toggle({ checked, onChange, disabled = false }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition ${
        disabled ? "cursor-not-allowed opacity-40" : "cursor-pointer"
      } ${
        checked
          ? "justify-end bg-emerald-500"
          : "justify-start bg-slate-300 dark:bg-slate-700"
      }`}
    >
      <span className="inline-block h-5 w-5 rounded-full bg-white shadow-sm transition" />
    </button>
  );
}

function Section({ icon, title, subtitle, children }) {
  return (
    <section className={`${cardCls} p-4 sm:p-6`} aria-label={title}>
      <div className="mb-4 flex items-start gap-3">
        {icon ? <span className="mt-0.5 text-emerald-600 dark:text-emerald-400">{icon}</span> : null}
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">{title}</h3>
          {subtitle ? (
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>
          ) : null}
        </div>
      </div>
      {children}
    </section>
  );
}

// Badge color for a turn's final reason: green = the assistant produced or
// started something, amber/orange = it consciously declined (miss, quota,
// escalation), rose = an error, slate = a neutral gate skip.
const TURN_REASON_GOOD = new Set(["answered", "answered_recovered", "started"]);
const TURN_REASON_WARN = new Set([
  "answered_general",
  "kb_miss",
  "kb_miss_streak",
  "model_escalated",
  "no_answer",
  "quota_reached",
  "daily_limit_reached",
]);
function turnReasonBadgeCls(reason) {
  if (TURN_REASON_GOOD.has(reason)) {
    return "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300";
  }
  if (TURN_REASON_WARN.has(reason)) {
    return "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300";
  }
  if (reason === "error") {
    return "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300";
  }
  return "bg-slate-200 text-slate-600 dark:bg-white/10 dark:text-slate-300";
}

export default function AiTab() {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState({ msg: "", type: "ok" });
  const toastRef = useRef(null);

  const [config, setConfig] = useState(null); // editable mirror
  const [meta, setMeta] = useState({ hasApiKey: false, apiKeyHint: "", providerReady: false });
  const [stats, setStats] = useState({
    qaCount: 0,
    docCount: 0,
    dimensions: null,
    embedder: null,
    staleRows: 0,
  });

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [knowledge, setKnowledge] = useState([]);
  const [qaQuestion, setQaQuestion] = useState("");
  const [qaAnswer, setQaAnswer] = useState("");
  // Review S7: department scope for new knowledge. "" = GLOBAL (every
  // ticket); otherwise the entry is retrievable only for that department's
  // tickets. The selectors hide entirely when no departments exist.
  const [qaDepartment, setQaDepartment] = useState("");
  const [fileDepartment, setFileDepartment] = useState("");
  const [testDepartment, setTestDepartment] = useState("");
  const [departments, setDepartments] = useState([]);
  const [ingesting, setIngesting] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [testQuestion, setTestQuestion] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  // Provider connection tester (staged checks: connection → auth → chat
  // model; the embedding check reports the built-in local embedder).
  // Runs against the values currently in the form.
  const [testingProvider, setTestingProvider] = useState(false);
  const [providerTest, setProviderTest] = useState(null);
  // Knowledge edit modal: holds the FULL row fetched from the server.
  const [editing, setEditing] = useState(null);
  const [editDraft, setEditDraft] = useState({ question: "", answer: "", content: "", departmentId: "" });
  const [editLoading, setEditLoading] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  // Recent assistant activity (turn diagnostics): the final reason of every
  // real customer turn / session start — the WHY-log for "the panel test
  // answers but real tickets stay silent" deployments.
  const [turns, setTurns] = useState([]);
  const [turnsLoading, setTurnsLoading] = useState(false);
  const fileInputRef = useRef(null);

  const flash = useCallback((msg, type = "ok") => {
    if (toastRef.current) clearTimeout(toastRef.current);
    setToast({ msg, type });
    toastRef.current = setTimeout(() => setToast({ msg: "", type: "ok" }), 4000);
  }, []);

  // translate() returns the KEY itself when the dictionary has no entry —
  // use that as the unknown-reason fallback instead of showing the raw path.
  const turnReasonLabel = (reason) => {
    const key = `admin.ai.turnReason.${reason || "error"}`;
    const label = t(key);
    return label === key ? String(reason || "—") : label;
  };

  const applyPayload = useCallback((payload) => {
    if (!payload) return;
    const { config: cfg, stats: st, ...rest } = payload;
    if (cfg) setConfig(cfg);
    if (st) setStats((prev) => ({ ...prev, ...st }));
    if (payload.items) setKnowledge(payload.items);
    // The server's masked config carries hasApiKey/apiKeyHint/providerReady
    // at the config level; the flattened GET payload (legacy shape) carries
    // them at the top level — accept both.
    const metaSource = cfg || rest;
    if (metaSource && typeof metaSource.hasApiKey === "boolean") {
      setMeta({
        hasApiKey: metaSource.hasApiKey,
        apiKeyHint: metaSource.apiKeyHint || "",
        providerReady: Boolean(metaSource.providerReady),
      });
    }
  }, []);

  const fetchConfig = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await api.get("/api/admin/ticket-ai");
      applyPayload({ config: data.config, stats: data.stats });
    } catch (e) {
      setError(e?.message || t("admin.ai.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [applyPayload, t]);

  const fetchKnowledge = useCallback(async () => {
    try {
      const data = await api.get("/api/admin/ticket-ai/knowledge");
      setKnowledge(data.items || []);
      if (data.stats) setStats((prev) => ({ ...prev, ...data.stats }));
    } catch {
      // the config fetch already surfaced connection problems
    }
  }, []);

  const fetchTurns = useCallback(async () => {
    setTurnsLoading(true);
    try {
      const data = await api.get("/api/admin/ticket-ai/turns");
      setTurns(Array.isArray(data?.turns) ? data.turns : []);
    } catch {
      // diagnostics are best-effort — the config fetch surfaces real errors
    } finally {
      setTurnsLoading(false);
    }
  }, []);

  // Review S7: the department list for the knowledge-scope selectors.
  // Best-effort: no departments (or a failed load) simply hides the scope
  // selectors and every entry stays global.
  const fetchDepartments = useCallback(async () => {
    try {
      const data = await api.get("/api/departments");
      setDepartments(Array.isArray(data?.departments) ? data.departments : []);
    } catch {
      setDepartments([]);
    }
  }, []);

  useEffect(() => {
    fetchConfig();
    fetchKnowledge();
    fetchTurns();
    fetchDepartments();
    return () => {
      if (toastRef.current) clearTimeout(toastRef.current);
    };
  }, [fetchConfig, fetchKnowledge, fetchTurns, fetchDepartments]);

  const patchConfig = (key, value) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
  };

  // Number fields store `e.target.value` strings. A CLEARED field must
  // mean "unchanged" — `Number("")` is 0, and 0 means unlimited quota /
  // disabled gate / everything-passes threshold (field review: clearing a
  // number input silently disarmed the quota). Returns undefined so the
  // key is omitted from the patch and the server keeps the stored value.
  const numOrOmit = (value) => {
    if (value === "" || value === null || value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };

  // Per-section save (field review: every Save button used to send the
  // WHOLE editable mirror, so flipping the enable toggle silently committed
  // half-typed edits in other sections). Each section passes its own keys;
  // empty number fields are omitted rather than coerced to 0.
  const BEHAVIOR_KEYS = [
    "welcomeMessage",
    "maxAiMessages",
    "dailyAiLimit",
    "dailyLimitTimezone",
    "systemPrompt",
    "smallTalkEnabled",
    "kbMissMessage",
  ];
  const PROVIDER_KEYS = [
    "apiBaseUrl",
    "chatModel",
    "similarityThreshold",
    "semanticRetrievalEnabled",
    // Review N15: the owner can turn the CRAG corrective loop off — the
    // server allow-list accepted it, the panel had no switch.
    "cragEnabled",
    "relevanceFloor",
    "contextRows",
  ];
  const NUMBER_KEYS = new Set(["maxAiMessages", "dailyAiLimit", "similarityThreshold", "contextRows", "relevanceFloor"]);

  const saveConfig = useCallback(
    async (extraPatch, sectionKeys = null) => {
      if (!config) return;
      setSaving(true);
      try {
        const patch = {};
        const sourceKeys = sectionKeys
          ? sectionKeys.filter((k) => !NUMBER_KEYS.has(k))
          : BEHAVIOR_KEYS.filter((k) => !NUMBER_KEYS.has(k));
        for (const key of sourceKeys) {
          const value = config[key];
          if (value !== undefined) patch[key] = value;
        }
        const numberKeys = sectionKeys
          ? sectionKeys.filter((k) => NUMBER_KEYS.has(k))
          : BEHAVIOR_KEYS.filter((k) => NUMBER_KEYS.has(k));
        for (const key of numberKeys) {
          const n = numOrOmit(config[key]);
          if (n !== undefined) patch[key] = n;
        }
        // Behavior-section defaults keep the form self-consistent when a
        // full save is requested.
        if (!sectionKeys) {
          patch.enabled = Boolean(config.enabled);
        }
        Object.assign(patch, extraPatch);
        // api.put returns the raw Response (only api.get parses JSON), so
        // the body must be unwrapped AND the HTTP status checked — a failed
        // save used to show the green toast and leave stale values on
        // screen (field review).
        const data = await parseJsonResponse(
          await api.put("/api/admin/ticket-ai", patch),
          t("admin.ai.saveFailed"),
        );
        applyPayload({ config: data.config, stats: data.stats });
        setApiKeyDraft("");
        flash(t("admin.ai.saveOk"));
      } catch (e) {
        flash(e?.message || t("admin.ai.saveFailed"), "error");
      } finally {
        setSaving(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [applyPayload, config, flash, t],
  );

  const toggleEnabled = (next) => {
    patchConfig("enabled", next);
    // Only the toggle's own key: committing half-typed edits in other
    // sections alongside the flip was an invisible side effect (field
    // review).
    saveConfig({ enabled: next }, ["__none__"]);
  };

  // `api.post` returns the raw fetch Response (only api.get parses JSON),
  // so every handler that READS the body must unwrap it explicitly — the
  // pipeline-test box used to show a generic green badge because its result
  // was never parsed (field-reported: “هرچی می‌زنی سبز نشون می‌ده”).
  const parseJsonResponse = async (res, fallbackMessage) => {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || fallbackMessage);
    return data;
  };

  const runProviderTest = async () => {
    setTestingProvider(true);
    setProviderTest(null);
    try {
      const res = await api.post("/api/admin/ticket-ai/test-provider", {
        apiBaseUrl: config?.apiBaseUrl || "",
        apiKey: apiKeyDraft.trim() || undefined,
        chatModel: config?.chatModel || "",
      });
      const data = await parseJsonResponse(res, t("admin.ai.providerTestFail"));
      setProviderTest(data);
      if (data.allOk) flash(t("admin.ai.providerTestOk"));
      else flash(t("admin.ai.providerTestFail"), "error");
    } catch (e) {
      flash(e?.message || t("admin.ai.providerTestFail"), "error");
    } finally {
      setTestingProvider(false);
    }
  };

  // ── Knowledge edit ──────────────────────────────────────────────────────
  const openEdit = async (item) => {
    setEditing(item); // open the modal immediately with the preview we have
    setEditLoading(true);
    try {
      const data = await api.get(
        `/api/admin/ticket-ai/knowledge/${encodeURIComponent(item.id)}`,
      );
      setEditing(data.item || item);
      setEditDraft({
        question: data.item?.question ?? "",
        answer: data.item?.answer ?? "",
        content: data.item?.content ?? "",
        departmentId:
          data.item?.departmentId != null ? String(data.item.departmentId) : "",
      });
    } catch {
      // fall back to editing from the (truncated) preview fields
      setEditDraft({
        question: item.question ?? "",
        answer: item.answerPreview ?? "",
        content: item.contentPreview ?? "",
        departmentId: item.departmentId != null ? String(item.departmentId) : "",
      });
      flash(t("admin.ai.editFullLoadFailed"), "error");
    } finally {
      setEditLoading(false);
    }
  };

  const saveEdit = async () => {
    if (!editing) return;
    if (editing.kind === "qa" && (!editDraft.question.trim() || !editDraft.answer.trim())) {
      flash(t("admin.ai.qaRequired"), "error");
      return;
    }
    if (editing.kind !== "qa" && !editDraft.content.trim()) {
      flash(t("admin.ai.editContentRequired"), "error");
      return;
    }
    setSavingEdit(true);
    try {
      // Review S7: departmentId is always part of the PUT payload (null =
      // back to global) — the modal select is the single source of truth.
      const departmentPatch = {
        departmentId:
          editDraft.departmentId === "" ? null : Number(editDraft.departmentId),
      };
      const body =
        editing.kind === "qa"
          ? {
              question: editDraft.question.trim(),
              answer: editDraft.answer.trim(),
              ...departmentPatch,
            }
          : { content: editDraft.content, ...departmentPatch };
      const res = await api.put(
        `/api/admin/ticket-ai/knowledge/${encodeURIComponent(editing.id)}`,
        body,
      );
      const data = await parseJsonResponse(res, t("admin.ai.editFailed"));
      setEditing(null);
      await fetchKnowledge();
      if (data?.item?.embedder) {
        setStats((prev) => ({ ...prev, embedder: data.item.embedder }));
      }
      flash(t("admin.ai.editSaved"));
    } catch (e) {
      flash(e?.message || t("admin.ai.editFailed"), "error");
    } finally {
      setSavingEdit(false);
    }
  };

  const rebuildEmbeddings = async () => {
    setRebuilding(true);
    try {
      const res = await api.post("/api/admin/ticket-ai/rebuild-embeddings");
      const data = await parseJsonResponse(res, t("admin.ai.rebuildFailed"));
      await fetchKnowledge();
      flash(t("admin.ai.rebuilt", { count: data?.updated ?? 0 }));
    } catch (e) {
      flash(e?.message || t("admin.ai.rebuildFailed"), "error");
    } finally {
      setRebuilding(false);
    }
  };

  const addQaPair = async () => {
    if (!qaQuestion.trim() || !qaAnswer.trim()) {
      flash(t("admin.ai.qaRequired"), "error");
      return;
    }
    setIngesting(true);
    try {
      await api.post("/api/admin/ticket-ai/knowledge/qa", {
        question: qaQuestion.trim(),
        answer: qaAnswer.trim(),
        departmentId: qaDepartment === "" ? null : Number(qaDepartment),
      });
      setQaQuestion("");
      setQaAnswer("");
      await fetchKnowledge();
      flash(t("admin.ai.qaAdded"));
    } catch (e) {
      flash(e?.message || t("admin.ai.ingestFailed"), "error");
    } finally {
      setIngesting(false);
    }
  };

  const ingestFile = async (file) => {
    if (!file) return;
    setIngesting(true);
    try {
      const form = new FormData();
      form.append("file", file);
      if (fileDepartment !== "") form.append("departmentId", fileDepartment);
      const res = await fetch("/api/admin/ticket-ai/knowledge/file", {
        method: "POST",
        body: form,
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || t("admin.ai.ingestFailed"));
      await fetchKnowledge();
      flash(
        t("admin.ai.ingested", { count: data?.inserted ?? 0 }),
      );
    } catch (e) {
      flash(e?.message || t("admin.ai.ingestFailed"), "error");
    } finally {
      setIngesting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const deleteKnowledgeItem = async (item) => {
    setDeleteTarget(null);
    try {
      await api.delete(`/api/admin/ticket-ai/knowledge/${encodeURIComponent(item.id)}`);
      await fetchKnowledge();
      flash(t("admin.ai.deleted"));
    } catch (e) {
      flash(e?.message || t("admin.ai.deleteFailed"), "error");
    }
  };

  const clearKnowledge = async () => {
    setClearOpen(false);
    try {
      await api.delete("/api/admin/ticket-ai/knowledge");
      await fetchKnowledge();
      flash(t("admin.ai.cleared"));
    } catch (e) {
      flash(e?.message || t("admin.ai.deleteFailed"), "error");
    }
  };

  const runTest = async () => {
    if (!testQuestion.trim()) {
      flash(t("admin.ai.testQuestionRequired"), "error");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.post("/api/admin/ticket-ai/test", {
        question: testQuestion.trim(),
        departmentId: testDepartment === "" ? null : Number(testDepartment),
      });
      const data = await parseJsonResponse(res, t("admin.ai.testFailed"));
      setTestResult(data);
    } catch (e) {
      flash(e?.message || t("admin.ai.testFailed"), "error");
    } finally {
      setTesting(false);
    }
  };

  if (loading && !config) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500 dark:text-slate-400">
        <LoaderCircle size={18} className="animate-spin" aria-hidden="true" />
        {t("admin.ai.loading")}
      </div>
    );
  }

  if (error && !config) {
    return (
      <div className={`${cardCls} p-6 text-sm text-rose-600 dark:text-rose-300`} role="alert">
        {error}
      </div>
    );
  }

  const enabled = Boolean(config?.enabled);
  const dirAuto = (value) => ({ dir: /[\u0600-\u06FF]/.test(String(value || "")) ? "rtl" : "ltr" });
  // Review S7: department scope. Shared select body for the ingest forms,
  // the edit modal and the pipeline test; hidden entirely when the
  // deployment has no departments (then every entry is global, as before).
  const departmentNameOf = (id) => {
    const dep = departments.find((d) => String(d.id) === String(id));
    return dep?.name || `#${id}`;
  };
  const renderDepartmentSelect = (id, value, onChange) => (
    <div>
      <label className={labelCls} htmlFor={id}>
        {t("admin.ai.departmentLabel")}
      </label>
      <select
        id={id}
        className={`${inputSmCls} mt-1.5`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{t("admin.ai.departmentGlobal")}</option>
        {departments.map((d) => (
          <option key={d.id} value={String(d.id)}>
            {d.name}
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
        {t("admin.ai.departmentHint")}
      </p>
    </div>
  );
  const providerTestCheckLabel = {
    connection: t("admin.ai.checkConnection"),
    auth: t("admin.ai.checkAuth"),
    chat_model: t("admin.ai.checkChatModel"),
    embedding_model: t("admin.ai.checkEmbeddingModel"),
  };
  // Honest badges: "answered" is green ONLY when a knowledge row cleared
  // the lexical gate. answered_recovered (the model read the nearest
  // entries and judged them by meaning), answered_general (the model
  // improvised from its own knowledge) and kb_miss (the knowledge base has
  // no answer) are orange — none of them cleared the retrieval gate.
  const testBadge =
    testResult?.escalated ||
    testResult?.reason === "answered_general" ||
    testResult?.reason === "answered_recovered" ||
    testResult?.reason === "kb_miss"
      ? "orange"
      : "green";

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 pb-10">
      {/* Toast */}
      {toast.msg ? (
        <div
          role="status"
          className={`fixed inset-x-0 bottom-6 z-50 mx-auto w-fit max-w-[90vw] rounded-full px-4 py-2 text-xs font-semibold shadow-lg ${
            toast.type === "error"
              ? "bg-rose-500 text-white"
              : "bg-emerald-500 text-white"
          }`}
        >
          {toast.msg}
        </div>
      ) : null}

      {/* Status / enable */}
      <Section
        icon={<Sparkles size={18} aria-hidden="true" />}
        title={t("admin.ai.title")}
        subtitle={t("admin.ai.subtitle")}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              {enabled ? t("admin.ai.stateOn") : t("admin.ai.stateOff")}
            </p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {meta.providerReady
                ? t("admin.ai.providerReady")
                : t("admin.ai.providerIncomplete")}
            </p>
          </div>
          <Toggle checked={enabled} onChange={toggleEnabled} disabled={saving} />
        </div>
      </Section>

      {/* Behavior */}
      <Section title={t("admin.ai.behaviorTitle")} subtitle={t("admin.ai.behaviorSubtitle")}>
        <div className="flex flex-col gap-4">
          <div>
            <label className={labelCls} htmlFor="ai-welcome">
              {t("admin.ai.welcomeLabel")}
            </label>
            <textarea
              id="ai-welcome"
              className={`${inputCls} mt-1.5 min-h-20`}
              value={config?.welcomeMessage ?? ""}
              onChange={(e) => patchConfig("welcomeMessage", e.target.value)}
              dir="auto"
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.welcomeHint")}
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="ai-max-messages">
                {t("admin.ai.maxMessagesLabel")}
              </label>
              <input
                id="ai-max-messages"
                type="number"
                min={0}
                max={100}
                className={`${inputCls} mt-1.5`}
                value={config?.maxAiMessages ?? 5}
                onChange={(e) => patchConfig("maxAiMessages", e.target.value)}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.maxMessagesHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-daily-limit">
                {t("admin.ai.dailyLimitLabel")}
              </label>
              <input
                id="ai-daily-limit"
                type="number"
                min={0}
                max={500}
                className={`${inputCls} mt-1.5`}
                value={config?.dailyAiLimit ?? 0}
                onChange={(e) => patchConfig("dailyAiLimit", e.target.value)}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.dailyLimitHint")}
              </p>
            </div>
          </div>
          <div>
            <label className={labelCls} htmlFor="ai-daily-limit-tz">
              {t("admin.ai.dailyLimitTimezoneLabel")}
            </label>
            <input
              id="ai-daily-limit-tz"
              type="text"
              className={`${inputCls} mt-1.5`}
              value={config?.dailyLimitTimezone ?? ""}
              onChange={(e) => patchConfig("dailyLimitTimezone", e.target.value)}
              placeholder="Asia/Tehran"
              dir="ltr"
              autoComplete="off"
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.dailyLimitTimezoneHint")}
            </p>
          </div>
          <div>
            <label className={labelCls} htmlFor="ai-system-prompt">
              {t("admin.ai.systemPromptLabel")}
            </label>
            <textarea
              id="ai-system-prompt"
              className={`${inputCls} mt-1.5 min-h-20`}
              value={config?.systemPrompt ?? ""}
              onChange={(e) => patchConfig("systemPrompt", e.target.value)}
              dir="auto"
              placeholder={t("admin.ai.systemPromptPlaceholder")}
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.systemPromptHint")}
            </p>
          </div>

          {/* CRAG grounding is ALWAYS strict — the mode selector was
              removed in 2.0.0-dev.9 (both modes produced the same answers
              under the CRAG judge). Small talk stays owner-controlled. */}
          <div>
            <label className={labelCls} htmlFor="ai-small-talk">
              {t("admin.ai.smallTalkLabel")}
            </label>
            <div className="mt-1.5 flex h-[38px] items-center">
              <Toggle
                checked={config?.smallTalkEnabled === undefined ? true : Boolean(config.smallTalkEnabled)}
                onChange={(next) => patchConfig("smallTalkEnabled", next)}
                disabled={saving}
              />
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.smallTalkHint")}
            </p>
          </div>
          <div>
            <label className={labelCls} htmlFor="ai-kb-miss-message">
              {t("admin.ai.kbMissLabel")}
            </label>
            <textarea
              id="ai-kb-miss-message"
              className={`${inputCls} mt-1.5 min-h-20`}
              value={config?.kbMissMessage ?? ""}
              onChange={(e) => patchConfig("kbMissMessage", e.target.value)}
              dir="auto"
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.kbMissHint")}
            </p>
          </div>

          {/* Section save button — same style as the BYOK one: every
              section confirms its own changes explicitly, so the owner
              never has to guess whether an edit was persisted. */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={saving}
              onClick={() => saveConfig()}
            >
              {saving ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : null}
              {t("admin.ai.save")}
            </button>
          </div>
        </div>
      </Section>

      {/* BYOK provider */}
      <Section title={t("admin.ai.providerTitle")} subtitle={t("admin.ai.providerSubtitle")}>
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="ai-base-url">
                {t("admin.ai.baseUrlLabel")}
              </label>
              <input
                id="ai-base-url"
                className={`${inputCls} mt-1.5`}
                value={config?.apiBaseUrl ?? ""}
                onChange={(e) => patchConfig("apiBaseUrl", e.target.value)}
                placeholder="https://api.openai.com/v1"
                dir="ltr"
                autoComplete="off"
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.baseUrlHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-api-key">
                {t("admin.ai.apiKeyLabel")}
              </label>
              <input
                id="ai-api-key"
                type="password"
                className={`${inputCls} mt-1.5`}
                value={apiKeyDraft}
                onChange={(e) => setApiKeyDraft(e.target.value)}
                placeholder={
                  meta.hasApiKey
                    ? t("admin.ai.apiKeyStored", { hint: meta.apiKeyHint })
                    : t("admin.ai.apiKeyMissing")
                }
                dir="ltr"
                autoComplete="new-password"
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.apiKeyHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-chat-model">
                {t("admin.ai.chatModelLabel")}
              </label>
              <input
                id="ai-chat-model"
                className={`${inputCls} mt-1.5`}
                value={config?.chatModel ?? ""}
                onChange={(e) => patchConfig("chatModel", e.target.value)}
                placeholder="gpt-4o-mini"
                dir="ltr"
                autoComplete="off"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-threshold">
                {t("admin.ai.thresholdLabel")}
              </label>
              <input
                id="ai-threshold"
                type="number"
                min={0}
                max={0.95}
                step={0.05}
                className={`${inputCls} mt-1.5`}
                value={config?.similarityThreshold ?? 0.35}
                onChange={(e) => patchConfig("similarityThreshold", e.target.value)}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.thresholdHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-semantic-recovery">
                {t("admin.ai.semanticRecoveryLabel")}
              </label>
              <div className="mt-1.5 flex h-[38px] items-center">
                <Toggle
                  checked={config?.semanticRetrievalEnabled === undefined ? true : Boolean(config.semanticRetrievalEnabled)}
                  onChange={(next) => patchConfig("semanticRetrievalEnabled", next)}
                  disabled={saving}
                />
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.semanticRecoveryHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-crag-toggle">
                {t("admin.ai.cragToggleLabel")}
              </label>
              <div className="mt-1.5 flex h-[38px] items-center">
                <Toggle
                  checked={config?.cragEnabled === undefined ? true : Boolean(config.cragEnabled)}
                  onChange={(next) => patchConfig("cragEnabled", next)}
                  disabled={saving}
                />
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.cragToggleHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-relevance-floor">
                {t("admin.ai.relevanceFloorLabel")}
              </label>
              <input
                id="ai-relevance-floor"
                type="number"
                min={0}
                max={0.9}
                step={0.01}
                className={`${inputCls} mt-1.5`}
                value={config?.relevanceFloor ?? 0.12}
                onChange={(e) => patchConfig("relevanceFloor", e.target.value)}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.relevanceFloorHint")}
              </p>
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-context-rows">
                {t("admin.ai.contextRowsLabel")}
              </label>
              <input
                id="ai-context-rows"
                type="number"
                min={1}
                max={12}
                className={`${inputCls} mt-1.5`}
                value={config?.contextRows ?? 4}
                onChange={(e) => patchConfig("contextRows", e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={saving}
              onClick={() => saveConfig(undefined, PROVIDER_KEYS)}
            >
              {saving ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : null}
              {t("admin.ai.save")}
            </button>
            {meta.hasApiKey ? (
              <button
                type="button"
                className={btnSecondary}
                disabled={saving}
                onClick={() => saveConfig({ apiKey: "" }, ["__none__"])}
              >
                {t("admin.ai.clearKey")}
              </button>
            ) : null}
          </div>

          {/* Provider connection tester — staged, honest per-check results */}
          <div className="rounded-2xl border border-slate-200 p-4 dark:border-white/10">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                {t("admin.ai.providerTestTitle")}
              </h4>
              <button
                type="button"
                className={btnSecondary}
                disabled={testingProvider}
                onClick={runProviderTest}
              >
                {testingProvider ? (
                  <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Zap size={14} aria-hidden="true" />
                )}
                {t("admin.ai.providerTestRun")}
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.providerTestSubtitle")}
            </p>
            {providerTest?.checks?.length ? (
              <ul className="mt-3 flex flex-col gap-2">
                {providerTest.checks.map((check) => (
                  <li
                    key={check.id}
                    className="flex items-start gap-2 rounded-xl bg-slate-50 px-3 py-2 dark:bg-slate-900/60"
                  >
                    {check.ok ? (
                      <CircleCheck
                        size={16}
                        className="mt-0.5 shrink-0 text-emerald-500"
                        aria-hidden="true"
                      />
                    ) : (
                      <CloseCircle size={16} className="mt-0.5 shrink-0 text-rose-500" aria-hidden="true" />
                    )}
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                        {providerTestCheckLabel[check.id] || check.id}
                        {typeof check.latencyMs === "number" && check.latencyMs > 0
                          ? ` · ${t("admin.ai.testLatency", { ms: check.latencyMs })}`
                          : ""}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400" dir="auto">
                        {check.detail}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      </Section>

      {/* Pipeline test */}
      <Section title={t("admin.ai.testTitle")} subtitle={t("admin.ai.testSubtitle")}>
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              className={inputCls}
              value={testQuestion}
              onChange={(e) => setTestQuestion(e.target.value)}
              placeholder={t("admin.ai.testPlaceholder")}
              dir="auto"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !testing) runTest();
              }}
            />
            <button type="button" className={btnPrimary} disabled={testing} onClick={runTest}>
              {testing ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )}
              {t("admin.ai.testRun")}
            </button>
          </div>
          {departments.length ? (
            <div className="max-w-xs">
              {renderDepartmentSelect(
                "ai-test-department",
                testDepartment,
                setTestDepartment,
              )}
            </div>
          ) : null}
          {testResult ? (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm dark:border-white/10 dark:bg-slate-900/60">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span
                  className={`rounded-full px-2 py-0.5 font-semibold ${
                    testBadge === "orange"
                      ? "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
                      : "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                  }`}
                >
                  {testResult.escalated
                    ? t("admin.ai.testEscalated")
                    : testResult.reason === "kb_miss"
                      ? t("admin.ai.testKbMiss")
                      : testResult.reason === "answered_general"
                        ? t("admin.ai.testAnsweredGeneral")
                        : testResult.reason === "answered_recovered"
                          ? t("admin.ai.testAnsweredRecovered")
                          : t("admin.ai.testAnswered")}
                </span>
                <span className="text-slate-500 dark:text-slate-400">
                  {t("admin.ai.testLatency", { ms: testResult.latencyMs ?? 0 })}
                </span>
                {typeof testResult.bestScore === "number" && testResult.sources?.length ? (
                  <span className="text-slate-500 dark:text-slate-400">
                    {t("admin.ai.testBestScore", {
                      score: Number(testResult.bestScore).toFixed(3),
                    })}
                  </span>
                ) : null}
                {testResult.crag?.ran ? (
                  <span
                    className="rounded-full bg-violet-100 px-2 py-0.5 font-semibold text-violet-700 dark:bg-violet-500/20 dark:text-violet-300"
                    title={t("admin.ai.testCragHint")}
                  >
                    CRAG{testResult.crag.rewrites ? ` +${testResult.crag.rewrites}` : ""}
                  </span>
                ) : null}
              </div>
              {testResult.staleRows > 0 ? (
                <p
                  className="mt-2 rounded-xl bg-orange-50 px-3 py-2 text-xs text-orange-700 dark:bg-orange-500/10 dark:text-orange-300"
                  role="status"
                >
                  {t("admin.ai.testStaleRows", { count: testResult.staleRows })}
                </p>
              ) : null}
              {testResult.reply ? (
                <p
                  className="mt-2 whitespace-pre-wrap text-slate-700 dark:text-slate-200"
                  {...dirAuto(testResult.reply)}
                >
                  {testResult.reply}
                </p>
              ) : null}
              {testResult.reason ? (
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                  {t(`admin.ai.testReason.${testResult.reason}`)}
                </p>
              ) : null}
              {testResult.sources?.length ? (
                <ul className="mt-3 flex flex-col gap-1.5 border-t border-slate-200 pt-3 dark:border-white/10">
                  {testResult.sources.map((s, i) => (
                    <li key={i} className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                      <span className="font-semibold text-slate-600 dark:text-slate-300">
                        [[{i + 1}]]
                      </span>
                      <span className="min-w-0 flex-1 truncate" {...dirAuto(s.question || s.title)}>
                        {s.kind === "qa" ? s.question : s.title}
                      </span>
                      {s.verdict ? (
                        <span
                          className={`shrink-0 rounded-full px-1.5 py-0.5 font-semibold ${
                            s.verdict === "RELEVANT"
                              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                              : s.verdict === "PARTIAL"
                                ? "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
                                : "bg-slate-200 text-slate-500 dark:bg-white/10 dark:text-slate-400"
                          }`}
                          title={t("admin.ai.testCragHint")}
                        >
                          {s.verdict}
                        </span>
                      ) : null}
                      <span className="shrink-0 tabular-nums">{Number(s.score).toFixed(3)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      </Section>

      {/* Recent assistant activity — the WHY-log for silent deployments */}
      <Section
        title={t("admin.ai.activityTitle")}
        subtitle={t("admin.ai.activitySubtitle")}
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t("admin.ai.activityHint")}
            </p>
            <button
              type="button"
              className={btnSecondary}
              disabled={turnsLoading}
              onClick={fetchTurns}
            >
              {turnsLoading ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Refresh size={14} aria-hidden="true" />
              )}
              {t("admin.ai.activityRefresh")}
            </button>
          </div>
          {turns.length === 0 ? (
            <p className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500 dark:border-white/10 dark:bg-slate-900/60 dark:text-slate-400">
              {t("admin.ai.activityEmpty")}
            </p>
          ) : (
            <ul className="app-scroll flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1">
              {turns.map((turn, i) => (
                <li
                  key={`${turn.at}-${i}`}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs dark:border-white/10 dark:bg-slate-900/60"
                >
                  <span className="shrink-0 font-mono text-[10px] text-slate-400 dark:text-slate-500">
                    {new Date(turn.at).toLocaleTimeString()}
                  </span>
                  <span className="font-semibold text-slate-600 dark:text-slate-300">
                    {t(`admin.ai.turnKind.${turn.kind || "customer_message"}`)}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-semibold ${turnReasonBadgeCls(turn.reason)}`}
                    dir="auto"
                  >
                    {turnReasonLabel(turn.reason)}
                  </span>
                  {turn.startSession ? (
                    <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:bg-white/10 dark:text-slate-300">
                      {t("admin.ai.turnStartSession")}
                    </span>
                  ) : null}
                  {turn.tier && turn.tier !== "threshold" ? (
                    <span className="text-[10px] text-slate-400 dark:text-slate-500">
                      {t("admin.ai.turnTier", { tier: turn.tier })}
                    </span>
                  ) : null}
                  {typeof turn.latencyMs === "number" ? (
                    <span className="shrink-0 tabular-nums text-slate-400 dark:text-slate-500">
                      {t("admin.ai.testLatency", { ms: turn.latencyMs })}
                    </span>
                  ) : null}
                  {turn.error ? (
                    <span
                      className="w-full truncate text-rose-600 dark:text-rose-300"
                      title={String(turn.error)}
                    >
                      {String(turn.error)}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Section>

      {/* Knowledge base */}
      <Section
        title={t("admin.ai.knowledgeTitle")}
        subtitle={t("admin.ai.knowledgeSubtitle", {
          qa: stats.qaCount ?? 0,
          doc: stats.docCount ?? 0,
        })}
      >
        <div className="flex flex-col gap-5">
          {/* Stale-embedder warning + rebuild */}
          {stats.staleRows > 0 ? (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-orange-200 bg-orange-50 p-4 dark:border-orange-500/30 dark:bg-orange-500/10"
              role="status"
            >
              <p className="text-xs text-orange-700 dark:text-orange-300">
                {t("admin.ai.staleWarning", { count: stats.staleRows })}
              </p>
              <button
                type="button"
                className={btnPrimary}
                disabled={rebuilding}
                onClick={rebuildEmbeddings}
              >
                {rebuilding ? (
                  <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Refresh size={14} aria-hidden="true" />
                )}
                {t("admin.ai.rebuild")}
              </button>
            </div>
          ) : null}

          {/* Q&A pair form */}
          <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 p-4 dark:border-white/10">
            <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              {t("admin.ai.qaFormTitle")}
            </h4>
            <div>
              <label className={labelCls} htmlFor="ai-qa-question">
                {t("admin.ai.qaQuestionLabel")}
              </label>
              <input
                id="ai-qa-question"
                className={`${inputSmCls} mt-1.5`}
                value={qaQuestion}
                onChange={(e) => setQaQuestion(e.target.value)}
                dir="auto"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="ai-qa-answer">
                {t("admin.ai.qaAnswerLabel")}
              </label>
              <textarea
                id="ai-qa-answer"
                className={`${inputCls} mt-1.5 min-h-16`}
                value={qaAnswer}
                onChange={(e) => setQaAnswer(e.target.value)}
                dir="auto"
              />
            </div>
            {departments.length
              ? renderDepartmentSelect(
                  "ai-qa-department",
                  qaDepartment,
                  setQaDepartment,
                )
              : null}
            <button
              type="button"
              className={`${btnPrimary} self-start`}
              disabled={ingesting}
              onClick={addQaPair}
            >
              {ingesting ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}
              {t("admin.ai.qaAdd")}
            </button>
          </div>

          {/* File ingestion */}
          <div className="flex flex-col gap-2 rounded-2xl border border-slate-200 p-4 dark:border-white/10">
            <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              {t("admin.ai.fileFormTitle")}
            </h4>
            <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              {t("admin.ai.fileAccepted")}
            </p>
            {departments.length
              ? renderDepartmentSelect(
                  "ai-file-department",
                  fileDepartment,
                  setFileDepartment,
                )
              : null}
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.md,.csv,.json"
              className="hidden"
              onChange={(e) => ingestFile(e.target.files?.[0])}
            />
            <button
              type="button"
              className={`${btnSecondary} self-start`}
              disabled={ingesting}
              onClick={() => fileInputRef.current?.click()}
            >
              {ingesting ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Upload size={14} aria-hidden="true" />
              )}
              {t("admin.ai.fileUpload")}
            </button>
          </div>

          {/* Knowledge list */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h4 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                {t("admin.ai.knowledgeListTitle", { count: knowledge.length })}
              </h4>
              {knowledge.length ? (
                <button
                  type="button"
                  className={btnDanger}
                  onClick={() => setClearOpen(true)}
                >
                  <Trash size={14} aria-hidden="true" />
                  {t("admin.ai.clearAll")}
                </button>
              ) : null}
            </div>
            {knowledge.length ? (
              <ul className="max-h-96 divide-y divide-slate-100 overflow-y-auto rounded-2xl border border-slate-200 dark:divide-white/5 dark:border-white/10">
                {knowledge.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-start justify-between gap-3 px-4 py-3"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            item.kind === "qa"
                              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                              : "bg-slate-200 text-slate-600 dark:bg-slate-700/60 dark:text-slate-300"
                          }`}
                        >
                          {item.kind === "qa" ? t("admin.ai.kindQa") : t("admin.ai.kindDoc")}
                        </span>
                        <span
                          className="truncate text-xs font-semibold text-slate-700 dark:text-slate-200"
                          {...dirAuto(item.kind === "qa" ? item.question : item.title)}
                        >
                          {item.kind === "qa" ? item.question : item.title}
                          {item.kind === "doc" && item.chunkIndex != null
                            ? ` · #${item.chunkIndex + 1}`
                            : ""}
                        </span>
                        {item.departmentId != null ? (
                          <span
                            className="shrink-0 rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-bold text-violet-700 dark:bg-violet-500/20 dark:text-violet-300"
                            title={t("admin.ai.departmentBadgeTitle", {
                              name: departmentNameOf(item.departmentId),
                            })}
                          >
                            {departmentNameOf(item.departmentId)}
                          </span>
                        ) : null}
                      </div>
                      <p
                        className="mt-1 line-clamp-2 text-xs text-slate-500 dark:text-slate-400"
                        {...dirAuto(item.kind === "qa" ? item.answerPreview : item.contentPreview)}
                      >
                        {item.kind === "qa" ? item.answerPreview : item.contentPreview}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        className="rounded-full border border-slate-200 p-1.5 text-slate-500 transition hover:bg-slate-50 dark:border-white/10 dark:text-slate-400 dark:hover:bg-white/5"
                        aria-label={t("admin.ai.editOne")}
                        onClick={() => openEdit(item)}
                      >
                        <Pencil size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="rounded-full border border-rose-200 p-1.5 text-rose-500 transition hover:bg-rose-50 dark:border-rose-500/30 dark:text-rose-400 dark:hover:bg-rose-500/10"
                        aria-label={t("admin.ai.deleteOne")}
                        onClick={() => setDeleteTarget(item)}
                      >
                        <Trash size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="rounded-2xl border border-dashed border-slate-200 px-4 py-6 text-center text-xs text-slate-500 dark:border-white/10 dark:text-slate-400">
                {t("admin.ai.knowledgeEmpty")}
              </p>
            )}
          </div>
        </div>
      </Section>

      {/* Knowledge edit modal */}
      {editing ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t("admin.ai.editTitle")}
          onClick={(e) => {
            if (e.target === e.currentTarget && !savingEdit) setEditing(null);
          }}
        >
          <div className="flex max-h-[85vh] w-full max-w-lg flex-col gap-4 overflow-y-auto rounded-2xl bg-white p-5 shadow-xl dark:bg-slate-900">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-bold text-slate-800 dark:text-slate-100">
                {editing.kind === "qa"
                  ? t("admin.ai.editTitleQa")
                  : t("admin.ai.editTitleDoc")}
              </h4>
              <button
                type="button"
                className="rounded-full p-1.5 text-slate-400 transition hover:bg-slate-100 dark:hover:bg-white/5"
                aria-label={t("admin.ai.editClose")}
                onClick={() => setEditing(null)}
                disabled={savingEdit}
              >
                <CloseCircle size={18} aria-hidden="true" />
              </button>
            </div>
            {editLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-slate-500 dark:text-slate-400">
                <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
                {t("admin.ai.editLoading")}
              </div>
            ) : (
              <>
                {editing.kind === "qa" ? (
                  <>
                    <div>
                      <label className={labelCls} htmlFor="ai-edit-question">
                        {t("admin.ai.qaQuestionLabel")}
                      </label>
                      <input
                        id="ai-edit-question"
                        className={`${inputCls} mt-1.5`}
                        value={editDraft.question}
                        onChange={(e) =>
                          setEditDraft((prev) => ({ ...prev, question: e.target.value }))
                        }
                        dir="auto"
                      />
                    </div>
                    <div>
                      <label className={labelCls} htmlFor="ai-edit-answer">
                        {t("admin.ai.qaAnswerLabel")}
                      </label>
                      <textarea
                        id="ai-edit-answer"
                        className={`${inputCls} mt-1.5 min-h-32`}
                        value={editDraft.answer}
                        onChange={(e) =>
                          setEditDraft((prev) => ({ ...prev, answer: e.target.value }))
                        }
                        dir="auto"
                      />
                    </div>
                  </>
                ) : (
                  <div>
                    <p className="mb-2 text-xs text-slate-500 dark:text-slate-400" {...dirAuto(editing.title)}>
                      {editing.title}
                      {editing.chunkIndex != null ? ` · #${editing.chunkIndex + 1}` : ""}
                    </p>
                    <label className={labelCls} htmlFor="ai-edit-content">
                      {t("admin.ai.editContentLabel")}
                    </label>
                    <textarea
                      id="ai-edit-content"
                      className={`${inputCls} mt-1.5 min-h-40`}
                      value={editDraft.content}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, content: e.target.value }))
                      }
                      dir="auto"
                    />
                  </div>
                )}
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {t("admin.ai.editReembedHint")}
                </p>
                {departments.length
                  ? renderDepartmentSelect(
                      "ai-edit-department",
                      editDraft.departmentId,
                      (value) =>
                        setEditDraft((prev) => ({ ...prev, departmentId: value })),
                    )
                  : null}
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    className={btnSecondary}
                    onClick={() => setEditing(null)}
                    disabled={savingEdit}
                  >
                    {t("admin.ai.editClose")}
                  </button>
                  <button
                    type="button"
                    className={btnPrimary}
                    onClick={saveEdit}
                    disabled={savingEdit || editLoading}
                  >
                    {savingEdit ? (
                      <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                    ) : null}
                    {t("admin.ai.editSave")}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}

      <ConfirmModal
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        onConfirm={clearKnowledge}
        title={t("admin.ai.clearConfirmTitle")}
        message={t("admin.ai.clearConfirmMessage")}
        confirmLabel={t("admin.ai.clearAll")}
      />
      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteKnowledgeItem(deleteTarget)}
        title={t("admin.ai.deleteConfirmTitle")}
        message={t("admin.ai.deleteConfirmMessage")}
        confirmLabel={t("admin.ai.deleteOne")}
      />
    </div>
  );
}
