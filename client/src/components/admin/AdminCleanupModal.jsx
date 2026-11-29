import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Close, LoaderCircle, Sparkles, TriangleAlert } from "../../icons/lucide.js";
import { api, btnPrimary, inputSmCls, fmtBytes } from "./adminShared.js";
import { TypedConfirmModal } from "./AdminCommon.jsx";
import { formatCompactCount, formatFullCount } from "../../utils/numerals.js";
import { useI18n } from "../../i18n/index.js";

// ─── Date helpers (date-only, local time) ─────────────────────────────────────

function toDateStr(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function monthsAgoStr(months) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() - months);
  return toDateStr(d);
}

const SCOPES = [
  { id: "messages", labelKey: "admin.actions.cleanupScopeMessages", hintKey: "admin.actions.cleanupScopeMessagesHint" },
  { id: "tickets", labelKey: "admin.actions.cleanupScopeTickets", hintKey: "admin.actions.cleanupScopeTicketsHint" },
  { id: "both", labelKey: "admin.actions.cleanupScopeBoth", hintKey: "admin.actions.cleanupScopeBothHint" },
];

const PRESETS = [
  { id: "3m", months: 3, labelKey: "admin.actions.cleanupPreset3m" },
  { id: "6m", months: 6, labelKey: "admin.actions.cleanupPreset6m" },
  { id: "1y", months: 12, labelKey: "admin.actions.cleanupPreset1y" },
  { id: "custom", months: 0, labelKey: "admin.actions.cleanupPresetCustom" },
];

/**
 * AdminCleanupModal — owner-only retention cleanup for the Actions tab.
 *
 * Two-phase flow (mirrors the server API):
 *   1. scope + time range → PREVIEW (counts only, nothing deleted);
 *   2. typed confirmation ("purge history") → execute; the result line shows
 *      exactly what was removed.
 *
 * The server re-validates everything; this UI is the safe front-end for it.
 */
export default function AdminCleanupModal({ open, onClose }) {
  const { t, lang } = useI18n();
  const [scope, setScope] = useState("both");
  const [preset, setPreset] = useState("3m");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(null);

  const today = useMemo(() => toDateStr(new Date()), []);

  useEffect(() => {
    if (!open) return;
    // Fresh state on every open — a stale preview from a previous session
    // must never be the basis of a purge.
    setScope("both");
    setPreset("3m");
    setFrom(monthsAgoStr(3));
    setTo(today);
    setPreview(null);
    setPreviewing(false);
    setError("");
    setConfirmOpen(false);
    setRunning(false);
    setDone(null);
  }, [open, today]);

  if (!open || typeof document === "undefined") return null;

  const computeRange = () => {
    if (preset === "custom") {
      return { from: String(from || "").trim(), to: String(to || "").trim() };
    }
    const months = PRESETS.find((p) => p.id === preset)?.months ?? 3;
    return { from: monthsAgoStr(months), to: today };
  };

  const rangeValid = (range) =>
    /^\d{4}-\d{2}-\d{2}$/.test(range.from) &&
    /^\d{4}-\d{2}-\d{2}$/.test(range.to) &&
    range.from <= range.to;

  const doPreview = async () => {
    const range = computeRange();
    if (!rangeValid(range)) {
      setError(t("admin.actions.cleanupInvalidRange"));
      setPreview(null);
      return;
    }
    setPreviewing(true);
    setError("");
    try {
      const res = await api.post("/api/admin/maintenance/cleanup/preview", {
        scope,
        ...range,
      });
      if (!res.ok) {
        throw new Error("preview failed");
      }
      const data = await res.json();
      setPreview(data?.preview || null);
    } catch {
      setError(t("admin.actions.failed"));
      setPreview(null);
    } finally {
      setPreviewing(false);
    }
  };

  const doPurge = async () => {
    const range = computeRange();
    setRunning(true);
    setError("");
    try {
      const res = await api.post("/api/admin/maintenance/cleanup", {
        scope,
        ...range,
        confirm: "purge history",
      });
      if (!res.ok) {
        throw new Error("cleanup failed");
      }
      const data = await res.json();
      setDone(data?.summary || null);
      setPreview(null);
      setConfirmOpen(false);
    } catch {
      setError(t("admin.actions.failed"));
      setConfirmOpen(false);
    } finally {
      setRunning(false);
    }
  };

  const onScopeChange = (id) => {
    setScope(id);
    setPreview(null);
    setDone(null);
    setError("");
  };

  const onPresetChange = (id) => {
    setPreset(id);
    setPreview(null);
    setDone(null);
    setError("");
  };

  const previewEmpty =
    preview &&
    !preview.messages &&
    !preview.files &&
    !preview.chats &&
    !preview.tickets;

  return createPortal(
    <div
      className="fixed inset-0 z-40 flex items-center justify-center overflow-y-auto bg-black/40 px-4 py-6"
      style={{ minHeight: "100dvh" }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-cleanup-modal-title"
        className="w-full max-w-md rounded-2xl border border-rose-200/70 bg-white p-5 shadow-xl dark:border-rose-500/30 dark:bg-slate-950 sm:p-6"
      >
        <div className="flex items-center justify-between gap-2">
          <h3
            id="admin-cleanup-modal-title"
            className="flex items-center gap-2 text-base font-bold text-rose-700 dark:text-rose-300"
          >
            <Sparkles size={18} className="text-rose-500" />
            {t("admin.actions.cleanupModalTitle")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="flex items-center justify-center rounded-full border border-slate-200 p-2 text-slate-500 transition hover:bg-slate-50 dark:border-white/10 dark:text-slate-400 dark:hover:bg-white/5"
            aria-label={t("common.actions.close")}
          >
            <Close size={16} className="icon-anim-pop" />
          </button>
        </div>

        {done ? (
          <div className="mt-5 space-y-3">
            <p className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
              {t("admin.actions.cleanupDone")}
            </p>
            <p
              className="text-xs tabular-nums text-slate-600 dark:text-slate-300"
              title={t("admin.actions.cleanupDoneDetail", {
                messages: formatFullCount(done.deletedMessages ?? 0),
                chats: formatFullCount(done.deletedChats ?? 0),
                tickets: formatFullCount(done.deletedTickets ?? 0),
                files: formatFullCount(done.deletedFileRows ?? 0),
              })}
            >
              {t("admin.actions.cleanupDoneDetail", {
                messages: formatCompactCount(done.deletedMessages ?? 0, { lang }),
                chats: formatCompactCount(done.deletedChats ?? 0, { lang }),
                tickets: formatCompactCount(done.deletedTickets ?? 0, { lang }),
                files: formatCompactCount(done.deletedFileRows ?? 0, { lang }),
              })}
            </p>
            <p className="rounded-2xl bg-amber-50 px-4 py-2.5 text-[11px] text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
              {t("admin.actions.cleanupVacuumHint")}
            </p>
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className={btnPrimary}>
                {t("common.actions.done")}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Scope */}
            <fieldset className="mt-5">
              <legend className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                {t("admin.actions.cleanupScopeLabel")}
              </legend>
              <div className="mt-2 space-y-1.5">
                {SCOPES.map(({ id, labelKey, hintKey }) => (
                  <label
                    key={id}
                    className={`flex cursor-pointer items-start gap-2.5 rounded-2xl border px-3.5 py-2.5 transition ${
                      scope === id
                        ? "border-emerald-500 bg-emerald-50/70 dark:border-emerald-400 dark:bg-emerald-500/10"
                        : "border-slate-200 hover:bg-slate-50 dark:border-white/10 dark:hover:bg-white/5"
                    }`}
                  >
                    <input
                      type="radio"
                      name="cleanup-scope"
                      value={id}
                      checked={scope === id}
                      onChange={() => onScopeChange(id)}
                      className="mt-0.5 accent-emerald-600"
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-slate-700 dark:text-slate-200">
                        {t(labelKey)}
                      </span>
                      <span className="mt-0.5 block text-[11px] text-slate-500 dark:text-slate-400">
                        {t(hintKey)}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            {/* Range */}
            <fieldset className="mt-4">
              <legend className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                {t("admin.actions.cleanupRangeLabel")}
              </legend>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {PRESETS.map(({ id, labelKey }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onPresetChange(id)}
                    className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                      preset === id
                        ? "border-emerald-500 bg-emerald-500 text-white shadow-sm"
                        : "border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
                    }`}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
              {preset === "custom" ? (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      {t("admin.actions.cleanupFrom")}
                    </span>
                    <input
                      type="date"
                      value={from}
                      max={today}
                      onChange={(e) => {
                        setFrom(e.target.value);
                        setPreview(null);
                      }}
                      className={inputSmCls}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      {t("admin.actions.cleanupTo")}
                    </span>
                    <input
                      type="date"
                      value={to}
                      max={today}
                      onChange={(e) => {
                        setTo(e.target.value);
                        setPreview(null);
                      }}
                      className={inputSmCls}
                    />
                  </label>
                </div>
              ) : null}
            </fieldset>

            {/* Preview */}
            <div className="mt-4">
              <button
                type="button"
                onClick={doPreview}
                disabled={previewing}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-emerald-200 bg-white px-3 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-emerald-500/30 dark:bg-slate-900 dark:text-emerald-300 dark:hover:bg-emerald-500/10"
              >
                {previewing ? (
                  <LoaderCircle size={14} className="animate-spin" />
                ) : null}
                {previewing ? t("admin.actions.cleanupPreviewing") : t("admin.actions.cleanupPreview")}
              </button>

              {preview ? (
                previewEmpty ? (
                  <p className="mt-3 rounded-2xl bg-slate-50 px-4 py-3 text-xs text-slate-500 dark:bg-white/5 dark:text-slate-400">
                    {t("admin.actions.cleanupPreviewEmpty")}
                  </p>
                ) : (
                  <dl className="mt-3 space-y-1.5 rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-white/10 dark:bg-white/5">
                    <div className="flex items-center justify-between gap-3 text-xs">
                      <dt className="text-slate-500 dark:text-slate-400">{t("admin.actions.cleanupPreviewMessages")}</dt>
                      <dd
                        className="font-bold tabular-nums text-slate-700 dark:text-slate-200"
                        title={formatFullCount(preview.messages)}
                      >
                        {formatCompactCount(preview.messages, { lang })}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 text-xs">
                      <dt className="text-slate-500 dark:text-slate-400">{t("admin.actions.cleanupPreviewFiles")}</dt>
                      <dd
                        className="font-bold tabular-nums text-slate-700 dark:text-slate-200"
                        title={formatFullCount(preview.files)}
                      >
                        {formatCompactCount(preview.files, { lang })}
                      </dd>
                    </div>
                    {preview.bytes > 0 ? (
                      <div className="flex items-center justify-between gap-3 text-xs">
                        <dt className="text-slate-500 dark:text-slate-400">{t("admin.actions.cleanupPreviewSize")}</dt>
                        <dd className="font-bold tabular-nums text-slate-700 dark:text-slate-200">
                          {fmtBytes(preview.bytes)}
                        </dd>
                      </div>
                    ) : null}
                    {preview.tickets > 0 ? (
                      <div className="flex items-center justify-between gap-3 text-xs">
                        <dt className="text-slate-500 dark:text-slate-400">{t("admin.actions.cleanupPreviewTickets")}</dt>
                        <dd
                          className="font-bold tabular-nums text-slate-700 dark:text-slate-200"
                          title={formatFullCount(preview.tickets)}
                        >
                          {formatCompactCount(preview.tickets, { lang })}
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                )
              ) : null}
            </div>

            {error ? (
              <p className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-900/40 dark:text-rose-200">
                {error}
              </p>
            ) : null}

            <div className="mt-5 flex items-center justify-between gap-3">
              <p className="flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                <TriangleAlert size={12} />
                {t("admin.actions.cleanupConfirm")}
              </p>
              <button
                type="button"
                onClick={() => setConfirmOpen(true)}
                disabled={!preview || previewEmpty}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-rose-500 px-3 text-xs font-semibold text-white transition hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("admin.actions.cleanupPurge")}
              </button>
            </div>
          </>
        )}
      </div>

      <TypedConfirmModal
        open={confirmOpen}
        title={t("admin.actions.cleanupConfirmTitle")}
        message={t("admin.actions.cleanupConfirm")}
        phrase="purge history"
        busy={running}
        onConfirm={doPurge}
        onClose={() => {
          if (!running) setConfirmOpen(false);
        }}
      />
    </div>,
    document.body,
  );
}
