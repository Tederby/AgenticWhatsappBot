import { EventEmitter } from "node:events";
import {
  MODEL_SHORTCUTS,
  formatDurationLabel,
  parseDurationMs,
  parseModelCommandArgs
} from "../shared/config.js";
import {
  areEquivalentChats,
  isValidWhatsAppJid,
  normalizeJidLower,
  resolveSenderRole
} from "../shared/rbac.js";

export const VALID_APPROVAL_ACTION_TYPES = new Set([
  "escalated_prompt",
  "cross_chat_send",
  "tool_action"
]);

export const VALID_REQUESTER_ROLES = new Set(["mod", "user", "agent"]);

const ALLOWED_TOOL_ACTIONS = new Set([
  "admin_settings",
  "admin_roles",
  "admin_sessions",
  "schedule_message",
  "group_admin"
]);

const ALLOWED_ADMIN_SETTINGS_ACTIONS = new Set([
  "mute",
  "unmute",
  "blockuser",
  "unblockuser",
  "set_groupstatus",
  "set_trigger",
  "reset_trigger",
  "set_model",
  "reset_model",
  "set_access_mode",
  "whitelist_allow",
  "whitelist_disallow",
  "set_ttl",
  "set_alerts"
]);

const ALLOWED_ADMIN_ROLES_ACTIONS = new Set(["add_mod", "set_scope", "remove_mod"]);
const ALLOWED_GROUP_ADMIN_ACTIONS = new Set([
  "add",
  "remove",
  "promote",
  "demote",
  "update_subject",
  "update_description",
  "announce",
  "not_announce",
  "locked",
  "unlocked",
  "approve_join_requests",
  "reject_join_requests"
]);

function normalizeUserTarget(raw) {
  const clean = String(raw || "").trim().replace(/^@/, "");
  if (!clean) return "";
  if (clean.includes("@")) return normalizeJidLower(clean);
  const digits = clean.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

/**
 * Validates and freezes a structured payload snapshot for an approval request.
 * Prevents open-ended/mutable payloads from being tampered with after Owner approval.
 */
export function validateApprovalPayload(actionType, rawPayload) {
  const type = String(actionType || "").trim();
  if (!VALID_APPROVAL_ACTION_TYPES.has(type)) {
    return {
      ok: false,
      error: `actionType tidak valid: '${actionType}'. Pilih salah satu: escalated_prompt, cross_chat_send, tool_action.`
    };
  }
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return { ok: false, error: "payload harus berupa objek JSON terstruktur." };
  }

  if (type === "cross_chat_send") {
    const to = normalizeJidLower(rawPayload.to);
    if (!to || !isValidWhatsAppJid(to)) {
      return { ok: false, error: "cross_chat_send membutuhkan target JID 'to' yang valid." };
    }
    const text = String(rawPayload.text || "").trim();
    if (!text) {
      return { ok: false, error: "cross_chat_send membutuhkan 'text' yang tidak kosong." };
    }
    if (text.length > 4000) {
      return { ok: false, error: "cross_chat_send 'text' melebihi batas 4000 karakter." };
    }
    const mentions = Array.isArray(rawPayload.mentions)
      ? [
          ...new Set(
            rawPayload.mentions
              .map((m) => normalizeJidLower(m))
              .filter((m) => isValidWhatsAppJid(m))
          )
        ]
      : [];
    return {
      ok: true,
      targetChatJid: to,
      snapshot: { to, text, mentions }
    };
  }

  if (type === "escalated_prompt") {
    const prompt = String(rawPayload.prompt || "").trim();
    if (!prompt) {
      return { ok: false, error: "escalated_prompt membutuhkan 'prompt' yang tidak kosong." };
    }
    if (prompt.length > 4000) {
      return { ok: false, error: "escalated_prompt 'prompt' melebihi batas 4000 karakter." };
    }
    let targetChatJid = null;
    if (rawPayload.targetChatJid) {
      const norm = normalizeJidLower(rawPayload.targetChatJid);
      if (!norm || !isValidWhatsAppJid(norm)) {
        return { ok: false, error: `targetChatJid tidak valid: '${rawPayload.targetChatJid}'.` };
      }
      targetChatJid = norm;
    }
    const contextNote = rawPayload.contextNote
      ? String(rawPayload.contextNote).trim().slice(0, 500)
      : null;

    return {
      ok: true,
      targetChatJid,
      snapshot: {
        prompt,
        ...(targetChatJid ? { targetChatJid } : {}),
        ...(contextNote ? { contextNote } : {})
      }
    };
  }

  if (type === "tool_action") {
    const tool = String(rawPayload.tool || "").trim().toLowerCase();
    if (!ALLOWED_TOOL_ACTIONS.has(tool)) {
      return {
        ok: false,
        error: `tool_action '${rawPayload.tool}' tidak didukung. Gunakan: ${[...ALLOWED_TOOL_ACTIONS].join(", ")}.`
      };
    }
    const params = rawPayload.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return { ok: false, error: "tool_action membutuhkan objek 'params'." };
    }

    if (tool === "admin_settings") {
      const action = String(params.action || "").trim().toLowerCase();
      if (!ALLOWED_ADMIN_SETTINGS_ACTIONS.has(action)) {
        return { ok: false, error: `admin_settings action '${params.action}' tidak didukung.` };
      }
      let chatJid = null;
      if (params.chatJid) {
        const norm = normalizeJidLower(params.chatJid);
        if (!norm || !isValidWhatsAppJid(norm)) {
          return { ok: false, error: `chatJid tidak valid: '${params.chatJid}'.` };
        }
        chatJid = norm;
      }
      const cleanParams = { action };
      if (chatJid) cleanParams.chatJid = chatJid;
      if (action === "blockuser" || action === "unblockuser") {
        const userJid = normalizeUserTarget(params.userJid);
        if (!userJid || !isValidWhatsAppJid(userJid)) {
          return { ok: false, error: `userJid tidak valid: '${params.userJid}'.` };
        }
        cleanParams.userJid = userJid;
        if (params.reason) cleanParams.reason = String(params.reason).trim().slice(0, 200);
      } else if (action === "set_model") {
        const model = String(params.model || "").trim();
        if (!model) return { ok: false, error: "set_model membutuhkan 'model'." };
        cleanParams.model = model;
        if (params.effort) cleanParams.effort = String(params.effort).trim().toLowerCase();
      } else if (action === "set_access_mode") {
        const mode = String(params.mode || "").trim().toLowerCase();
        if (!["open", "whitelist"].includes(mode)) {
          return { ok: false, error: "set_access_mode membutuhkan mode 'open' atau 'whitelist'." };
        }
        cleanParams.mode = mode;
      } else if (action === "set_ttl") {
        const ttl = String(params.ttl ?? "").trim().toLowerCase();
        if (!ttl || (ttl !== "reset" && parseDurationMs(ttl) === null)) {
          return { ok: false, error: `Format ttl tidak valid: '${params.ttl}'.` };
        }
        cleanParams.ttl = ttl;
      } else if (action === "set_alerts") {
        cleanParams.enabled = params.enabled === true || String(params.enabled).toLowerCase() === "on";
      } else if (action === "set_groupstatus") {
        const policy = String(params.policy || "").trim().toLowerCase();
        if (!["members", "admins", "disabled", "off", "reset"].includes(policy)) {
          return { ok: false, error: `policy groupstatus tidak valid: '${params.policy}'.` };
        }
        cleanParams.policy = policy;
      } else if (action === "set_trigger") {
        if (params.welcomeEnabled !== undefined) cleanParams.welcomeEnabled = Boolean(params.welcomeEnabled);
        if (params.welcomeTemplate !== undefined) {
          cleanParams.welcomeTemplate = String(params.welcomeTemplate).slice(0, 1500);
        }
        if (params.goodbyeEnabled !== undefined) cleanParams.goodbyeEnabled = Boolean(params.goodbyeEnabled);
        if (params.goodbyeTemplate !== undefined) {
          cleanParams.goodbyeTemplate = String(params.goodbyeTemplate).slice(0, 1500);
        }
      }

      return {
        ok: true,
        targetChatJid: cleanParams.chatJid || cleanParams.userJid || null,
        snapshot: { tool, params: cleanParams }
      };
    }

    if (tool === "admin_roles") {
      const action = String(params.action || "").trim().toLowerCase();
      if (!ALLOWED_ADMIN_ROLES_ACTIONS.has(action)) {
        return { ok: false, error: `admin_roles action '${params.action}' tidak didukung.` };
      }
      const userJid = normalizeUserTarget(params.userJid);
      if (!userJid || !isValidWhatsAppJid(userJid)) {
        return { ok: false, error: `userJid tidak valid: '${params.userJid}'.` };
      }
      const cleanParams = { action, userJid };
      if (action === "add_mod" || action === "set_scope") {
        cleanParams.scopeType = params.scopeType === "chats" ? "chats" : "global";
        cleanParams.allowedChats = Array.isArray(params.allowedChats)
          ? [...new Set(params.allowedChats.map((c) => normalizeJidLower(c)).filter((c) => isValidWhatsAppJid(c)))]
          : [];
        if (cleanParams.scopeType === "chats" && cleanParams.allowedChats.length === 0) {
          return { ok: false, error: "scopeType='chats' membutuhkan minimal 1 JID valid pada allowedChats." };
        }
        if (params.note) cleanParams.note = String(params.note).trim().slice(0, 200);
      }
      return {
        ok: true,
        targetChatJid: userJid,
        snapshot: { tool, params: cleanParams }
      };
    }

    if (tool === "admin_sessions") {
      const action = String(params.action || "").trim().toLowerCase();
      if (action !== "end") {
        return { ok: false, error: "admin_sessions tool_action hanya mendukung action='end'." };
      }
      const sessionId = String(params.sessionId || "").trim();
      if (!sessionId) return { ok: false, error: "admin_sessions membutuhkan 'sessionId'." };
      return {
        ok: true,
        targetChatJid: null,
        snapshot: { tool, params: { action: "end", sessionId } }
      };
    }

    if (tool === "schedule_message") {
      const to = normalizeJidLower(params.to);
      if (!to || !isValidWhatsAppJid(to)) {
        return { ok: false, error: "schedule_message membutuhkan 'to' JID yang valid." };
      }
      const text = String(params.text || "").trim();
      if (!text || text.length > 2000) {
        return { ok: false, error: "schedule_message membutuhkan 'text' (1..2000 karakter)." };
      }
      if (params.runAt === undefined && params.delaySeconds === undefined) {
        return { ok: false, error: "schedule_message membutuhkan 'runAt' atau 'delaySeconds'." };
      }
      const cleanParams = {
        to,
        text,
        mentions: Array.isArray(params.mentions)
          ? [...new Set(params.mentions.map((m) => normalizeJidLower(m)).filter((m) => isValidWhatsAppJid(m)))]
          : [],
        runAt: params.runAt ?? null,
        delaySeconds: params.delaySeconds ?? null,
        recurrence: String(params.recurrence || "once").trim().toLowerCase()
      };
      return {
        ok: true,
        targetChatJid: to,
        snapshot: { tool, params: cleanParams }
      };
    }

    if (tool === "group_admin") {
      const groupJid = normalizeJidLower(params.groupJid);
      if (!groupJid || !groupJid.endsWith("@g.us")) {
        return { ok: false, error: "group_admin membutuhkan 'groupJid' grup (@g.us) yang valid." };
      }
      const action = String(params.action || "").trim().toLowerCase();
      if (!ALLOWED_GROUP_ADMIN_ACTIONS.has(action)) {
        return { ok: false, error: `group_admin action '${params.action}' tidak didukung.` };
      }
      const cleanParams = { groupJid, action };
      if (Array.isArray(params.participants)) {
        cleanParams.participants = [
          ...new Set(params.participants.map((p) => normalizeUserTarget(p)).filter((p) => isValidWhatsAppJid(p)))
        ];
      }
      if (params.subject !== undefined) cleanParams.subject = String(params.subject).slice(0, 100);
      if (params.description !== undefined) cleanParams.description = String(params.description).slice(0, 1000);
      return {
        ok: true,
        targetChatJid: groupJid,
        snapshot: { tool, params: cleanParams }
      };
    }
  }

  return { ok: false, error: `Unsupported actionType: '${type}'` };
}

/**
 * Pure parser for `!gate` Owner command arguments:
 * - `!gate` / `!gate list` -> { subcommand: 'list' }
 * - `!gate <id>` / `!gate <id> info` -> { subcommand: 'info', id }
 * - `!gate <id> grant` -> { subcommand: 'grant', id }
 * - `!gate <id> veto [alasan]` -> { subcommand: 'veto', id, reason }
 */
export function parseGateCommandArgs(rawArgs = "") {
  const trimmed = String(rawArgs || "").trim();
  if (!trimmed) return { subcommand: "list" };

  const match = trimmed.match(/^(\S+)(?:\s+(\S+)(?:\s+([\s\S]*))?)?$/);
  if (!match) return { subcommand: "invalid", raw: trimmed };

  const first = match[1].toLowerCase();
  const second = (match[2] || "").toLowerCase();
  const rest = (match[3] || "").trim();

  if (first === "list") {
    return { subcommand: "list" };
  }

  if (/^\d+$/.test(first)) {
    const id = Number.parseInt(first, 10);
    if (!second || second === "info" || second === "show") {
      return { subcommand: "info", id };
    }
    if (second === "grant" || second === "approve") {
      return { subcommand: "grant", id };
    }
    if (second === "veto" || second === "reject" || second === "deny") {
      return { subcommand: "veto", id, reason: rest || null };
    }
    return { subcommand: "invalid", raw: trimmed, id };
  }

  return { subcommand: "invalid", raw: trimmed };
}

export function formatPendingApprovalsMessage(items = [], { prefix = "!", now = Date.now() } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return `🛂 *Owner Approval Gate:* Tidak ada permintaan \`pending\` saat ini.`;
  }

  const lines = [`*🛂 Owner Approval Gate — Pending (${items.length}):*`];
  for (const item of items) {
    const displayNo = item.slotNo ?? item.id;
    const remMs = Math.max(0, Number(item.expiresAt) - Number(now));
    const remLabel = formatDurationLabel(remMs);
    lines.push(
      `• *#${displayNo}* [\`${item.actionType}\`] — *${item.requesterRole}* (\`${item.requesterJid || "agent"}\`)\n` +
        `  Asal: \`${item.sourceChatJid || "-"}\` | Sisa TTL: *${remLabel}*\n` +
        `  Ringkasan: ${item.summary}`
    );
  }
  lines.push(``);
  lines.push(
    `_Gunakan \`${prefix}gate <no> grant\`, \`${prefix}gate <no> veto [alasan]\`, atau \`${prefix}gate <no>\` untuk melihat payload._`
  );
  return lines.join("\n");
}

export function formatApprovalDetailMessage(req, { prefix = "!", now = Date.now() } = {}) {
  if (!req) return `ℹ️ Request tidak ditemukan.`;
  const displayNo = req.slotNo ?? req.id;
  const remMs = Math.max(0, Number(req.expiresAt) - Number(now));
  const ttlLine =
    req.status === "pending"
      ? remMs > 0
        ? formatDurationLabel(remMs)
        : "kedaluwarsa"
      : `status: ${req.status}`;

  let prettyPayload = req.payloadJson || "{}";
  try {
    prettyPayload = JSON.stringify(JSON.parse(req.payloadJson), null, 2);
  } catch {}
  if (prettyPayload.length > 1200) {
    prettyPayload = prettyPayload.slice(0, 1200) + "\n...(terpotong)";
  }

  const lines = [
    `*🛂 Detail Approval Request #${displayNo}*`,
    `• *Status:* \`${req.status}\` (${ttlLine})`,
    `• *Pemohon:* \`${req.requesterJid || "agent"}\` [${req.requesterRole}]`,
    `• *Chat Asal:* \`${req.sourceChatJid || "-"}\``,
    `• *Tipe Aksi:* \`${req.actionType}\``,
    `• *Ringkasan:* ${req.summary}`,
    ...(req.vetoReason ? [`• *Alasan Veto:* ${req.vetoReason}`] : []),
    `• *Immutable Payload Snapshot:*`,
    "```json",
    prettyPayload,
    "```"
  ];
  if (req.status === "pending" && remMs > 0) {
    lines.push(`_Jalankan \`${prefix}gate ${displayNo} grant\` atau \`${prefix}gate ${displayNo} veto [alasan]\`._`);
  }
  return lines.join("\n");
}

/**
 * Async, Event-Driven Owner Approval Gate (`!gate`) running inside agent-daemon.
 * Follows the exact architectural pattern of MessageScheduler & OwnerAlertNotifier:
 * - Non-blocking request submission with immutable JSON payload snapshots & configurable TTL.
 * - Periodic stale-approval expiry sweeper.
 * - Atomic DB claim (`claimApprovalForGrant`) preventing double-execution on duplicate commands.
 * - Asynchronous background execution after Owner grant with full `audit_logs` lifecycle trail.
 */
export class ApprovalGate extends EventEmitter {
  constructor({
    db,
    config,
    gatewayCall,
    ownerAlerts = null,
    getSessionManager = null,
    scheduler = null,
    executeEscalatedPrompt = null,
    isPausedFn = null,
    logger = console,
    cleanupIntervalMs = 60000
  }) {
    super();
    this.db = db;
    this.config = config;
    this.gatewayCall = gatewayCall;
    this.ownerAlerts = ownerAlerts;
    this.getSessionManager = getSessionManager;
    this.scheduler = scheduler;
    this.executeEscalatedPrompt = executeEscalatedPrompt;
    this.isPausedFn = isPausedFn || (() => false);
    this.logger = logger;
    this.cleanupIntervalMs = cleanupIntervalMs;

    this._timer = null;
    this._inFlight = new Set();
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      try {
        this.expireStale(Date.now());
      } catch (err) {
        this.logger.warn?.({ err: err?.message }, "[approval-gate] Expiry sweep warning");
      }
    }, this.cleanupIntervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  expireStale(now = Date.now()) {
    const expired = this.db.expireStaleApprovals(now);
    if (expired > 0) {
      this.logger.info?.({ count: expired }, "[approval-gate] Expired stale pending approval requests");
      this.emit("expired", { count: expired, now });
    }
    return expired;
  }

  async waitForPendingExecutions() {
    if (this._inFlight.size === 0) return;
    await Promise.allSettled([...this._inFlight]);
  }

  _audit({
    actorJid = null,
    actorName = null,
    actorRole = "agent",
    sourceChatJid = null,
    targetChatJid = null,
    action,
    paramsSummary = null,
    outcome = "allowed",
    reason = null,
    sessionId = null
  }) {
    try {
      this.db?.recordAuditLog?.({
        actorJid,
        actorName,
        actorRole,
        sourceChatJid,
        targetChatJid: targetChatJid || sourceChatJid,
        channel: "gate",
        action,
        paramsSummary,
        outcome,
        reason,
        sessionId
      });
    } catch {}
  }

  /**
   * Submits a new approval request with an immutable structured payload snapshot.
   * Immediately persists to SQLite, logs `request_created`, alerts Owner DM, and returns
   * without blocking the calling turn.
   */
  async submitRequest({
    requesterJid = null,
    requesterName = null,
    requesterRole = "agent",
    sourceChatJid = null,
    sourceSessionId = null,
    actionType,
    summary,
    payload,
    ttlMs = null,
    now = Date.now()
  }) {
    const normRole = String(requesterRole || "agent").trim().toLowerCase();
    if (!VALID_REQUESTER_ROLES.has(normRole)) {
      return {
        ok: false,
        status: 400,
        error: `requesterRole tidak valid: '${requesterRole}' (harus 'mod', 'user', atau 'agent').`
      };
    }

    const cleanSummary = String(summary || "").trim();
    if (!cleanSummary) {
      return { ok: false, status: 400, error: "Ringkasan aksi ('summary') tidak boleh kosong." };
    }

    const validated = validateApprovalPayload(actionType, payload);
    if (!validated.ok) {
      return { ok: false, status: 400, error: validated.error };
    }

    // Expire stale requests first so quotas reflect truly live pending items
    this.db.expireStaleApprovals(now);

    const maxPerChat = this.config?.approvalMaxPendingPerChat ?? 5;
    const maxGlobal = this.config?.approvalMaxPendingGlobal ?? 25;

    const globalPending = this.db.countPendingApprovals({ now });
    if (globalPending >= maxGlobal) {
      return {
        ok: false,
        status: 429,
        error: `Antrean global approval gate penuh (${globalPending}/${maxGlobal}). Tunggu Owner memproses permintaan sebelumnya.`
      };
    }

    if (sourceChatJid) {
      const chatPending = this.db.countPendingApprovals({ sourceChatJid, now });
      if (chatPending >= maxPerChat) {
        return {
          ok: false,
          status: 429,
          error: `Kuota permintaan approval pending di chat ini penuh (${chatPending}/${maxPerChat}).`
        };
      }
    }

    const defaultTtl = this.config?.approvalDefaultTtlMs ?? 20 * 60 * 1000;
    const requestedTtl = ttlMs !== null && ttlMs !== undefined ? Number(ttlMs) : defaultTtl;
    const effectiveTtlMs = Number.isFinite(requestedTtl)
      ? Math.max(60000, Math.min(requestedTtl, 24 * 60 * 60 * 1000))
      : defaultTtl;

    // Serialize validated immutable snapshot immediately
    const payloadJson = JSON.stringify(validated.snapshot);

    const created = this.db.createApprovalRequest({
      requesterJid,
      requesterRole: normRole,
      sourceChatJid,
      sourceSessionId,
      actionType,
      summary: cleanSummary.slice(0, 300),
      payloadJson,
      ttlMs: effectiveTtlMs,
      now
    });

    this._audit({
      actorJid: created.requesterJid,
      actorName: requesterName,
      actorRole: created.requesterRole,
      sourceChatJid: created.sourceChatJid,
      targetChatJid: validated.targetChatJid || created.sourceChatJid,
      action: "request_created",
      paramsSummary: {
        requestId: created.id,
        slotNo: created.slotNo,
        actionType: created.actionType,
        summary: created.summary.slice(0, 140),
        expiresAt: created.expiresAt
      },
      outcome: "allowed",
      sessionId: created.sourceSessionId
    });

    const prefix = this.config?.commandPrefixes?.[0] || "!";
    const displayNo = created.slotNo ?? created.id;
    let alertResult = { sent: false, reason: "no_notifier" };
    if (this.ownerAlerts?.notifyApprovalRequest) {
      alertResult = await this.ownerAlerts.notifyApprovalRequest(created, {
        prefix,
        now,
        requesterName
      });
    } else if (this.ownerAlerts?.notify) {
      alertResult = await this.ownerAlerts.notify({
        category: "approval_gate",
        severity: "info",
        title: `Approval Request #${displayNo} (${created.actionType})`,
        actorName: requesterName,
        actorJid: created.requesterJid,
        actorRole: created.requesterRole,
        sourceChatJid: created.sourceChatJid,
        targetChatJid: validated.targetChatJid || created.sourceChatJid,
        detail: `${created.summary} | Ketik ${prefix}gate ${displayNo} grant / ${prefix}gate ${displayNo} veto`,
        dedupKey: `approval:${created.id}`
      });
    }

    this.emit("request_created", { request: created, alertResult });
    return { ok: true, status: 200, request: created, ownerNotified: Boolean(alertResult?.sent) };
  }

  listPending(now = Date.now()) {
    this.db.expireStaleApprovals(now);
    return this.db.listPendingApprovals(now);
  }

  getRequest(slotNo) {
    return this.db.getApprovalRequestBySlot
      ? this.db.getApprovalRequestBySlot(slotNo)
      : this.db.getApprovalRequest(slotNo);
  }

  /**
   * Vetoes a pending approval request atomically by its sequential slotNo, logs `request_vetoed`,
   * frees the slot for future requests, and notifies the requester's source chat concisely.
   */
  async vetoRequest(slotNo, { reason = null, ownerJid = null, ownerName = null, ownerChatJid = null, now = Date.now() } = {}) {
    const cleanReason = reason ? String(reason).trim().slice(0, 300) : null;
    const vetoed = this.db.vetoApprovalRequest(slotNo, cleanReason, now);
    if (!vetoed) {
      const existing = this.getRequest(slotNo);
      if (!existing) {
        return { ok: false, reason: "not_found", error: `Request #${slotNo} tidak ditemukan.` };
      }
      if (existing.status === "pending" && existing.expiresAt <= now) {
        this.db.expireStaleApprovals(now);
        return {
          ok: false,
          reason: "expired",
          currentStatus: "expired",
          error: `Request #${slotNo} sudah kedaluwarsa (expired).`
        };
      }
      return {
        ok: false,
        reason: `already_${existing.status}`,
        currentStatus: existing.status,
        error: `Request #${slotNo} tidak dapat di-veto karena statusnya sudah \`${existing.status}\`.`
      };
    }

    const displayNo = vetoed.slotNo ?? vetoed.id;
    this._audit({
      actorJid: ownerJid,
      actorName: ownerName,
      actorRole: "owner",
      sourceChatJid: ownerChatJid || vetoed.sourceChatJid,
      targetChatJid: vetoed.sourceChatJid,
      action: "request_vetoed",
      paramsSummary: {
        requestId: vetoed.id,
        slotNo: displayNo,
        actionType: vetoed.actionType,
        summary: vetoed.summary.slice(0, 140),
        vetoReason: cleanReason
      },
      outcome: "denied",
      reason: cleanReason || "vetoed_by_owner",
      sessionId: vetoed.sourceSessionId
    });

    // Notify requester / source chat concisely (skip duplicate if Owner ran !gate directly inside the same chat)
    const shouldNotifySource =
      Boolean(vetoed.sourceChatJid) &&
      Boolean(this.gatewayCall) &&
      (!ownerChatJid || !areEquivalentChats(ownerChatJid, vetoed.sourceChatJid, this.db));

    if (shouldNotifySource) {
      const msgLines = [
        `🚫 *Permintaan Persetujuan #${displayNo} Ditolak Owner*`,
        `• *Aksi:* ${vetoed.summary}`
      ];
      if (cleanReason) msgLines.push(`• *Alasan:* ${cleanReason}`);
      await this.gatewayCall("send_message", {
        to: vetoed.sourceChatJid,
        text: msgLines.join("\n")
      }).catch((err) => {
        this.logger.warn?.({ err: err?.message, requestId: vetoed.id, slotNo: displayNo }, "[approval-gate] Failed sending veto notice");
      });
    }

    this.emit("request_vetoed", { request: vetoed });
    return { ok: true, request: vetoed };
  }

  /**
   * Atomically claims a pending approval request by its active sequential slotNo and triggers
   * async background execution. Never blocks waiting for execution to complete; double-grants
   * are deterministically rejected.
   */
  grantRequest(slotNo, { ownerJid = null, ownerName = null, ownerChatJid = null, now = Date.now() } = {}) {
    const claimed = this.db.claimApprovalForGrant(slotNo, now);
    if (!claimed) {
      const existing = this.getRequest(slotNo);
      if (!existing) {
        return { ok: false, reason: "not_found", error: `Request #${slotNo} tidak ditemukan.` };
      }
      if (existing.status === "pending" && existing.expiresAt <= now) {
        this.db.expireStaleApprovals(now);
        return {
          ok: false,
          reason: "expired",
          currentStatus: "expired",
          error: `Request #${slotNo} sudah kedaluwarsa (expired) dan tidak dapat disetujui.`
        };
      }
      return {
        ok: false,
        reason: `already_${existing.status}`,
        currentStatus: existing.status,
        error: `Request #${slotNo} tidak dapat disetujui karena statusnya sudah \`${existing.status}\`.`
      };
    }

    const displayNo = claimed.slotNo ?? claimed.id;
    this._audit({
      actorJid: ownerJid,
      actorName: ownerName,
      actorRole: "owner",
      sourceChatJid: ownerChatJid || claimed.sourceChatJid,
      targetChatJid: claimed.sourceChatJid,
      action: "request_granted",
      paramsSummary: {
        requestId: claimed.id,
        slotNo: displayNo,
        actionType: claimed.actionType,
        summary: claimed.summary.slice(0, 140)
      },
      outcome: "allowed",
      sessionId: claimed.sourceSessionId
    });

    this.emit("request_granted", { request: claimed });

    // Dispatch execution asynchronously in the background (never blocks !gate turn)
    let resolveExec;
    const executionPromise = new Promise((resolve) => {
      resolveExec = resolve;
    });
    this._inFlight.add(executionPromise);

    setImmediate(async () => {
      try {
        const outcome = await this._executeGrantedRequest(claimed, {
          ownerJid,
          ownerName,
          ownerChatJid
        });
        resolveExec(outcome);
      } catch (err) {
        resolveExec({ ok: false, error: err instanceof Error ? err.message : String(err) });
      } finally {
        this._inFlight.delete(executionPromise);
      }
    });

    return { ok: true, request: claimed, executionPromise };
  }

  async _executeGrantedRequest(claimed, { ownerJid = null, ownerName = null, ownerChatJid = null } = {}) {
    let ok = false;
    let resultText = "";
    let errorMessage = null;
    let targetChatJid = claimed.sourceChatJid || null;

    try {
      let parsedPayload = null;
      try {
        parsedPayload = JSON.parse(claimed.payloadJson);
      } catch {
        throw new Error("Snapshot payload_json korup / tidak valid.");
      }

      const recheck = validateApprovalPayload(claimed.actionType, parsedPayload);
      if (!recheck.ok) {
        throw new Error(`Validasi snapshot gagal: ${recheck.error}`);
      }
      const snapshot = recheck.snapshot;
      if (recheck.targetChatJid) targetChatJid = recheck.targetChatJid;

      if (claimed.actionType === "cross_chat_send") {
        if (!this.gatewayCall) throw new Error("Gateway IPC tidak tersedia.");
        const sendRes = await this.gatewayCall("send_message", {
          to: snapshot.to,
          text: snapshot.text,
          mentions: snapshot.mentions || []
        });
        const msgId = sendRes?.messageId || sendRes?.messageIds?.[0] || null;
        resultText = `Pesan berhasil dikirim ke \`${snapshot.to}\`${msgId ? ` (id: \`${msgId}\`)` : ""}.`;
        ok = true;
      } else if (claimed.actionType === "tool_action") {
        const execRes = await this._dispatchToolAction(snapshot, {
          claimed,
          ownerJid,
          ownerName
        });
        resultText = execRes.summary;
        if (execRes.targetChatJid) targetChatJid = execRes.targetChatJid;
        ok = true;
      } else if (claimed.actionType === "escalated_prompt") {
        const execRes = await this._dispatchEscalatedPrompt(snapshot, {
          claimed,
          ownerJid,
          ownerName
        });
        if (!execRes?.ok) {
          throw new Error(execRes?.error || "Eksekusi escalated_prompt gagal.");
        }
        resultText = String(execRes.output || "Tugas selesai dieksekusi.").trim();
        ok = true;
      } else {
        throw new Error(`action_type tidak didukung: ${claimed.actionType}`);
      }
    } catch (err) {
      ok = false;
      errorMessage = err instanceof Error ? err.message : String(err);
      this.logger.error?.(
        { err: errorMessage, requestId: claimed.id, actionType: claimed.actionType },
        "[approval-gate] Granted request execution failed"
      );
    }

    const finalStatus = ok ? "executed" : "failed";
    const finalized = this.db.markApprovalResult(claimed.id, finalStatus, Date.now());
    const displayNo = claimed.slotNo ?? claimed.id;

    this._audit({
      actorJid: ownerJid,
      actorName: ownerName,
      actorRole: "owner",
      sourceChatJid: ownerChatJid || claimed.sourceChatJid,
      targetChatJid: targetChatJid || claimed.sourceChatJid,
      action: "request_executed",
      paramsSummary: {
        requestId: claimed.id,
        slotNo: displayNo,
        actionType: claimed.actionType,
        status: finalStatus,
        resultPreview: ok ? resultText.slice(0, 160) : null
      },
      outcome: ok ? "allowed" : "error",
      reason: ok ? null : errorMessage,
      sessionId: claimed.sourceSessionId
    });

    // 1. Send outcome to source_chat_jid
    if (claimed.sourceChatJid && this.gatewayCall) {
      const sourceText = ok
        ? `✅ *Permintaan Persetujuan #${displayNo} Disetujui & Selesai*\n• *Aksi:* ${claimed.summary}\n• *Hasil:* ${resultText.slice(0, 2500)}`
        : `❌ *Permintaan Persetujuan #${displayNo} Gagal Dieksekusi*\n• *Aksi:* ${claimed.summary}\n• *Error:* ${errorMessage}`;
      await this.gatewayCall("send_message", {
        to: claimed.sourceChatJid,
        text: sourceText
      }).catch(() => {});
    }

    // 2. Send brief confirmation to Owner (unless Owner is already in source_chat_jid)
    const confirmTo = ownerChatJid || this.ownerAlerts?.getPrimaryOwnerJid?.() || null;
    if (
      confirmTo &&
      this.gatewayCall &&
      (!claimed.sourceChatJid || !areEquivalentChats(confirmTo, claimed.sourceChatJid, this.db))
    ) {
      const ownerMsg = ok
        ? `✅ *Gate #${displayNo} selesai dieksekusi* (\`${claimed.actionType}\` untuk \`${claimed.sourceChatJid || "-"}\`).\n• *Ringkasan:* ${resultText.slice(0, 300)}`
        : `❌ *Gate #${displayNo} gagal dieksekusi* (\`${claimed.actionType}\`).\n• *Error:* ${errorMessage}`;
      await this.gatewayCall("send_message", {
        to: confirmTo,
        text: ownerMsg,
        ephemeral: true
      }).catch(() => {});
    }

    const eventPayload = {
      request: finalized || { ...claimed, status: finalStatus },
      ok,
      result: ok ? resultText : null,
      error: ok ? null : errorMessage
    };
    this.emit("request_executed", eventPayload);
    return eventPayload;
  }

  async _dispatchToolAction(snapshot, { claimed, ownerJid }) {
    const { tool, params } = snapshot;

    if (tool === "admin_settings") {
      const action = params.action;
      const targetChat = params.chatJid || claimed.sourceChatJid;

      if (action === "mute" || action === "unmute") {
        if (!targetChat) throw new Error("chatJid target tidak tersedia.");
        this.db.upsertChatSettings(targetChat, { muted: action === "mute" });
        return {
          targetChatJid: targetChat,
          summary: `Chat \`${targetChat}\` berhasil di-${action}.`
        };
      }
      if (action === "blockuser") {
        const targetRole = resolveSenderRole({ senderJid: params.userJid }, { config: this.config, db: this.db });
        if (targetRole.isOwner) {
          throw new Error("Security Violation: Owner Bot tidak dapat diblokir.");
        }
        this.db.blockUser(params.userJid, params.reason || `Approved via !gate #${claimed.id}`);
        return {
          targetChatJid: params.userJid,
          summary: `User \`${params.userJid}\` berhasil diblokir secara global.`
        };
      }
      if (action === "unblockuser") {
        const ok = this.db.unblockUser(params.userJid);
        return {
          targetChatJid: params.userJid,
          summary: ok
            ? `Blokir untuk \`${params.userJid}\` telah dicabut.`
            : `User \`${params.userJid}\` tidak berada di daftar blokir.`
        };
      }
      if (action === "set_model") {
        if (!targetChat) throw new Error("chatJid target tidak tersedia.");
        const preset = MODEL_SHORTCUTS[params.model.toLowerCase()];
        const parsed = preset || parseModelCommandArgs([params.model, params.effort || ""]);
        this.db.upsertChatSettings(targetChat, { model: parsed.model, effort: parsed.effort });
        return {
          targetChatJid: targetChat,
          summary: `Model chat \`${targetChat}\` diubah ke \`${parsed.model}\`${parsed.effort ? ` (effort: ${parsed.effort})` : ""}.`
        };
      }
      if (action === "reset_model") {
        if (!targetChat) throw new Error("chatJid target tidak tersedia.");
        this.db.upsertChatSettings(targetChat, { model: null, effort: null });
        return {
          targetChatJid: targetChat,
          summary: `Model chat \`${targetChat}\` dikembalikan ke default global.`
        };
      }
      if (action === "set_access_mode") {
        this.db.setSystemSetting("access_mode", params.mode);
        return { summary: `Mode akses global diubah ke \`${params.mode}\`.` };
      }
      if (action === "whitelist_allow" || action === "whitelist_disallow") {
        if (!targetChat) throw new Error("chatJid target tidak tersedia.");
        const allow = action === "whitelist_allow";
        this.db.upsertChatSettings(targetChat, allow ? { allowed: true, muted: false } : { allowed: false });
        return {
          targetChatJid: targetChat,
          summary: `Chat \`${targetChat}\` ${allow ? "ditambahkan ke" : "dihapus dari"} whitelist.`
        };
      }
      if (action === "set_ttl") {
        if (params.ttl === "reset") {
          this.db.deleteSystemSetting("session_ttl_ms");
        } else {
          const ms = parseDurationMs(params.ttl);
          if (ms === null) throw new Error(`Durasi TTL tidak valid: '${params.ttl}'.`);
          this.db.setSystemSetting("session_ttl_ms", String(ms));
        }
        this.getSessionManager?.()?.refreshAllTtlTimers?.();
        return { summary: `Session TTL diperbarui ke \`${params.ttl}\`.` };
      }
      if (action === "set_alerts") {
        this.db.setSystemSetting("owner_alerts_enabled", params.enabled ? "true" : "false");
        return { summary: `Owner DM alerts diubah ke \`${params.enabled ? "ON" : "OFF"}\`.` };
      }
      if (action === "set_groupstatus") {
        if (!targetChat) throw new Error("chatJid target tidak tersedia.");
        const mapped = params.policy === "off" ? "disabled" : params.policy === "reset" ? null : params.policy;
        this.db.upsertChatSettings(targetChat, { groupStatusPolicy: mapped });
        return {
          targetChatJid: targetChat,
          summary: `Kebijakan groupstatus \`${targetChat}\` diubah ke \`${mapped || "default"}\`.`
        };
      }
      if (action === "set_trigger") {
        if (!targetChat || !targetChat.endsWith("@g.us")) {
          throw new Error("set_trigger membutuhkan group JID (@g.us).");
        }
        this.db.setGroupTrigger(targetChat, {
          welcomeEnabled: params.welcomeEnabled,
          welcomeTemplate: params.welcomeTemplate,
          goodbyeEnabled: params.goodbyeEnabled,
          goodbyeTemplate: params.goodbyeTemplate,
          updatedBy: ownerJid || "owner"
        });
        return {
          targetChatJid: targetChat,
          summary: `Trigger welcome/goodbye grup \`${targetChat}\` diperbarui.`
        };
      }
      if (action === "reset_trigger") {
        if (!targetChat || !targetChat.endsWith("@g.us")) {
          throw new Error("reset_trigger membutuhkan group JID (@g.us).");
        }
        this.db.deleteGroupTrigger(targetChat);
        return {
          targetChatJid: targetChat,
          summary: `Trigger grup \`${targetChat}\` direset.`
        };
      }
    }

    if (tool === "admin_roles") {
      if (params.action === "add_mod") {
        const rec = this.db.upsertBotRole({
          userJid: params.userJid,
          role: "mod",
          scopeType: params.scopeType,
          allowedChats: params.allowedChats,
          addedBy: ownerJid || "owner",
          note: params.note || `Approved via !gate #${claimed.id}`
        });
        return {
          targetChatJid: rec.userJid,
          summary: `Mod Bot \`${rec.userJid}\` ditambahkan (scope: ${rec.scopeType}).`
        };
      }
      if (params.action === "set_scope") {
        const updated = this.db.updateBotRoleScope(params.userJid, {
          scopeType: params.scopeType,
          allowedChats: params.allowedChats
        });
        if (!updated) throw new Error(`Mod '${params.userJid}' tidak ditemukan.`);
        return {
          targetChatJid: updated.userJid,
          summary: `Scope Mod \`${updated.userJid}\` diperbarui ke ${updated.scopeType}.`
        };
      }
      if (params.action === "remove_mod") {
        const ok = this.db.revokeBotRole(params.userJid);
        return {
          targetChatJid: params.userJid,
          summary: ok
            ? `Peran Mod Bot \`${params.userJid}\` dicabut.`
            : `\`${params.userJid}\` bukan Mod Bot aktif.`
        };
      }
    }

    if (tool === "admin_sessions") {
      const sm = this.getSessionManager?.();
      if (!sm) throw new Error("SessionManager tidak tersedia.");
      const ended = await sm.cancelOrEndSession({
        sessionId: params.sessionId,
        senderJid: ownerJid || "owner",
        chatJid: claimed.sourceChatJid,
        isOwner: true,
        actorRole: "owner"
      });
      return {
        summary:
          ended > 0
            ? `Sesi \`${params.sessionId}\` berhasil dihentikan (${ended}).`
            : `Sesi \`${params.sessionId}\` tidak ditemukan atau sudah berakhir.`
      };
    }

    if (tool === "schedule_message") {
      if (!this.scheduler) throw new Error("MessageScheduler tidak tersedia.");
      const res = this.scheduler.schedule({
        chatJid: params.to,
        createdByJid: ownerJid || claimed.requesterJid || "owner",
        createdByName: `Gate #${claimed.id}`,
        text: params.text,
        mentions: params.mentions || [],
        runAt: params.runAt,
        delaySeconds: params.delaySeconds,
        recurrence: params.recurrence || "once",
        isOwner: true
      });
      if (!res.ok) throw new Error(res.error || "Gagal menjadwalkan pesan.");
      return {
        targetChatJid: params.to,
        summary: `Jadwal \`${res.schedule.id}\` dibuat untuk \`${params.to}\`.`
      };
    }

    if (tool === "group_admin") {
      if (!this.gatewayCall) throw new Error("Gateway IPC tidak tersedia.");
      const res = await this.gatewayCall("group_admin", params, 30000);
      if (res?.ok === false) throw new Error(res.error || "Gagal menjalankan aksi group_admin.");
      return {
        targetChatJid: params.groupJid,
        summary: `Aksi \`${params.action}\` pada grup \`${params.groupJid}\` berhasil dijalankan.`
      };
    }

    throw new Error(`Tool action tidak dikenal: ${tool}`);
  }

  async _dispatchEscalatedPrompt(snapshot, { claimed, ownerJid, ownerName }) {
    if (typeof this.executeEscalatedPrompt === "function") {
      return this.executeEscalatedPrompt({
        request: claimed,
        snapshot,
        ownerJid,
        ownerName
      });
    }

    const sm = this.getSessionManager?.();
    if (!sm || typeof sm.executeApprovedPrompt !== "function") {
      throw new Error("SessionManager tidak mendukung executeApprovedPrompt.");
    }
    if (this.isPausedFn() || sm.isPaused?.()) {
      throw new Error("Agent daemon sedang paused (wa-gateway offline).");
    }

    return sm.executeApprovedPrompt({
      request: claimed,
      snapshot,
      ownerJid,
      ownerName
    });
  }
}

export default ApprovalGate;
