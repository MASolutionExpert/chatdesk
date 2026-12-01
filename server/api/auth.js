import { userEvents } from "../lib/workers/autoAddWorker.js";

function registerAuthRoutes(app, deps) {
  // ── National-ID registration rule (1.8.0) ─────────────────────────────────
  // ChatDesk is an organizational messenger & helpdesk: every REGULAR user
  // registers and logs in with their 10-digit national ID (کد ملی) as the
  // account identifier — a national ID is stable and memorable, unlike a
  // self-chosen username, and admins/operators find a user's chats and
  // tickets by typing this number into the search fields (search already
  // matches users.username). Stored users therefore save the numeric NID in
  // place of a free-form ID. Exceptions keep free-form IDs:
  //   • the FIRST account on a fresh install (the system owner), and
  //   • operator accounts minted by the owner through the admin panel.
  const NATIONAL_ID_REGEX = /^[0-9]{10}$/;
  const isAllSameDigits = (value) => /^([0-9])\1{9}$/.test(value);
  // Persian (۰-۹) and Arabic-Indic (٠-٩) digits normalize to ASCII so users
  // typing on a Persian keyboard still land on the same account.
  const normalizeDigits = (value) =>
    String(value || "")
      .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
      .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

  const {
    USER_COLORS,
    USERNAME_REGEX,
    getSetting,
    bcrypt,
    clearSessionCookie,
    createSession,
    createUser,
    crypto,
    deleteSession,
    ensureAvatarExists,
    findChatByGroupUsername,
    findUserByUsername,
    parseCookies,
    setSessionCookie,
    setSideCookie,
    setUserColor,
    updateLastSeen,
    getSessionFromRequest,
    hasAnyUser,
    // Configurable permission system (1.7.0): /api/me, /api/login and
    // /api/register embed the caller's allowed registry keys so the client
    // can hide gated UI. Server-side routes always re-check server-side.
    getAllowedPermissions,
  } = deps;

  // Returns the permission array for the response, or undefined when the
  // permission service is not wired (keeps older dep stubs compatible).
  const permissionsForRole = async (role) => {
    if (typeof getAllowedPermissions !== "function") return undefined;
    try {
      const keys = await getAllowedPermissions(role);
      return Array.isArray(keys) ? keys : undefined;
    } catch {
      return undefined;
    }
  };

  app.post("/api/register", async (req, res) => {
    if (!getSetting("SIGN_UP")) {
      return res.status(403).json({ error: "Account creation is disabled." });
    }
    const { username, password, nickname, avatarUrl } = req.body || {};

    if (!username || !password) {
      return res
        .status(400)
        .json({ error: "Username and password are required." });
    }

    // Non-string JSON bodies (e.g. username:["abcd"]) used to crash on
    // .trim()/.toLowerCase() below and surface as a 500. Validate the types
    // up-front and answer 400 instead.
    if (typeof username !== "string" || typeof password !== "string") {
      return res
        .status(400)
        .json({ error: "Username and password must be strings." });
    }
    if (
      (nickname !== undefined && nickname !== null && typeof nickname !== "string") ||
      (avatarUrl !== undefined && avatarUrl !== null && typeof avatarUrl !== "string")
    ) {
      return res
        .status(400)
        .json({ error: "Nickname and avatar URL must be strings." });
    }

    const trimmed = normalizeDigits(username.trim().toLowerCase());
    const usernameMax = getSetting("USERNAME_MAX_CHARS");
    const nicknameMax = getSetting("NICKNAME_MAX_CHARS");

    // The first-account check must happen BEFORE the username-format rules:
    // the owner keeps free-form IDs while every later registration is a
    // regular user bound to the national-ID rule.
    let firstUser = false;
    if (typeof hasAnyUser === "function") {
      const rawAny = hasAnyUser();
      firstUser = !(rawAny && typeof rawAny.then === "function" ? await rawAny : rawAny);
    }

    const isNationalId =
      NATIONAL_ID_REGEX.test(trimmed) && !isAllSameDigits(trimmed);

    if (!isNationalId && !firstUser) {
      return res.status(400).json({
        error:
          "Regular user accounts must be created with a 10-digit national ID number (کد ملی).",
      });
    }

    if (!isNationalId) {
      if (trimmed.length < 3) {
        return res
          .status(400)
          .json({ error: "Username must be at least 3 characters." });
      }
      if (usernameMax && trimmed.length > usernameMax) {
        return res.status(400).json({
          error: `Username must be at most ${usernameMax} characters.`,
        });
      }

      if (!USERNAME_REGEX.test(trimmed)) {
        return res.status(400).json({
          error:
            "Username can only include english letters, numbers, dot (.), and underscore (_).",
        });
      }
    }
    // A valid national ID bypasses the free-form username length/charset
    // rules above — the NID format is stricter than both, and USERNAME_MAX
    // may legitimately be configured below 10 digits.
    if (nickname && String(nickname).trim().length > (nicknameMax || 0)) {
      return res.status(400).json({
        error: `Nickname must be at most ${nicknameMax} characters.`,
      });
    }

    if (password.length < 6) {
      return res
        .status(400)
        .json({ error: "Password must be at least 6 characters." });
    }

    const rawExisting = findUserByUsername(trimmed);
    const existing = rawExisting && typeof rawExisting.then === "function" ? await rawExisting : rawExisting;
    if (existing) {
      return res.status(409).json({ error: "Username already exists." });
    }
    if (findChatByGroupUsername) {
      const rawGroup = findChatByGroupUsername(trimmed);
      const group = rawGroup && typeof rawGroup.then === "function" ? await rawGroup : rawGroup;
      if (group) {
        return res.status(409).json({ error: "Username already exists." });
      }
    }

    const assignedColor = setUserColor();
    const passwordHash = bcrypt.hashSync(password, 10);

    const rawId = createUser(
      trimmed,
      passwordHash,
      nickname?.trim() || null,
      avatarUrl?.trim() || null,
      assignedColor,
      firstUser ? { role: "owner" } : {},
    );
    const id = rawId && typeof rawId.then === "function" ? await rawId : rawId;

    if (id) {
      userEvents.emit("user:created", { userId: id });
    }

    const token = crypto.randomBytes(24).toString("hex");

    await createSession(id, token);
    setSessionCookie(req, res, token);

    return res.json({
      id,
      username: trimmed,
      nickname: nickname?.trim() || null,
      avatarUrl: ensureAvatarExists(id, avatarUrl?.trim()) || null,
      color: assignedColor,
      status: "online",
      role: firstUser ? "owner" : "user",
      permissions: await permissionsForRole(firstUser ? "owner" : "user"),
    });
  });

  app.post("/api/login", async (req, res) => {
    const { username, password } = req.body || {};

    if (!username || !password) {
      return res
        .status(400)
        .json({ error: "Username and password are required." });
    }

    // Non-string JSON bodies (e.g. username:12345) used to crash on
    // .trim() below and surface as a 500. Validate the types up-front.
    if (typeof username !== "string" || typeof password !== "string") {
      return res
        .status(400)
        .json({ error: "Username and password must be strings." });
    }

    const trimmed = normalizeDigits(username.trim().toLowerCase());
    const rawUser = findUserByUsername(trimmed);
    const user = rawUser && typeof rawUser.then === "function" ? await rawUser : rawUser;

    // Validate the password FIRST: the previous order (banned check before
    // the bcrypt compare) let anyone probe whether a username is banned —
    // and confirm it exists — without any credentials.
    const passwordValid =
      user && user.password_hash && bcrypt.compareSync(password, user.password_hash);
    if (!passwordValid) {
      return res.status(401).json({ error: "Invalid credentials." });
    }

    // NB: Postgres returns BIGINT columns (e.g. users.banned) as strings,
    // and "0" is truthy in JS, so coerce to Number before the check.
    if (Number(user.banned)) {
      return res.status(403).json({ error: "Account is banned." });
    }

    await updateLastSeen(user.id);

    const token = crypto.randomBytes(24).toString("hex");

    await createSession(user.id, token);
    setSessionCookie(req, res, token);

    const role = user.role || "user";

    return res.json({
      id: user.id,
      username: user.username,
      nickname: user.nickname || null,
      avatarUrl: ensureAvatarExists(user.id, user.avatar_url) || null,
      color: user.color || USER_COLORS[0],
      status: user.status || "online",
      role,
      permissions: await permissionsForRole(role),
    });
  });

  app.get("/api/me", async (req, res) => {
    const rawSession = getSessionFromRequest(req);
    const session = rawSession && typeof rawSession.then === "function" ? await rawSession : rawSession;
    if (!session) {
      return res.status(401).json({ error: "Not authenticated." });
    }

    const role = session.role || "user";

    res.json({
      id: session.id,
      username: session.username,
      nickname: session.nickname || null,
      avatarUrl: ensureAvatarExists(session.id, session.avatar_url) || null,
      color: session.color || USER_COLORS[0],
      status: session.status || "online",
      role,
      verified: Boolean(session.verified),
      // Configurable permission system (1.7.0): allowed registry keys for
      // this role. The owner receives the full registry (service bypass).
      permissions: await permissionsForRole(role),
      // Owner-impersonation stamp (migration 046): present only when this
      // session was minted through the admin panel's "login as user". Lets
      // the client render the monitoring banner + "return to admin" action.
      ...(session.impersonated_by
        ? {
            impersonatedBy: {
              id: session.impersonated_by,
              username: session.impersonated_by_username || null,
            },
          }
        : {}),
    });
  });

  app.post("/api/logout", async (req, res) => {
    const cookies = parseCookies(req);

    if (cookies.sid) {
      await deleteSession(cookies.sid);
    }

    // Owner-impersonation flow: while the owner monitors a user, their real
    // session is parked in the HttpOnly `admin_sid` cookie and stays LIVE in
    // the session store (that is what the "return to admin panel" banner
    // restores). A plain logout must not leave that parked owner session
    // alive in the browser — destroy it and clear the side cookie too.
    if (cookies.admin_sid && cookies.admin_sid !== cookies.sid) {
      await deleteSession(cookies.admin_sid);
    }

    // Order matters: clearSessionCookie() overwrites the Set-Cookie header,
    // setSideCookie() appends — clear `sid` first, then append `admin_sid`.
    clearSessionCookie(req, res);
    if (typeof setSideCookie === "function") {
      setSideCookie(req, res, "admin_sid", "", { clear: true });
    }

    res.json({ ok: true });
  });
}

export { registerAuthRoutes };
