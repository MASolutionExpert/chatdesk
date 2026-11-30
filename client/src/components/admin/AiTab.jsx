import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle, Plus, Send, Sparkles, Trash, Upload } from "../../icons/lucide.js";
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
 * ticket, while the fairly-routed operator watches the thread and takes
 * over by replying, on request, or when the assistant cannot answer).
 * Self-fetching: the config/knowledge payloads are small and change
 * only from this tab, so they stay out of the shared admin cache.
 *
 * Sections: status/enable, assistant behavior (welcome message + limits),
 * BYOK provider (base URL, API key, models), a live pipeline test box, and
 * the knowledge base (Q&A pairs + text file ingestion).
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

export default function AiTab() {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState({ msg: "", type: "ok" });
  const toastRef = useRef(null);

  const [config, setConfig] = useState(null); // editable mirror
  const [meta, setMeta] = useState({ hasApiKey: false, apiKeyHint: "", providerReady: false });
  const [stats, setStats] = useState({ qaCount: 0, docCount: 0, dimensions: null });

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [knowledge, setKnowledge] = useState([]);
  const [qaQuestion, setQaQuestion] = useState("");
  const [qaAnswer, setQaAnswer] = useState("");
  const [ingesting, setIngesting] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [testQuestion, setTestQuestion] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const fileInputRef = useRef(null);

  const flash = useCallback((msg, type = "ok") => {
    if (toastRef.current) clearTimeout(toastRef.current);
    setToast({ msg, type });
    toastRef.current = setTimeout(() => setToast({ msg: "", type: "ok" }), 4000);
  }, []);

  const applyPayload = useCallback((payload) => {
    if (!payload) return;
    const { config: cfg, stats: st, ...rest } = payload;
    if (cfg) setConfig(cfg);
    if (st) setStats(st);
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
      if (data.stats) setStats(data.stats);
    } catch {
      // the config fetch already surfaced connection problems
    }
  }, []);

  useEffect(() => {
    fetchConfig();
    fetchKnowledge();
    return () => {
      if (toastRef.current) clearTimeout(toastRef.current);
    };
  }, [fetchConfig, fetchKnowledge]);

  const patchConfig = (key, value) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
  };

  const saveConfig = useCallback(
    async (extraPatch) => {
      if (!config) return;
      setSaving(true);
      try {
        const patch = {
          enabled: Boolean(config.enabled),
          welcomeMessage: config.welcomeMessage ?? "",
          maxAiMessages: Number(config.maxAiMessages ?? 5),
          apiBaseUrl: config.apiBaseUrl ?? "",
          chatModel: config.chatModel ?? "",
          embeddingModel: config.embeddingModel ?? "",
          similarityThreshold: Number(config.similarityThreshold ?? 0.3),
          contextRows: Number(config.contextRows ?? 4),
          systemPrompt: config.systemPrompt ?? "",
          ...extraPatch,
        };
        const data = await api.put("/api/admin/ticket-ai", patch);
        applyPayload({ config: data.config, stats: data.stats });
        setApiKeyDraft("");
        flash(t("admin.ai.saveOk"));
      } catch (e) {
        flash(e?.message || t("admin.ai.saveFailed"), "error");
      } finally {
        setSaving(false);
      }
    },
    [applyPayload, config, flash, t],
  );

  const toggleEnabled = (next) => {
    patchConfig("enabled", next);
    saveConfig({ enabled: next });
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
      const data = await api.post("/api/admin/ticket-ai/test", {
        question: testQuestion.trim(),
      });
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
            </div>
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
              <label className={labelCls} htmlFor="ai-embedding-model">
                {t("admin.ai.embeddingModelLabel")}
              </label>
              <input
                id="ai-embedding-model"
                className={`${inputCls} mt-1.5`}
                value={config?.embeddingModel ?? ""}
                onChange={(e) => patchConfig("embeddingModel", e.target.value)}
                placeholder="text-embedding-3-small"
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
                value={config?.similarityThreshold ?? 0.3}
                onChange={(e) => patchConfig("similarityThreshold", e.target.value)}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("admin.ai.thresholdHint")}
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
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={saving}
              onClick={() =>
                saveConfig(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {})
              }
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
                onClick={() => saveConfig({ apiKey: "" })}
              >
                {t("admin.ai.clearKey")}
              </button>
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
          {testResult ? (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-sm dark:border-white/10 dark:bg-slate-900/60">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span
                  className={`rounded-full px-2 py-0.5 font-semibold ${
                    testResult.escalated
                      ? "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
                      : "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                  }`}
                >
                  {testResult.escalated
                    ? t("admin.ai.testEscalated")
                    : t("admin.ai.testAnswered")}
                </span>
                <span className="text-slate-500 dark:text-slate-400">
                  {t("admin.ai.testLatency", { ms: testResult.latencyMs ?? 0 })}
                </span>
                {typeof testResult.bestScore === "number" ? (
                  <span className="text-slate-500 dark:text-slate-400">
                    {t("admin.ai.testBestScore", {
                      score: Number(testResult.bestScore).toFixed(3),
                    })}
                  </span>
                ) : null}
              </div>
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
            </div>
          ) : null}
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
                      </div>
                      <p
                        className="mt-1 line-clamp-2 text-xs text-slate-500 dark:text-slate-400"
                        {...dirAuto(item.kind === "qa" ? item.answerPreview : item.contentPreview)}
                      >
                        {item.kind === "qa" ? item.answerPreview : item.contentPreview}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="shrink-0 rounded-full border border-rose-200 p-1.5 text-rose-500 transition hover:bg-rose-50 dark:border-rose-500/30 dark:text-rose-400 dark:hover:bg-rose-500/10"
                      aria-label={t("admin.ai.deleteOne")}
                      onClick={() => setDeleteTarget(item)}
                    >
                      <Trash size={14} aria-hidden="true" />
                    </button>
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
