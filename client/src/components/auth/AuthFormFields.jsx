import { useState } from "react";
import { Eye, EyeOff, LoaderCircle } from "../../icons/lucide.js";
import { hasPersian } from "../../utils/fontUtils.js";
import { USERNAME_INPUT_PATTERN, useNameLimits } from "../../utils/nameLimits.js";
import {
  NATIONAL_ID_PATTERN,
  normalizePersianDigits,
} from "../../utils/digits.js";
import { useI18n } from "../../i18n/index.js";

export default function AuthFormFields({
  isLogin,
  canSignup,
  showPassword,
  setShowPassword,
  showConfirmPassword,
  setShowConfirmPassword,
  nicknameLength,
  setNicknameLength,
  usernameLength,
  setUsernameLength,
  loading,
  onSubmit,
  onReset,
}) {
  const { nicknameMax: NICKNAME_MAX, usernameMax: USERNAME_MAX } = useNameLimits();
  const { t } = useI18n();
  const [nicknameHasPersian, setNicknameHasPersian] = useState(false);
  const [usernameHasPersian, setUsernameHasPersian] = useState(false);
  return (
    <form
      className="mt-4 space-y-3 sm:mt-6 sm:space-y-4"
      onSubmit={onSubmit}
      onReset={(event) => {
        setNicknameHasPersian(false);
        setUsernameHasPersian(false);
        onReset?.(event);
      }}
    >
      {!isLogin && canSignup ? (
        <label className="block">
          <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 sm:text-sm">
            {t("modals.auth.nickname")}
          </span>
          <div className="relative mt-1 sm:mt-2">
            <input
              name="nickname"
              type="text"
              required
              placeholder="ChatDesk Sage"
              maxLength={NICKNAME_MAX}
              onInput={(event) => {
                const value = String(event.currentTarget.value || "");
                setNicknameLength(value.length);
                setNicknameHasPersian(hasPersian(value));
              }}
              lang={nicknameHasPersian ? "fa" : "en"}
              dir={nicknameHasPersian ? "rtl" : "ltr"}
              className={`w-full rounded-2xl border border-emerald-200 bg-white py-2 text-xs text-slate-700 outline-hidden transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-300/60 dark:border-emerald-500/30 dark:bg-slate-950 dark:text-slate-100 sm:py-3 sm:text-sm ${
                nicknameHasPersian
                  ? "pl-3 pr-14 sm:pl-4 sm:pr-16"
                  : "pl-3 pr-14 sm:pl-4 sm:pr-16"
              } ${
                nicknameHasPersian ? "font-fa text-right" : "text-left"
              }`}
              style={{ unicodeBidi: "plaintext" }}
            />
            <span
              className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-slate-400 dark:text-slate-500 sm:text-[11px]"
            >
              {nicknameLength}/{NICKNAME_MAX}
            </span>
          </div>
        </label>
      ) : null}

      <label className="block">
        <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 sm:text-sm">
          {/* Login: regular users type their national ID, operators/owner
              their minted ID. Signup: the account identifier IS the
              10-digit national ID (کد ملی) — stable and memorable. */}
          {isLogin ? t("modals.auth.username") : t("modals.auth.nationalId")}
        </span>
        <div className="relative mt-1 sm:mt-2">
          <input
            name="username"
            type="text"
            required
            pattern={isLogin ? USERNAME_INPUT_PATTERN : NATIONAL_ID_PATTERN}
            title={isLogin ? t("modals.auth.usernameHint") : t("modals.auth.nationalIdHint")}
            autoCapitalize="none"
            inputMode={isLogin ? "text" : "numeric"}
            autoComplete={isLogin ? "username" : "off"}
            placeholder={isLogin ? "chatdesk.sage" : "1234567890"}
            maxLength={isLogin ? USERNAME_MAX : 10}
            onInput={(event) => {
              // Persian/Arabic-Indic digits normalize to ASCII live so the
              // counter and the submitted value are always canonical.
              const raw = String(event.currentTarget.value || "");
              const value = isLogin ? raw : normalizePersianDigits(raw);
              if (value !== raw) event.currentTarget.value = value;
              setUsernameLength(value.length);
              setUsernameHasPersian(hasPersian(value));
            }}
            lang={usernameHasPersian ? "fa" : "en"}
            dir={usernameHasPersian ? "rtl" : "ltr"}
            className={`w-full rounded-2xl border border-emerald-200 bg-white py-2 text-xs text-slate-700 outline-hidden transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-300/60 dark:border-emerald-500/30 dark:bg-slate-950 dark:text-slate-100 sm:py-3 sm:text-sm ${
              usernameHasPersian
                ? "pl-3 pr-14 sm:pl-4 sm:pr-16"
                : "pl-3 pr-14 sm:pl-4 sm:pr-16"
            } ${
              usernameHasPersian ? "font-fa text-right" : "text-left"
            }`}
            style={{ unicodeBidi: "plaintext" }}
          />
          {!isLogin && canSignup ? (
            <span
              className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-slate-400 dark:text-slate-500 sm:text-[11px]"
            >
              {usernameLength}/10
            </span>
          ) : null}
        </div>
      </label>

      <label className="block">
        <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 sm:text-sm">
          {t("modals.auth.password")}
        </span>
        <div className="relative mt-1 sm:mt-2">
          <input
            name="password"
            type={showPassword ? "text" : "password"}
            required
            minLength={isLogin ? undefined : 6}
            placeholder={showPassword ? "12345678" : "********"}
            className="w-full rounded-2xl border border-emerald-200 bg-white px-3 py-2 pr-16 text-xs text-slate-700 outline-hidden transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-300/60 dark:border-emerald-500/30 dark:bg-slate-950 dark:text-slate-100 sm:px-4 sm:py-3 sm:pr-20 sm:text-sm"
          />
          <button
            type="button"
            onClick={() => setShowPassword((prev) => !prev)}
            className="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-transparent bg-transparent text-emerald-700 transition hover:bg-emerald-100 hover:shadow-[0_0_18px_rgba(16,185,129,0.22)] dark:text-emerald-200 dark:hover:bg-emerald-500/10 sm:h-9 sm:w-9"
            aria-label={
              showPassword
                ? t("modals.auth.hidePassword")
                : t("modals.auth.showPassword")
            }
          >
            {showPassword ? (
              <EyeOff size={16} className="icon-anim-peek" />
            ) : (
              <Eye size={16} className="icon-anim-peek" />
            )}
          </button>
        </div>
      </label>

      {!isLogin && canSignup ? (
        <label className="block">
          <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 sm:text-sm">
            {t("modals.auth.confirmPassword")}
          </span>
          <div className="relative mt-1 sm:mt-2">
            <input
              name="confirmPassword"
              type={showConfirmPassword ? "text" : "password"}
              required
              minLength={6}
              placeholder={showConfirmPassword ? "12345678" : "********"}
              className="w-full rounded-2xl border border-emerald-200 bg-white px-3 py-2 pr-16 text-xs text-slate-700 outline-hidden transition focus:border-emerald-400 focus:ring-2 focus:ring-emerald-300/60 dark:border-emerald-500/30 dark:bg-slate-950 dark:text-slate-100 sm:px-4 sm:py-3 sm:pr-20 sm:text-sm"
            />
            <button
              type="button"
              onClick={() => setShowConfirmPassword((prev) => !prev)}
              className="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-transparent bg-transparent text-emerald-700 transition hover:bg-emerald-100 hover:shadow-[0_0_18px_rgba(16,185,129,0.22)] dark:text-emerald-200 dark:hover:bg-emerald-500/10 sm:h-9 sm:w-9"
              aria-label={
                showConfirmPassword
                  ? t("modals.auth.hideConfirmPassword")
                  : t("modals.auth.showConfirmPassword")
              }
            >
              {showConfirmPassword ? (
                <EyeOff size={16} className="icon-anim-peek" />
              ) : (
                <Eye size={16} className="icon-anim-peek" />
              )}
            </button>
          </div>
        </label>
      ) : null}

      <button
        type="submit"
        disabled={loading}
        className="inline-flex w-full items-center justify-center gap-2 rounded-2xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-white shadow-lg shadow-emerald-500/30 transition hover:bg-emerald-400 hover:shadow-[0_0_20px_rgba(16,185,129,0.4)] disabled:cursor-not-allowed disabled:opacity-70 sm:px-4 sm:py-3 sm:text-sm"
      >
        {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
        {isLogin
          ? t("modals.auth.signIn")
          : t("modals.auth.createAccount")}
      </button>
    </form>
  );
}
