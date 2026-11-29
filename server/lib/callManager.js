import { isValidUuid } from "./uuidUtils.js";

/**
 * Manages 1-on-1 WebRTC voice and video calls in-memory.
 */
export function createCallManager(deps) {
  const {
    isMember,
    findChatById,
    listChatMembers,
    findUserById,
    emitToUser,
    sendPushNotificationToUsers,
    createCallMessage,
    updateCallMessageBody,
    emitChatEvent,
    env = process.env,
    maxCallDurationMs = 0,
    // Nobody answered within this window -> the call is dropped with a
    // "missed" log entry instead of ringing forever (stale sessions, phones
    // asleep, push never delivered...).
    ringTimeoutMs = 60000,
    // Live-session lookup (WS + SSE). Used to reap calls whose participants
    // have all vanished — without it a leaked entry makes EVERY later call in
    // that chat fail with 409 "already in progress" -> "Call failed" forever.
    isUserOnline = null,
    // Both participants offline for longer than this while "connected" -> the
    // call is dead (a client reconnecting for a few seconds must survive).
    offlineGraceMs = 45000,
    // Absolute lifetime cap for any call entry, ringing or connected.
    staleCallMaxMs = 4 * 60 * 60 * 1000,
    // Stale-call sweep cadence; 0 disables the timer (tests call
    // sweepStaleCalls() directly).
    sweepIntervalMs = 30000,
  } = deps;
  const MAX_CALL_DURATION_MS = Math.max(0, Math.trunc(Number(maxCallDurationMs) || 0));
  const RING_TIMEOUT_MS = Math.max(250, Math.trunc(Number(ringTimeoutMs) || 60000));

  // chatId (UUID) -> { chatId, callerId, callerUsername, calleeId, calleeUsername, type, startedAt, status }
  const activeCalls = new Map();
  // Timers live OUTSIDE the call objects: the call objects are returned to
  // HTTP clients as JSON, and a Node Timeout handle is circular and would
  // crash res.json (a latent 500 on every start/accept).
  const ringTimers = new Map();
  const durationTimers = new Map();
  // chatId -> timestamp of the first sweep that saw both participants offline
  // while the call was "connected" (grace window before the reaper fires).
  const offlineSince = new Map();

  function clearTimer(map, key) {
    const timer = map.get(key);
    if (timer) {
      clearTimeout(timer);
      map.delete(key);
    }
  }

  // Self-hosting rule: the running app must never depend on an external
  // online service, so there is NO hardcoded third-party STUN fallback
  // anymore (the old stun.l.google.com default silently sent every call
  // setup to Google). STUN comes from TURN_STUN_URL — the installer writes
  // the self-hosted coturn server there — or is derived from the configured
  // TURN URL's own host. An install with neither simply uses host/mDNS
  // candidates (same-LAN calls keep working).
  function deriveStunFromTurnUrl(turnUrl) {
    const match = /^(?:turns?)(?::\/\/|:)([^/?#]+)/i.exec(String(turnUrl || "").trim());
    if (!match) return "";
    let host = match[1];
    // Strip credentials (turn:user:pass@host:port).
    const at = host.lastIndexOf("@");
    if (at !== -1) host = host.slice(at + 1);
    host = host.replace(/:\d+$/, "");
    return host ? `stun:${host}` : "";
  }

  const TURN_STUN_URL = env.TURN_STUN_URL || deriveStunFromTurnUrl(env.TURN_URL);
  const TURN_URL = env.TURN_URL || "";
  const TURN_USERNAME = env.TURN_USERNAME || "";
  const TURN_CREDENTIAL = env.TURN_CREDENTIAL || "";

  function getIceServers() {
    const servers = [];
    if (TURN_STUN_URL) {
      servers.push({ urls: TURN_STUN_URL });
    }
    if (TURN_URL) {
      servers.push({
        urls: TURN_URL,
        username: TURN_USERNAME,
        credential: TURN_CREDENTIAL,
      });
    }
    return servers;
  }

  /**
   * Cloudflare TURN cannot use static credentials: short-lived ones are minted
   * per session via their API (deps.fetch injected for tests). Falls back to
   * the static STUN/TURN config when keys are unset or the request fails.
   */
  async function resolveIceServers() {
    if (!(env.TURN_TOKEN_ID && env.TURN_API_TOKEN)) return getIceServers();
    try {
      const res = await (
        deps.fetch || fetch
      )(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_TOKEN_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.TURN_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: 86400 }),
        },
      );
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.iceServers) && data.iceServers.length) {
          return data.iceServers;
        }
      }
    } catch (_) {}
    return getIceServers();
  }

  function sendCallPush(userIds, payload) {
    if (typeof sendPushNotificationToUsers !== "function") return;
    try {
      void Promise.resolve(
        sendPushNotificationToUsers(userIds, payload),
      ).catch(() => {
        // Push must never break call flow; realtime emit is the source of truth.
      });
    } catch {
      // ignore synchronous throw
    }
  }

  function dismissCallPush(call) {
    if (!call || call.status !== "ringing") return;
    sendCallPush([call.calleeId], {
      data: { callPush: "dismiss", chatId: call.chatId },
    });
  }

  function getActiveCall(chatId) {
    if (!chatId) return undefined;
    return activeCalls.get(String(chatId).toLowerCase());
  }

  function isUserReachable(username) {
    if (typeof isUserOnline !== "function") return true;
    if (!username) return false;
    return Boolean(isUserOnline(username));
  }

  function participantsOffline(call) {
    return (
      !isUserReachable(call.callerUsername) && !isUserReachable(call.calleeUsername)
    );
  }

  // Remove a call the hard way: timers, log entry and every still-attached
  // screen. Used by the stale-call reaper and by startCall's takeover.
  function forceEndCall(call, { logStatus, durationSeconds = null } = {}) {
    const key = String(call.chatId).toLowerCase();
    clearTimer(ringTimers, key);
    clearTimer(durationTimers, key);
    activeCalls.delete(key);
    offlineSince.delete(key);

    dismissCallPush(call);

    if (logStatus) {
      void writeCallLog(call, logStatus, durationSeconds);
    }

    if (typeof emitToUser === "function") {
      for (const username of [call.callerUsername, call.calleeUsername]) {
        if (username) {
          emitToUser(username, {
            type: "call:ring-ended",
            chatId: call.chatId,
          });
          if (isUserReachable(username)) {
            emitToUser(username, {
              type: "call:ended",
              chatId: call.chatId,
            });
          }
        }
      }
    }
  }

  function isCallStale(call) {
    if (Date.now() - Number(call.startedAt || 0) > staleCallMaxMs) return true;
    // A ringing call is bounded by its own ring timer — only a connected
    // call with both sessions gone is takeover material (no client is
    // attached to it; it would otherwise poison the chat with 409s).
    if (call.status === "connected" && participantsOffline(call)) return true;
    return false;
  }

  function sweepStaleCalls() {
    for (const call of [...activeCalls.values()]) {
      const key = String(call.chatId).toLowerCase();
      if (Date.now() - Number(call.startedAt || 0) > staleCallMaxMs) {
        forceEndCall(call, {
          logStatus: call.status === "ringing" ? "missed" : "connected",
          durationSeconds:
            call.status === "ringing" ? null : secondsSinceStart(call),
        });
        continue;
      }
      if (call.status !== "connected") {
        offlineSince.delete(key);
        continue;
      }
      if (!participantsOffline(call)) {
        offlineSince.delete(key);
        continue;
      }
      // Both sessions gone while connected: allow a short grace window (a
      // client mid-reconnect), then end the call for everyone.
      const since = offlineSince.get(key) || Date.now();
      offlineSince.set(key, since);
      if (Date.now() - since >= offlineGraceMs) {
        forceEndCall(call, {
          logStatus: "connected",
          durationSeconds: secondsSinceStart(call),
        });
      }
    }
  }

  if (sweepIntervalMs > 0) {
    const sweepTimer = setInterval(sweepStaleCalls, sweepIntervalMs);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  }

  function armRingTimer(call) {
    const key = String(call.chatId).toLowerCase();
    clearTimer(ringTimers, key);
    ringTimers.set(
      key,
      setTimeout(() => {
        ringTimers.delete(key);
        // Stale timer after a manual accept/reject/end: no-op.
        if (activeCalls.get(key) !== call || call.status !== "ringing") return;
        activeCalls.delete(key);
        dismissCallPush(call);
        // Both parties' sessions must leave the ringing/calling screen —
        // including the callee's OTHER logged-in sessions, which are the
        // ones that never receive peer-directed events.
        for (const username of [call.callerUsername, call.calleeUsername]) {
          if (typeof emitToUser === "function" && username) {
            emitToUser(username, {
              type: "call:ring-ended",
              chatId: call.chatId,
            });
            emitToUser(username, {
              type: "call:ended",
              chatId: call.chatId,
              reason: "unanswered",
            });
          }
        }
        void writeCallLog(call, "missed");
      }, RING_TIMEOUT_MS),
    );
  }

  // Is this username already a participant in ANY other active call?
  function findActiveCallForUser(username) {
    if (!username) return null;
    const lower = String(username).toLowerCase();
    for (const call of activeCalls.values()) {
      if (
        String(call.callerUsername).toLowerCase() === lower ||
        String(call.calleeUsername).toLowerCase() === lower
      ) {
        return call;
      }
    }
    return null;
  }

  function isParticipant(call, username) {
    if (!call || !username) return false;
    const lower = String(username).toLowerCase();
    return (
      String(call.callerUsername).toLowerCase() === lower ||
      String(call.calleeUsername).toLowerCase() === lower
    );
  }

  function encodeCallBody(type, status, durationSeconds = null) {
    return durationSeconds == null
      ? `[[call:${type}:${status}]]`
      : `[[call:${type}:${status}:${Math.max(0, Math.floor(Number(durationSeconds) || 0))}]]`;
  }

  // Call-log messages.
  function emitLogUpdate(call) {
    if (typeof emitChatEvent !== "function" || !call?.logMessageId) return;
    emitChatEvent(call.chatId, {
      type: "chat_message_updated",
      chatId: call.chatId,
      messageId: call.logMessageId,
      body: encodeCallBody(call.type, call.logStatus, call.logDuration),
    });
  }

  async function writeCallLog(call, status, durationSeconds = null) {
    call.logStatus = status;
    call.logDuration = durationSeconds;
    if (call.logMessageId) {
      if (typeof updateCallMessageBody === "function") {
        try {
          await updateCallMessageBody(call.logMessageId, encodeCallBody(call.type, status, durationSeconds));
        } catch {
          // ignore; realtime emit is the source of truth
        }
      }
      emitLogUpdate(call);
      return;
    }
    if (typeof createCallMessage !== "function") return;
    try {
      const id = await createCallMessage(call.chatId, call.callerId, encodeCallBody(call.type, status, durationSeconds));
      if (id) {
        call.logMessageId = id;
        if (typeof emitChatEvent === "function") {
          emitChatEvent(call.chatId, {
            type: "chat_message",
            chatId: call.chatId,
            messageId: id,
            userId: call.callerId,
            username: call.callerUsername,
            body: encodeCallBody(call.type, status, durationSeconds),
          });
        }
      }
    } catch {
      // ignore
    }
  }

  function peerUsernameOf(call, username) {
    const lower = String(username).toLowerCase();
    return String(call.callerUsername).toLowerCase() === lower
      ? call.calleeUsername
      : call.callerUsername;
  }

  // Shared startCall decision for an existing call in the target chat:
  // - ringing + same caller -> resume the ring (200)
  // - stale -> force-end it and proceed with the new call (done=false)
  // - otherwise -> 409 "already in progress"
  // Extracted so startCall can re-run the exact same decision after its
  // awaits, closing the check-then-set race window (see startCall below).
  function resolveExistingCallDecision(key, user) {
    const existingCall = activeCalls.get(key);
    if (!existingCall) {
      return { done: false, result: null };
    }
    // A redial from the same caller while the ring is still up (e.g. the
    // caller's browser refreshed mid-ring and lost the call screen):
    // resume the same ring instead of a scary 409 -> "Call failed".
    const sameCaller =
      String(existingCall.callerUsername).toLowerCase() ===
      String(user.username).toLowerCase();
    if (existingCall.status === "ringing" && sameCaller) {
      return { done: true, result: { status: 200, call: existingCall } };
    }
    // A stale entry (participants gone, or an ancient leftover) must not
    // poison the chat forever — take it over.
    if (isCallStale(existingCall)) {
      forceEndCall(existingCall, {
        logStatus:
          existingCall.status === "ringing" ? "missed" : "connected",
        durationSeconds:
          existingCall.status === "ringing"
            ? null
            : secondsSinceStart(existingCall),
      });
      return { done: false, result: null };
    }
    return {
      done: true,
      result: { status: 409, error: "Call already in progress in this chat" },
    };
  }

  async function startCall({ user, chatId, type = "voice" }) {
    if (!user?.username) {
      return { status: 401, error: "Not authenticated" };
    }
    const normalizedChatId = String(chatId || "").trim();
    if (!isValidUuid(normalizedChatId)) {
      return { status: 400, error: "Invalid chat ID" };
    }

    const chat =
      typeof findChatById === "function"
        ? await findChatById(normalizedChatId)
        : null;
    if (!chat) {
      return { status: 404, error: "Chat not found" };
    }
    if (chat.type !== "dm") {
      return {
        status: 400,
        error: "Calls are only supported in direct messages",
      };
    }

    const memberCheck =
      typeof isMember === "function"
        ? await isMember(normalizedChatId, user.id)
        : false;
    if (!memberCheck) {
      return { status: 403, error: "You are not a member of this chat" };
    }

    const key = normalizedChatId.toLowerCase();
    const decision = resolveExistingCallDecision(key, user);
    if (decision.done) {
      return decision.result;
    }

    // A caller with two devices/chats must not start overlapping calls as
    // caller (the callee-busy check below only covered the receiving side).
    // At this point any same-chat ring for this caller was resolved above,
    // so an active call found here is necessarily in a DIFFERENT chat.
    const callerBusyCall = findActiveCallForUser(user.username);
    if (callerBusyCall) {
      return {
        status: 409,
        error: "You are busy — already in another call.",
        code: "caller_busy",
      };
    }

    const members =
      typeof listChatMembers === "function"
        ? await listChatMembers(normalizedChatId)
        : [];
    const otherMember = members.find(
      (m) =>
        String(m.username).toLowerCase() !==
        String(user.username).toLowerCase(),
    );
    if (!otherMember?.username) {
      return { status: 404, error: "Other participant not found" };
    }

    const callee =
      typeof findUserById === "function"
        ? await findUserById(otherMember.id)
        : otherMember;
    if (!callee || callee.is_deleted || callee.username === "deleted") {
      return { status: 400, error: "Cannot call a deleted user" };
    }

    // The callee may be busy in a call in ANOTHER chat (different device or
    // thread). Ring anyway and the callee's client would auto-reject as busy
    // — surfacing a scary "Failed call" to the caller for a doomed ring.
    // Tell the caller the line is busy instead.
    const calleeBusyCall = findActiveCallForUser(callee.username);
    if (calleeBusyCall) {
      return {
        status: 409,
        error: "The person you are calling is busy.",
        code: "callee_busy",
      };
    }

    // Re-run the existing-call decision right before the synchronous
    // check-then-set: between the initial check and here we awaited
    // (listChatMembers, findUserById), so a simultaneous start from the
    // other side of the DM (or a redial from another device) may have
    // created a call meanwhile. Without this re-check the loser would
    // overwrite the winner's entry and orphan its ring. activeCalls is
    // in-memory single-process, so keeping the window synchronous is
    // sufficient.
    const redecision = resolveExistingCallDecision(key, user);
    if (redecision.done) {
      return redecision.result;
    }

    const call = {
      chatId: normalizedChatId,
      callerId: user.id,
      callerUsername: user.username,
      calleeId: otherMember.id,
      calleeUsername: otherMember.username,
      type: type === "video" ? "video" : "voice",
      startedAt: Date.now(),
      status: "ringing",
    };

    activeCalls.set(key, call);
    armRingTimer(call);

    if (typeof emitToUser === "function") {
      emitToUser(otherMember.username, {
        type: "call:incoming",
        chatId: normalizedChatId,
        callType: call.type,
        caller: {
          id: user.id,
          username: user.username,
          nickname: user.nickname,
          avatarUrl: user.avatar_url,
          color: user.color || null,
          verified: Boolean(user.verified),
          role: user.role || "user",
        },
      });
    }

    sendCallPush([callee.id], {
      title: `Incoming ${call.type} call from ${user.nickname || user.username}`,
      body: "Tap to answer",
      data: {
        callPush: "incoming",
        chatId: normalizedChatId,
        callType: call.type,
        url: "/",
      },
    });

    await writeCallLog(call, "outgoing");

    return { status: 200, call };
  }

  // Lets a client that opens the app after the call started discover it.
  async function getIncomingCallForUser(username) {
    if (!username) return null;
    const lower = String(username).toLowerCase();
    for (const call of activeCalls.values()) {
      if (call.status !== "ringing") continue;
      if (String(call.calleeUsername).toLowerCase() !== lower) continue;
      const caller =
        typeof findUserById === "function"
          ? await findUserById(call.callerId)
          : null;
      return {
        type: "call:incoming",
        chatId: call.chatId,
        callType: call.type,
        caller: {
          id: call.callerId,
          username: call.callerUsername,
          nickname: caller?.nickname || call.callerUsername,
          avatarUrl: caller?.avatar_url || "",
          color: caller?.color || null,
          verified: Boolean(caller?.verified),
          role: caller?.role || "user",
        },
      };
    }
    return null;
  }

  async function acceptCall({ user, chatId }) {
    if (!user?.username) {
      return { status: 401, error: "Not authenticated" };
    }
    const key = String(chatId || "").toLowerCase();
    const call = activeCalls.get(key);
    if (!call) {
      return { status: 404, error: "No active call found for this chat" };
    }

    if (
      String(user.username).toLowerCase() !==
      String(call.calleeUsername).toLowerCase()
    ) {
      return { status: 403, error: "Only the recipient can accept the call" };
    }

    clearTimer(ringTimers, key);
    dismissCallPush(call);

    call.status = "connected";

    if (MAX_CALL_DURATION_MS > 0) {
      clearTimer(durationTimers, key);
      durationTimers.set(
        key,
        setTimeout(() => {
          durationTimers.delete(key);
          // Stale timer after a manual end/other removal: no-op.
          if (activeCalls.get(key) !== call) return;
          activeCalls.delete(key);
          dismissCallPush(call);
          for (const peer of [call.callerUsername, call.calleeUsername]) {
            if (typeof emitToUser === "function" && peer) {
              emitToUser(peer, {
                type: "call:ended",
                chatId: call.chatId,
              });
            }
          }
          void writeCallLog(call, "connected", secondsSinceStart(call));
        }, MAX_CALL_DURATION_MS),
      );
    }

    if (typeof emitToUser === "function") {
      emitToUser(call.callerUsername, {
        type: "call:accepted",
        chatId: call.chatId,
      });
      // The callee's OTHER sessions are still showing the ringing screen and
      // never receive peer-directed events — tell them the ring is over, or
      // they stay stuck and auto-reject every future call as "busy".
      emitToUser(call.calleeUsername, {
        type: "call:ring-ended",
        chatId: call.chatId,
      });
    }

    return { status: 200, call };
  }

  async function rejectCall({ user, chatId, reason = null }) {
    if (!user?.username) {
      return { status: 401, error: "Not authenticated" };
    }
    const key = String(chatId || "").toLowerCase();
    const call = activeCalls.get(key);
    if (!call) {
      return { status: 404, error: "No active call found for this chat" };
    }

    if (!isParticipant(call, user.username)) {
      return { status: 403, error: "You are not a participant in this call" };
    }

    clearTimer(ringTimers, key);
    activeCalls.delete(key);

    dismissCallPush(call);

    const peer = peerUsernameOf(call, user.username);
    if (typeof emitToUser === "function") {
      if (peer) {
        emitToUser(peer, {
          type: "call:rejected",
          chatId: call.chatId,
          ...(reason ? { reason } : {}),
        });
      }
      // The rejecting user's other sessions may still be ringing for this
      // call — end their ring too, or they stay stuck and auto-reject every
      // future call as "busy" (the "Failed call" bug).
      emitToUser(user.username, {
        type: "call:ring-ended",
        chatId: call.chatId,
      });
    }

    // Callee declined while ringing -> a declined call, not a failed one.
    if (
      call.status === "ringing" &&
      String(user.username).toLowerCase() ===
        String(call.calleeUsername).toLowerCase()
    ) {
      await writeCallLog(call, "declined");
    }

    return { status: 200, ok: true };
  }

  async function endCall({ user, chatId }) {
    if (!user?.username) {
      return { status: 401, error: "Not authenticated" };
    }
    const key = String(chatId || "").toLowerCase();
    const call = activeCalls.get(key);
    if (!call) {
      return { status: 404, error: "No active call found for this chat" };
    }

    if (!isParticipant(call, user.username)) {
      return { status: 403, error: "You are not a participant in this call" };
    }

    const endedRinging = call.status === "ringing";
    const wasCaller =
      String(user.username).toLowerCase() ===
      String(call.callerUsername).toLowerCase();

    clearTimer(ringTimers, key);
    clearTimer(durationTimers, key);
    activeCalls.delete(key);

    dismissCallPush(call);

    const peer = peerUsernameOf(call, user.username);
    if (typeof emitToUser === "function") {
      if (peer) {
        emitToUser(peer, {
          type: "call:ended",
          chatId: call.chatId,
        });
      }
      // Every session of BOTH participants that still shows the ringing or
      // calling screen for this call must leave it (multi-session accounts).
      for (const username of [call.callerUsername, call.calleeUsername]) {
        if (username) {
          emitToUser(username, {
            type: "call:ring-ended",
            chatId: call.chatId,
          });
        }
      }
    }

    if (endedRinging) {
      // Caller hung up before an answer -> cancelled; the callee dismissing
      // the ringing screen -> declined (their other sessions get ring-ended).
      await writeCallLog(call, wasCaller ? "cancelled" : "declined");
    } else if (call.logMessageId) {
      await writeCallLog(call, "connected", secondsSinceStart(call));
    }

    return { status: 200, ok: true };
  }

  // Signal relay allowlist: the only payload keys a call participant may
  // push to their peer. Derived from what callManager's own call flow puts
  // into signal payloads (offer/answer SDP, ICE candidates, camera and
  // screen-share state — see the /api/calls routes and the WS gateway's
  // call_signal action). Without it, `...payload` used to spread AFTER
  // type/chatId, so a participant could override the envelope and forge
  // arbitrary realtime events (e.g. `{type:'chat_message', username:'ceo'}`).
  const ALLOWED_SIGNAL_KEYS = new Set([
    "sdp",
    "candidate",
    "cameraOff",
    "sharing",
  ]);

  async function relaySignal({ user, chatId, signalType, payload = {} }) {
    if (!user?.username) {
      return { status: 401, error: "Not authenticated" };
    }
    const key = String(chatId || "").toLowerCase();
    const call = activeCalls.get(key);
    if (!call) {
      return { status: 404, error: "No active call found for this chat" };
    }

    if (!isParticipant(call, user.username)) {
      return { status: 403, error: "You are not a participant in this call" };
    }

    const peer = peerUsernameOf(call, user.username);
    if (typeof emitToUser === "function" && peer) {
      // Spread the (allowlisted) payload FIRST so the event envelope always
      // wins — the wire format stays exactly what the client's signal
      // handlers expect: { type, chatId, ...signalKeys }.
      const filteredPayload = {};
      for (const [signalKey, signalValue] of Object.entries(payload || {})) {
        if (ALLOWED_SIGNAL_KEYS.has(signalKey)) {
          filteredPayload[signalKey] = signalValue;
        }
      }
      emitToUser(peer, {
        ...filteredPayload,
        type: `call:${signalType}`,
        chatId: call.chatId,
      });
    }

    return { status: 200, ok: true };
  }

  function secondsSinceStart(call) {
    return Math.max(0, Math.round((Date.now() - Number(call.startedAt || 0)) / 1000));
  }

  function cleanupUserCalls(username) {
    if (!username) return;
    const lower = String(username).toLowerCase();
    for (const [key, call] of activeCalls.entries()) {
      if (
        String(call.callerUsername).toLowerCase() === lower ||
        String(call.calleeUsername).toLowerCase() === lower
      ) {
        clearTimer(ringTimers, key);
        clearTimer(durationTimers, key);
        activeCalls.delete(key);

        dismissCallPush(call);

        const wasCaller =
          String(call.callerUsername).toLowerCase() === lower;
        // Session dropped during ringing: caller vanishing -> cancelled,
        // callee vanishing -> missed (nobody answered). Drops mid-call keep
        // "connected".
        if (call.status === "ringing") {
          void writeCallLog(call, wasCaller ? "cancelled" : "missed");
        } else if (call.logMessageId) {
          void writeCallLog(call, "connected", secondsSinceStart(call));
        }

        const peer = peerUsernameOf(call, lower);
        if (typeof emitToUser === "function") {
          if (peer) {
            emitToUser(peer, {
              type: "call:ended",
              chatId: call.chatId,
            });
          }
          // The dropped user's OTHER sessions may still show the ringing
          // screen — end it there too.
          emitToUser(username, {
            type: "call:ring-ended",
            chatId: call.chatId,
          });
        }
      }
    }
  }

  return {
    getIceServers,
    resolveIceServers,
    getActiveCall,
    getIncomingCallForUser,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    relaySignal,
    cleanupUserCalls,
    sweepStaleCalls,
  };
}
