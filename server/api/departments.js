/**
 * Helpdesk endpoints: department discovery + fair-routed support requests.
 *
 * A support request creates (or reuses) a support-channel DM chat between
 * the customer and the fairly-selected operator, tagged with the department
 * id — so the whole messenger stack (SSE, push, files, calls) keeps working
 * without any special casing.
 *
 * Two-logic separation (migration 044 + 045):
 *   - "direct"  : messenger chats opened by finding a user's ID. The route
 *     POST /api/chats/dm refuses customer↔staff pairs — those are tickets.
 *   - "support": helpdesk threads opened through the department picker, each
 *     registered in the `tickets` table (customer, department, operator,
 *     open/closed lifecycle). A support request NEVER reuses or converts a
 *     direct chat between the same pair; it only continues an existing
 *     support thread for the SAME department (and reopens its closed ticket).
 */

import { validateUuidParams } from "../lib/uuidMiddleware.js";
import { getDefaultPermission } from "../lib/permissions.js";

function registerDepartmentRoutes(app, deps) {
  const {
    requireSession,
    requireSessionUsernameMatch,
    listDepartments,
    getDepartmentById,
    pickOperatorForDepartment,
    findDmChat,
    createChat,
    addChatMember,
    createMessage,
    markChatDepartment,
    getChatDepartmentId,
    setTicketDepartmentByChatId,
    unhideChat,
    findUserByUsername,
    emitChatEvent,
    emitSseEvent,
    sendPushNotificationToUsers,
    createTicketRow,
    getTicketByChatId,
    setTicketStatusByChatId,
    findChatById,
    getChatMemberRole,
    // Ticket referral (dev.8): staff-only handoff of a ticket to another
    // operator, converting the DM-shaped thread into a shared support group.
    findUserById,
    listChatMembers,
    setChatMemberRole,
    clearChatMemberLeft,
    convertSupportChatToGroup,
    setTicketOperatorByChatId,
    listStaffReferCandidates,
    writeAdminAuditLog,
    // Configurable permission system (1.7.0): registry-driven role checks.
    hasPermission,
    // Ticket AI layer: optional dep (absent = feature compiled out).
    ticketAiService,
  } = deps;

  // Permission gate helper: denies with 403 when the actor's account role
  // lacks the registry permission (owner short-circuits to true).
  //
  // Fail-closed semantics (review F6): if the permission service THROWS (DB
  // error, missing role_permissions table) a non-owner is denied — a broken
  // check must never silently grant access. The owner keeps working: the
  // service short-circuits owner to true before any query, and if a custom
  // service still throws, the owner is allowed in the catch path. When the
  // service is not wired at all we fall back to the registry defaults (the
  // pre-1.7 hard-coded behaviour) instead of failing open.
  async function requirePermission(res, role, permissionKey, message) {
    const normalizedRole = String(role || "").toLowerCase();
    let allowed;
    if (typeof hasPermission === "function") {
      try {
        allowed = await hasPermission(normalizedRole, permissionKey);
      } catch {
        allowed = normalizedRole === "owner"; // fail closed for everyone else
      }
    } else {
      allowed =
        normalizedRole === "owner" ||
        getDefaultPermission(normalizedRole, permissionKey);
    }
    if (!allowed) {
      res.status(403).json({ error: message, code: "permission_denied" });
      return false;
    }
    return true;
  }

  const awaitMaybe = async (value) => await value;

  // ─── Active departments for the picker UI ───────────────────────────────────
  app.get("/api/departments", async (req, res) => {
    const session = await requireSession(req, res);
    if (!session) return;
    const departments = await awaitMaybe(listDepartments({ activeOnly: true }));
    // Whether the assistant will greet new tickets (enabled AND fully
    // configured). The support-request UI needs this: an AI-first ticket may
    // start empty (the welcome message opens the conversation), but a plain
    // operator ticket MUST start with a message — the route refuses empty
    // ones, and without the flag the client could not know in advance.
    const aiHandled =
      typeof ticketAiService?.shouldHandleNewTickets === "function"
        ? Boolean(await awaitMaybe(ticketAiService.shouldHandleNewTickets()))
        : false;
    res.json({ departments, aiHandled });
  });

  // ─── Create / continue a support conversation ───────────────────────────────
  app.post("/api/support/request", async (req, res) => {
      const session = await requireSession(req, res);
      if (!session) return;

      const { departmentId, message, creator } = req.body || {};
      if (!departmentId) {
        return res.status(400).json({ error: "Department is required." });
      }
      if (!creator) {
        return res.status(400).json({ error: "Creator is required." });
      }
      if (!requireSessionUsernameMatch(res, session, creator)) return;

      const rawCreator = findUserByUsername(String(creator).toLowerCase());
      const creatorUser = rawCreator && typeof rawCreator.then === "function" ? await rawCreator : rawCreator;
      if (!creatorUser) {
        return res.status(404).json({ error: "User not found." });
      }
      // Permission registry (1.7.0): 'ticket.create' gates who may open
      // support tickets (owner always allowed; operator/user configurable).
      if (
        !(await requirePermission(
          res,
          creatorUser.role,
          "ticket.create",
          "You do not have permission to create tickets.",
        ))
      ) {
        return;
      }

      const department = await awaitMaybe(getDepartmentById(departmentId));
      if (!department || !department.active) {
        return res.status(404).json({ error: "Department not found." });
      }

      const text = String(message || "").trim();
      // The first message is OPTIONAL (AI-first workflow): the customer picks
      // a department, the backend creates the chat, and the conversation
      // starts from the assistant's welcome message — the customer then
      // writes directly in the ticket window. When a message IS supplied it
      // still becomes the customer's first chat message, as before.
      if (text.length > 4000) {
        return res.status(400).json({ error: "Message is too long." });
      }

      const rawCustomer = findUserByUsername(String(creator).toLowerCase());
      const customer =
        rawCustomer && typeof rawCustomer.then === "function"
          ? await rawCustomer
          : rawCustomer;
      if (!customer) {
        return res.status(404).json({ error: "User not found." });
      }

      // Fair routing: fewest open conversations first, round-robin on ties.
      // Ticket AI layer (revised workflow): fair routing runs EXACTLY as
      // before — the operator is assigned at creation and is a chat member
      // from the first message (present, watching, free to take over). The
      // AI layer only decides WHO ANSWERS first, via tickets.ai_active —
      // it never touches the assignment.
      const aiWanted =
        typeof ticketAiService?.shouldHandleNewTickets === "function"
          ? await awaitMaybe(ticketAiService.shouldHandleNewTickets())
          : false;
      // NOTE: the empty-ticket guard below (field review R1) deliberately
      // runs AFTER the open-thread reuse check — a customer re-entering an
      // existing open ticket through the picker must get the thread back
      // even without typing a new message (review NR4).
      const operator = await awaitMaybe(
        pickOperatorForDepartment(department.id)
      );
      if (!operator) {
        return res.status(503).json({
          error:
            "No operator is available for this department right now. Please try again later.",
        });
      }

      // Reuse only an existing SUPPORT thread for the same customer↔operator
      // pair — the thread belongs to the OPERATOR, not to the department
      // (1.7.0-dev.8). If the pair previously talked through another (or a
      // since-deleted) department, the same thread is reused and re-tagged
      // with the new entry department. A direct (messenger) chat between the
      // pair is deliberately left alone — direct and support conversations
      // must stay separate, distinguishable threads.
      let chatId = await awaitMaybe(
        findDmChat(customer.id, operator.id, { channel: "support" }),
      );
      let reused = false;
      if (chatId) {
        reused = true;
        await awaitMaybe(unhideChat(customer.id, chatId));
        await awaitMaybe(unhideChat(operator.id, chatId));
        const existingDeptId = await awaitMaybe(getChatDepartmentId(chatId));
        if (Number(existingDeptId) !== Number(department.id)) {
          await awaitMaybe(markChatDepartment(chatId, department.id));
          await awaitMaybe(setTicketDepartmentByChatId(chatId, department.id));
        }
      }

      // An EMPTY ticket is never acceptable when no assistant will greet and
      // there is NO thread to continue: without this guard, every install
      // without a configured AI provider produced empty open tickets — no
      // prompt for the customer, no push for the operator, and repeated
      // clicks farmed empty tickets across every operator's fair-routing
      // workload (field review R1). Re-entering an open thread with no
      // message is still allowed (review NR4): the reuse block above already
      // resolved it. pickOperatorForDepartment is read-only, so returning 400
      // here leaves no state behind.
      if (!reused && !text && !aiWanted) {
        return res.status(400).json({ error: "Message is required.", code: "message_required" });
      }

      if (!reused) {
        const rawChatId = await awaitMaybe(
          createChat(null, "dm", { channel: "support" })
        );
        chatId = rawChatId;
        if (!chatId) {
          return res.status(500).json({ error: "Failed to create chat." });
        }
        await awaitMaybe(addChatMember(chatId, customer.id, "owner"));
        await awaitMaybe(addChatMember(chatId, operator.id, "member"));
        await awaitMaybe(markChatDepartment(chatId, department.id));
      }

      // Ticket registry (migration 045): every support chat carries exactly
      // one ticket row that owns the lifecycle. New thread → new open ticket;
      // reused thread whose ticket was closed → reopened by this request.
      // Ticket AI: a NEW ticket or a REOPENED one starts a fresh AI session
      // (welcome message + answers from the knowledge base); a continuing
      // open ticket keeps its current session state untouched.
      let ticket = await awaitMaybe(getTicketByChatId(chatId));
      let aiStartSession = false;
      if (!ticket) {
        await awaitMaybe(
          createTicketRow({
            chatId,
            departmentId: department.id,
            customerId: customer.id,
            operatorId: operator.id,
          })
        );
        aiStartSession = true;
      } else if (ticket.status === "closed") {
        await awaitMaybe(setTicketStatusByChatId(chatId, "open"));
        aiStartSession = true;
      }
      ticket = await awaitMaybe(getTicketByChatId(chatId));

      let messageId = null;
      if (text) {
        messageId = await awaitMaybe(createMessage(chatId, customer.id, text));

        // Realtime fan-out: message event for chat members + list change ping.
        await awaitMaybe(
          emitChatEvent(chatId, {
            type: "chat_message",
            chatId,
            messageId,
            username: customer.username,
            userId: customer.id,
            body: text,
            chatChannel: "support",
          })
        );
      }
      await awaitMaybe(
        emitSseEvent(operator.username, {
          type: "chat_list_changed",
          chatId,
        })
      );
      await awaitMaybe(
        emitSseEvent(customer.username, {
          type: "chat_list_changed",
          chatId,
        })
      );

      // Ticket AI layer: on a new (or reopened) ticket the assistant greets
      // with the token-free welcome message and answers the first question
      // (when the customer sent one) from the knowledge base; the assigned
      // operator watches in-thread and takes over by simply replying (or
      // when the assistant hands off). With no first message the session
      // still starts so the welcome message is waiting when the customer
      // opens the chat. Fire-and-forget — the ticket already exists.
      if (
        aiWanted &&
        typeof ticketAiService?.onCustomerMessage === "function" &&
        text
      ) {
        void ticketAiService
          .onCustomerMessage({
            chatId,
            user: customer,
            text,
            startSession: aiStartSession,
            messageId,
          })
          .catch(() => {});
      } else if (
        aiWanted &&
        !text &&
        aiStartSession &&
        typeof ticketAiService?.startAiSession === "function"
      ) {
        void ticketAiService.startAiSession({ chatId }).catch(() => {});
      }
      if (text && typeof sendPushNotificationToUsers === "function") {
        void (async () => {
          try {
            await awaitMaybe(
              sendPushNotificationToUsers([operator.username], {
                title: customer.nickname || customer.username,
                body: text.slice(0, 200) || "New support message",
                data: { chatId },
              })
            );
          } catch {
            // push is best-effort
          }
        })();
      } else if (
        !text &&
        (!reused || aiStartSession) &&
        typeof sendPushNotificationToUsers === "function"
      ) {
        // AI-first ticket without a first message: the operator still gets
        // a push — an empty open ticket used to arrive silently (field
        // review) and an offline operator learned nothing until the
        // customer wrote. The push fires ONLY when this request actually
        // created the thread or reopened its closed ticket — a customer
        // merely re-entering an already-open thread (no ticket change) must
        // not push-spam the operator (review NR1).
        void (async () => {
          try {
            await awaitMaybe(
              sendPushNotificationToUsers([operator.username], {
                title: customer.nickname || customer.username,
                body: "New support request",
                data: { chatId },
              })
            );
          } catch {
            // push is best-effort
          }
        })();
      }

      return res.status(201).json({
        chatId,
        channel: "support",
        aiHandled: aiWanted,
        startSession: Boolean(aiWanted && aiStartSession),
        ticket: ticket
          ? { id: ticket.id, status: ticket.status }
          : { id: null, status: "open" },
        operator: {
          username: operator.username,
          nickname: operator.nickname || operator.username,
          color: operator.color || null,
        },
        department: { id: department.id, name: department.name },
      });
    }
  );

  // ─── Ticket lifecycle: close / reopen (members of the support chat only) ───
  //
  // Closing marks the work done (fair routing stops counting the ticket as
  // load; new messages are refused). Reopening restores the thread. Both
  // parties of the ticket — customer and staff member — may do either.
  async function handleTicketStatusChange(req, res, nextStatus) {
    const session = await requireSession(req, res);
    if (!session) return;

    const { creator } = req.body || {};
    const chatId = String(req.params.chatId || "").trim();
    if (!creator) {
      return res.status(400).json({ error: "Creator is required." });
    }
    if (!requireSessionUsernameMatch(res, session, creator)) return;

    const rawUser = findUserByUsername(String(creator).toLowerCase());
    const user = rawUser && typeof rawUser.then === "function" ? await rawUser : rawUser;
    if (!user) {
      return res.status(404).json({ error: "User not found." });
    }

    const rawChat = findChatById(chatId);
    const chat = rawChat && typeof rawChat.then === "function" ? await rawChat : rawChat;
    if (!chat) {
      return res.status(404).json({ error: "Chat not found." });
    }
    // Ticket domain only: a messenger (direct) chat has no lifecycle. The
    // department is NOT part of the identity — tickets stay closable/reopenable
    // after their department was deleted.
    if (String(chat.channel || "direct") !== "support") {
      return res.status(400).json({
        error: "Only support conversations have a ticket lifecycle.",
        code: "not_a_ticket",
      });
    }

    const rawRole = getChatMemberRole(chatId, user.id);
    const role =
      rawRole && typeof rawRole.then === "function" ? await rawRole : rawRole;
    if (!role) {
      return res.status(403).json({ error: "Not a member of this chat." });
    }

    // Permission registry (1.7.0): 'ticket.close' gates both close and
    // reopen (owner always allowed; operator/user configurable).
    if (
      !(await requirePermission(
        res,
        user.role,
        "ticket.close",
        "You do not have permission to close or reopen tickets.",
      ))
    ) {
      return;
    }

    const ticket = await awaitMaybe(getTicketByChatId(chatId));
    const wasClosed = ticket ? ticket.status === "closed" : false;
    const target = nextStatus;
    if (ticket) {
      if (ticket.status === target) {
        // Idempotent no-op — still return the current state.
        return res.json({
          chatId,
          ticketId: ticket.id,
          status: target,
          changed: false,
        });
      }
      await awaitMaybe(setTicketStatusByChatId(chatId, target));
      // Ticket AI session follows the lifecycle: reopening starts a FRESH
      // AI session (token-free welcome again, quota reset — the whole flow
      // repeats), closing ends any active session. BUT only when the
      // CUSTOMER reopens: an operator reopening a closed thread to continue
      // the conversation must not re-post the welcome and put the assistant
      // back in front of a customer the human was already handling (field
      // review).
      const reopenedByCustomer =
        ticket && String(ticket.customerId) === String(user.id);
      if (
        target === "open" &&
        reopenedByCustomer &&
        typeof ticketAiService?.startAiSession === "function"
      ) {
        void ticketAiService.startAiSession({ chatId }).catch(() => {});
      } else if (target === "closed" && typeof ticketAiService?.stopAiSession === "function") {
        void ticketAiService.stopAiSession(chatId).catch(() => {});
      }
    }

    // Realtime fan-out so the peer's header badge flips immediately.
    await awaitMaybe(
      emitChatEvent(chatId, {
        type: "ticket_updated",
        chatId,
        chatChannel: "support",
        status: target,
        byUserId: user.id,
        username: user.username,
      })
    );
    await awaitMaybe(
      emitSseEvent(user.username, { type: "chat_list_changed", chatId })
    );

    return res.json({
      chatId,
      ticketId: ticket ? ticket.id : null,
      status: target,
      changed: ticket ? true : false,
      previousStatus: ticket ? (wasClosed ? "closed" : "open") : "open",
    });
  }

  app.post("/api/support/tickets/:chatId/close", (req, res) =>
    handleTicketStatusChange(req, res, "closed")
  );
  app.post("/api/support/tickets/:chatId/reopen", (req, res) =>
    handleTicketStatusChange(req, res, "open")
  );
  // ─── Ticket referral: hand a ticket to another operator ───────────────────
  //
  // The referring staff member picks another operator (from recent contacts
  // or by username/id); the support thread is converted in place into a
  // private support GROUP (a group chat that keeps its support identity —
  // channel "support" + department_id — with full messenger-group parity:
  // members, invite, avatar, settings), the target operator joins it, and
  // the ticket's primary operator becomes the target so fair routing counts
  // the workload against THEM. The customer stays a member with the usual
  // chat experience; every staff member added to the thread can read and
  // reply. Only staff may refer — customers never see the referral entry.
  function isStaffRole(role) {
    return ["operator", "owner"].includes(String(role || "").toLowerCase());
  }

  function isTicketThread(chat) {
    // Ticket identity is the support CHANNEL, not the department: the thread
    // belongs to its customer↔operator pair (chat members + the ticket row's
    // operator_id). The department is only the routing entry that grouped the
    // operators — a ticket stays a ticket even after its department was hard-
    // deleted (dangling department_id) or was created without one.
    return (
      chat &&
      String(chat.channel || "direct") === "support" &&
      ["dm", "group"].includes(String(chat.type || "").toLowerCase())
    );
  }

  async function resolveStaffTarget(req, res, body) {
    const operatorUsername = String(body?.operatorUsername || "").trim().toLowerCase();
    const operatorId = String(body?.operatorId || "").trim();
    if (!operatorUsername && !operatorId) {
      res.status(400).json({ error: "Target operator is required." });
      return null;
    }
    if (operatorUsername && operatorId) {
      res.status(400).json({
        error: "Pass either operatorUsername or operatorId, not both.",
      });
      return null;
    }
    const rawTarget = operatorUsername
      ? findUserByUsername(operatorUsername)
      : findUserById(operatorId);
    const target =
      rawTarget && typeof rawTarget.then === "function" ? await rawTarget : rawTarget;
    if (!target) {
      res.status(404).json({ error: "Target operator not found." });
      return null;
    }
    if (!isStaffRole(target.role)) {
      res.status(400).json({ error: "Only operators can receive a referral." });
      return null;
    }
    if (target.banned) {
      res.status(403).json({ error: "Target operator is banned." });
      return null;
    }
    return target;
  }

  app.get(
    "/api/support/tickets/:chatId/refer-candidates",
    validateUuidParams("chatId"),
    async (req, res) => {
      const session = await requireSession(req, res);
      if (!session) return;

      const creator = String(req.query.creator || "").trim();
      if (!creator) {
        return res.status(400).json({ error: "Creator is required." });
      }
      if (!requireSessionUsernameMatch(res, session, creator)) return;

      const rawActor = findUserByUsername(creator.toLowerCase());
      const actor =
        rawActor && typeof rawActor.then === "function" ? await rawActor : rawActor;
      if (!actor) {
        return res.status(404).json({ error: "User not found." });
      }
      // Permission registry (1.7.0): 'ticket.refer' replaces the bare
      // staff-role check. ALWAYS evaluate it (review F5) — a staff role is
      // not a bypass: operators carry 'ticket.refer' by default but the
      // permission matrix can turn it off per role, and the owner
      // short-circuits to true inside the permission service.
      if (
        !(await requirePermission(
          res,
          actor.role,
          "ticket.refer",
          "You do not have permission to refer tickets.",
        ))
      ) {
        return;
      }

      const rawChat = findChatById(req.params.chatId);
      const chat =
        rawChat && typeof rawChat.then === "function" ? await rawChat : rawChat;
      if (!isTicketThread(chat)) {
        return res.status(400).json({
          error: "Only support conversations can be referred.",
          code: "not_a_ticket",
        });
      }

      // Full directory (dev.8 fix): every unbanned staff member except the
      // actor themselves. Members already inside the thread stay in the list
      // but carry `inTicket: true` so the picker can show (and disable) them —
      // an empty-feeling picker ("no operators") used to happen because
      // excluding members starved small deployments of candidates.
      const members =
        (await awaitMaybe(listChatMembers(req.params.chatId))) || [];
      const memberIds = new Set(
        members
          .map((m) => String(m?.id || ""))
          .filter(Boolean),
      );

      const staff = await awaitMaybe(
        listStaffReferCandidates({ actorUserId: actor.id, excludeUserIds: [actor.id] }),
      );
      const candidates = (staff || []).map((candidate) => ({
        ...candidate,
        inTicket: memberIds.has(String(candidate?.id)),
      }));

      // Full department directory so the picker can offer a
      // department → operator browser (not just the flat candidate list).
      const departments = await awaitMaybe(
        listDepartments({ activeOnly: true }),
      );
      return res.json({
        candidates,
        departments: (departments || [])
          .filter((d) => d && d.active !== false)
          .map((d) => ({
            id: d.id,
            name: d.name,
            color: d.color || null,
            active: true,
          })),
      });
    },
  );

  app.post(
    "/api/support/tickets/:chatId/refer",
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
      // Permission registry (1.7.0): 'ticket.refer' replaces the bare
      // staff-role check. ALWAYS evaluate it (review F5) — a staff role is
      // not a bypass: operators carry 'ticket.refer' by default but the
      // permission matrix can turn it off per role, and the owner
      // short-circuits to true inside the permission service.
      if (
        !(await requirePermission(
          res,
          actor.role,
          "ticket.refer",
          "You do not have permission to refer tickets.",
        ))
      ) {
        return;
      }

      const rawChat = findChatById(req.params.chatId);
      const chat =
        rawChat && typeof rawChat.then === "function" ? await rawChat : rawChat;
      if (!isTicketThread(chat)) {
        return res.status(400).json({
          error: "Only support conversations can be referred.",
          code: "not_a_ticket",
        });
      }

      const actorRole = await awaitMaybe(
        getChatMemberRole(req.params.chatId, actor.id),
      );
      if (!actorRole) {
        return res.status(403).json({ error: "Not a member of this chat." });
      }

      const target = await resolveStaffTarget(req, res, req.body || {});
      if (!target) return;

      if (String(target.id) === String(actor.id)) {
        return res.status(400).json({ error: "You cannot refer a ticket to yourself." });
      }

      const existingTargetRole = await awaitMaybe(
        getChatMemberRole(req.params.chatId, target.id),
      );
      if (existingTargetRole) {
        return res
          .status(409)
          .json({ error: "This operator is already a member of the ticket." });
      }

      const ticket = await awaitMaybe(getTicketByChatId(req.params.chatId));
      if (ticket && ticket.status === "closed") {
        return res.status(400).json({ error: "This ticket is closed." });
      }

      // Convert a classic DM-shaped ticket into a shared support group. The
      // customer is demoted to a plain member (the customer must never own a
      // staff thread) and the referred-to operator becomes the group owner —
      // which keeps the standard group settings (member management, invite,
      // avatar) in staff hands, exactly like any messenger group.
      //
      // Group naming (2.0.1-dev.3 field review): the group is named after the
      // CUSTOMER — their nickname when set, otherwise their username (the
      // national ID for regular accounts) — so the sidebar reads
      // «[group badge] <customer name> [SUPPORT]» and every member instantly
      // sees whose ticket landed in the group. No "Refer (…)" prefix: the
      // red SUPPORT channel badge already marks the thread as a referred
      // support group. Falls back to the department name when the ticket's
      // customer can no longer be resolved.
      let converted = false;
      if (String(chat.type || "").toLowerCase() === "dm") {
        const department = await awaitMaybe(getDepartmentById(chat.department_id));
        let creatorName = null;
        try {
          const creator = ticket?.customerId
            ? await awaitMaybe(findUserById(ticket.customerId))
            : null;
          creatorName = creator?.nickname
            ? String(creator.nickname)
            : creator?.username
              ? String(creator.username)
              : null;
        } catch {
          // creator lookup is cosmetic — fall back below
        }
        const groupName = creatorName
          ? creatorName
          : department?.name || "Support";
        await awaitMaybe(
          convertSupportChatToGroup(req.params.chatId, {
            name: groupName,
          }),
        );
        const members =
          (await awaitMaybe(listChatMembers(req.params.chatId))) || [];
        for (const member of members) {
          if (member?.id) {
            await awaitMaybe(setChatMemberRole(req.params.chatId, member.id, "member"));
          }
        }
        converted = true;
      }

      // Join the target operator (clear a stale "left" marker if they left a
      // previous share), then make them the group owner + ticket owner.
      await awaitMaybe(clearChatMemberLeft(req.params.chatId, target.id));
      await awaitMaybe(unhideChat(target.id, req.params.chatId));
      await awaitMaybe(addChatMember(req.params.chatId, target.id, "member"));
      await awaitMaybe(setChatMemberRole(req.params.chatId, target.id, "owner"));
      await awaitMaybe(setTicketOperatorByChatId(req.params.chatId, target.id));
      // Ticket AI layer: a referral ends the AI session for good — the
      // assistant is not a member of the referral group, so the customer
      // talks to the staff directly from here on. Fire-and-forget.
      if (typeof ticketAiService?.stopAiSession === "function") {
        void ticketAiService.stopAiSession(req.params.chatId).catch(() => {});
      }

      // In-thread system message so both sides see the handoff in context.
      const referralName = target.nickname || target.username;
      const body = `[[system:referred:${referralName}]]`;
      const messageId = await awaitMaybe(
        createMessage(req.params.chatId, actor.id, body, null, null, null, {
          allowPlaintextSystemMessage: true,
        }),
      );
      await awaitMaybe(
        emitChatEvent(req.params.chatId, {
          type: "chat_message",
          chatId: req.params.chatId,
          messageId,
          username: actor.username,
          userId: actor.id,
          body,
          chatChannel: "support",
        }),
      );

      // Realtime fan-out: refresh every member's list (the thread changed
      // shape from DM to group) + flip ticket badges via ticket_updated.
      await awaitMaybe(
        emitChatEvent(req.params.chatId, {
          type: "ticket_updated",
          chatId: req.params.chatId,
          chatChannel: "support",
          status: ticket ? ticket.status : "open",
          referred: true,
          byUserId: actor.id,
          username: actor.username,
          toUsername: target.username,
        }),
      );
      await awaitMaybe(
        emitChatEvent(req.params.chatId, {
          type: "chat_list_changed",
          chatId: req.params.chatId,
        }),
      );
      if (typeof sendPushNotificationToUsers === "function") {
        void (async () => {
          try {
            await awaitMaybe(
              sendPushNotificationToUsers([target.username], {
                title: actor.nickname || actor.username,
                body: "A ticket was referred to you",
                data: { chatId: req.params.chatId },
              }),
            );
          } catch {
            // push is best-effort
          }
        })();
      }

      // Best-effort audit trail (mirrors the other moderation surfaces).
      try {
        const result = writeAdminAuditLog?.({
          actorUserId: actor.id,
          actorUsername: actor.username,
          action: "ticket.refer",
          targetType: "chat",
          targetLabel: req.params.chatId,
          details: {
            chatId: req.params.chatId,
            toOperator: target.username,
            converted,
          },
        });
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        // ignore
      }

      return res.json({
        chatId: req.params.chatId,
        ticketId: ticket ? ticket.id : null,
        converted,
        referredTo: {
          id: target.id,
          username: target.username,
          nickname: target.nickname || target.username,
        },
        ticket: {
          status: ticket ? ticket.status : "open",
          operatorId: target.id,
        },
      });
    },
  );
}

export { registerDepartmentRoutes };
