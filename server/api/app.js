import { readAppMeta } from "../lib/appMeta.js";
import { fetchLatestGitHubTag, compareVersions } from "../lib/versionCheck.js";

function registerAppRoutes(app, deps) {
  const {
    REMOTE_CHANNELS,
    getSetting,
    fs,
    path,
    projectRootDir,
    getSessionFromRequest,
    isUserOwner,
    hasAnyOwner,
  } = deps;

  const resolveMaybePromise = async (value) =>
    value && typeof value.then === "function" ? await value : value;

  // Emergency-claim UI gate (GET /api/app/info → adminClaimAvailable).
  //
  // The client must only render the ADMIN_API_TOKEN "claim privileges" form
  // when a genuine lockout is possible: the token is configured AND no
  // admin/owner exists on the server. Every other case — any non-admin
  // typing /admin into the URL bar, a monitoring (impersonation) session,
  // a healthy installation — must see "access denied" instead of a token
  // prompt. The server never reveals whether the token is set beyond this
  // boolean, and the claim endpoint itself re-validates everything.
  const adminClaimAvailable = async () => {
    const tokenConfigured = Boolean(String(process.env.ADMIN_API_TOKEN || "").trim());
    if (!tokenConfigured) return false;
    if (typeof hasAnyOwner !== "function") return false;
    try {
      const anyAdmin = await resolveMaybePromise(hasAnyOwner());
      return !anyAdmin;
    } catch {
      // Fail closed: if the check cannot run, never advertise the form.
      return false;
    }
  };

  app.get("/api/app/info", async (_req, res) => {
    const appMeta = readAppMeta({ fs, path, projectRootDir });
    res.json({
      version: appMeta.version,
      normalizedVersion: appMeta.normalizedVersion,
      channel: appMeta.channel,
      // NOTE: changelog fields are intentionally NOT exposed here — the
      // "What's new" payload is a privilege of the system owner and is
      // served exclusively by GET /api/app/whats-new (owner-only).
      repository: appMeta.repository,
      // Live runtime config the client needs before it can render auth/chat
      // UI correctly. Read via getSetting() on every request so admin-panel
      // changes take effect immediately, without a client rebuild or reload
      // being required beyond a normal page fetch.
      accountCreationEnabled: Boolean(getSetting("SIGN_UP")),
      adminPanelEnabled: !["0", "false", "no", "n", "off"].includes(
        String(process.env.ADMIN_PANEL ?? "true").trim().toLowerCase(),
      ),
      // Emergency-claim gate — see adminClaimAvailable() above. True only
      // when ADMIN_API_TOKEN is configured AND no admin/owner exists.
      adminClaimAvailable: await adminClaimAvailable(),
      messageMaxChars: Number(getSetting("MESSAGE_MAX_CHARS")) || 4000,
      usernameMaxChars: Number(getSetting("USERNAME_MAX_CHARS")) || 16,
      nicknameMaxChars: Number(getSetting("NICKNAME_MAX_CHARS")) || 24,
      fileUploadEnabled: Boolean(getSetting("FILE_UPLOAD")),
      fileUploadMaxFiles: Number(getSetting("FILE_UPLOAD_MAX_FILES")) || 10,
      fileUploadMaxSizeMb: Number(getSetting("FILE_UPLOAD_MAX_SIZE_MB")) || 25,
      fileUploadMaxTotalSizeMb: Number(getSetting("FILE_UPLOAD_MAX_TOTAL_SIZE_MB")) || 75,
      chatMessageFetchLimit: Number(getSetting("CHAT_MESSAGE_FETCH_LIMIT")) || 60,
      chatMessagePageSize: Number(getSetting("CHAT_MESSAGE_PAGE_SIZE")) || 60,
      chatCacheTtlHours: Number(getSetting("CHAT_CACHE_TTL")) || 24,
      chatListRefreshIntervalMs: Number(getSetting("CHAT_LIST_REFRESH_INTERVAL")) || 20000,
      chatHealthCheckIntervalMs: Number(getSetting("CHAT_HEALTH_CHECK_INTERVAL")) || 10000,
      chatSseReconnectDelayMs: Number(getSetting("CHAT_SSE_RECONNECT_DELAY")) || 2000,
      chatSearchMaxResults: Number(getSetting("CHAT_SEARCH_MAX_RESULTS")) || 5,
      chatPendingTextTimeoutMs: Number(getSetting("CHAT_PENDING_TEXT_TIMEOUT")) || 300000,
      chatPendingFileTimeoutMs: Number(getSetting("CHAT_PENDING_FILE_TIMEOUT")) || 1200000,
      chatPendingRetryIntervalMs: Number(getSetting("CHAT_PENDING_RETRY_INTERVAL")) || 4000,
      chatPendingStatusCheckIntervalMs: Number(getSetting("CHAT_PENDING_STATUS_CHECK_INTERVAL")) || 1000,
      callsEnabled: Boolean(getSetting("CALL")),
      videoCallsEnabled: Boolean(getSetting("CALL_VIDEO")),
      remoteChannels: {
        // enabled/telegramConfigured/proxyConfigured stay restart-scoped
        // (Telegram credentials + remoteChannelManager are wired once at
        // startup), but uiEnabled/mediaStreamEnabled are pure display flags
        // read live so toggling them in the admin panel applies immediately.
        enabled: Boolean(REMOTE_CHANNELS?.enabled),
        uiEnabled: Boolean(getSetting("REMOTE_CHANNEL_UI")),
        mediaStreamEnabled: Boolean(getSetting("REMOTE_CHANNEL_MEDIA_STREAM")),
        telegramConfigured: Boolean(REMOTE_CHANNELS?.telegramConfigured),
        chatdeskConfigured: Boolean(REMOTE_CHANNELS?.enabled),
        proxyConfigured: Boolean(REMOTE_CHANNELS?.proxyConfigured),
      },
    });
  });

  // ─── What's new (OWNER-ONLY) ────────────────────────────────────────────────
  //
  // The per-version "what's new" payload (changelog popup + the "What's new"
  // settings entry) is a privilege of the system owner alone. The server is
  // the authority: non-owner sessions (admins, operators, users, anonymous)
  // get 403/401 and the client never shows the popup or the settings entry
  // for them.
  // ─── Update check (OWNER-ONLY) ─────────────────────────────────────────
  //
  // The browser no longer talks to api.github.com directly: the whole
  // "Check for updates" round-trip runs server-side so the running app has
  // zero browser-facing third-party dependencies and the instance's visitor
  // IPs are never leaked to GitHub. Same channel rule as the old client-side
  // implementation: stable installs only see stable tags, dev installs may
  // follow prereleases.
  app.get("/api/app/update-check", async (req, res) => {
    const rawSession = getSessionFromRequest ? getSessionFromRequest(req) : null;
    const session =
      rawSession && typeof rawSession.then === "function"
        ? await rawSession
        : rawSession;
    if (!session || !session.id) {
      return res.status(401).json({ error: "Not authenticated." });
    }
    const rawIsOwner = typeof isUserOwner === "function" ? isUserOwner(session.id) : false;
    const isOwner =
      rawIsOwner && typeof rawIsOwner.then === "function" ? await rawIsOwner : rawIsOwner;
    if (!isOwner) {
      return res.status(403).json({ error: "Owner access required.", code: "owner_only" });
    }

    const appMeta = readAppMeta({ fs, path, projectRootDir });
    const owner = String(appMeta.repository?.owner || "").trim();
    const repo = String(appMeta.repository?.repo || "").trim();
    if (!owner || !repo) {
      return res.status(404).json({ error: "GitHub repository information is not configured." });
    }

    try {
      const latestTag = await fetchLatestGitHubTag({
        owner,
        repo,
        channel: appMeta.channel,
        fetchImpl: deps.versionCheckFetch,
      });
      const comparison = compareVersions(latestTag.normalizedTag, appMeta.normalizedVersion);
      res.json({
        currentVersion: appMeta.normalizedVersion,
        latestVersion: latestTag.normalizedTag,
        latestTag: latestTag.rawTag,
        status: comparison > 0 ? "update-available" : "up-to-date",
        repository: appMeta.repository,
      });
    } catch (error) {
      res.status(502).json({
        error:
          error?.message ||
          "The update check could not reach the repository.",
      });
    }
  });

  app.get("/api/app/whats-new", async (req, res) => {
    const rawSession = getSessionFromRequest ? getSessionFromRequest(req) : null;
    const session =
      rawSession && typeof rawSession.then === "function"
        ? await rawSession
        : rawSession;
    if (!session || !session.id) {
      return res.status(401).json({ error: "Not authenticated." });
    }
    const rawIsOwner = typeof isUserOwner === "function" ? isUserOwner(session.id) : false;
    const isOwner =
      rawIsOwner && typeof rawIsOwner.then === "function" ? await rawIsOwner : rawIsOwner;
    if (!isOwner) {
      return res.status(403).json({ error: "Owner access required.", code: "owner_only" });
    }
    const appMeta = readAppMeta({ fs, path, projectRootDir });
    res.json({
      version: appMeta.version,
      normalizedVersion: appMeta.normalizedVersion,
      channel: appMeta.channel,
      changelog: appMeta.changelog,
      changelogSections: appMeta.changelogSections,
      currentChangelog: appMeta.currentChangelog,
    });
  });
}

export { registerAppRoutes };
