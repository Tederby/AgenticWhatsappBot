import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import {
  canModifyMemory,
  normalizeCategory,
  normalizeMemoryKey,
  normalizeTriggers,
  validateMemoryContent
} from "./memory-engine.js";
import { MessageScheduler } from "./scheduler.js";
import { isDeniedPath, resolveRealPathSafe } from "./sandbox-guard-hook.js";
import { downloadSafeRemoteImage, fetchSourceItems } from "./announcer/feed-fetcher.js";
import { computeNextAnnouncerRunAt } from "./announcer/policy.js";
import { deliverAnnouncementToTarget } from "./announcer/publisher.js";
import {
  areEquivalentChats,
  canAccessTargetChat,
  computeEffectiveTier,
  expandEquivalentJids,
  getOwnerPrivateDmJids,
  isChatInModScope,
  isOwnerPrivateDm,
  isValidWhatsAppJid,
  normalizeJidLower,
  normalizeSessionTier,
  resolveSenderRole
} from "../shared/rbac.js";
import { MODEL_SHORTCUTS, parseDurationMs, parseModelCommandArgs } from "../shared/config.js";

/**
 * Checks that `targetPath` strictly resides inside one of the allowed base directories
 * (enforcing path.sep boundary to prevent prefix bypass like `sandbox_evil/`).
 */
export function isPathInsideAny(targetPath, allowedBases, rootDir) {
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);

  for (const base of allowedBases) {
    if (!base) continue;
    const resolvedBase = path.resolve(base);
    if (resolved === resolvedBase || resolved.startsWith(resolvedBase + path.sep)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Authenticated Loopback HTTP Bridge hosted by agent-daemon for wa-mcp-server.js
 * and sandbox-guard-hook.js.
 *
 * Security Invariants (v2.2):
 * - Every agy process receives a unique Bearer token bound to (sessionId, chatJid, sessionTier, sandboxDir).
 * - EVERY tool call is authorized per-turn via `effectiveTier = min(sessionTier, turnSender.botRole)`.
 * - Non-owner turns inside Owner Shared (`!eai`) sessions deterministically downgrade to `sandboxed` (or `mod`).
 * - Cross-chat sends NEVER bind target messages to the source session's reply listener (prevents session hijack).
 * - Sensitive, cross-chat, moderation, and denied actions are recorded in SQLite `audit_logs` & alert Owner DM.
 */
export class BridgeServer {
  constructor({
    config,
    db,
    gatewayCall,
    getDaemonStatus,
    scheduler = null,
    getSessionManager = null,
    getAnnouncerEngine = null,
    ownerAlerts = null,
    approvalGate = null,
    logger = console
  }) {
    this.config = config;
    this.db = db;
    this.gatewayCall = gatewayCall;
    this.getDaemonStatus = getDaemonStatus;
    this.scheduler =
      scheduler || (db ? new MessageScheduler({ db, config, gatewayCall, logger }) : null);
    this.getSessionManager = getSessionManager;
    this.getAnnouncerEngine = getAnnouncerEngine;
    this.ownerAlerts = ownerAlerts;
    this.approvalGate = approvalGate;
    this.logger = logger;

    this.tokens = new Map();
    this.server = null;
  }

  registerToken(token, meta = {}) {
    const sessionTier = normalizeSessionTier(meta.sessionTier, {
      isElevated: Boolean(meta.isElevated),
      ownerOnly: Boolean(meta.ownerOnly)
    });
    this.tokens.set(token, {
      bound: Boolean(meta.bound),
      sessionId: meta.sessionId || null,
      chatJid: meta.chatJid || null,
      isOwner: Boolean(meta.isOwner),
      isElevated: Boolean(meta.isElevated),
      ownerOnly: Boolean(meta.ownerOnly),
      sessionTier,
      sandboxDir: meta.sandboxDir || null,
      announcerContext: meta.announcerContext || null,
      activeFeedback: meta.activeFeedback || null,
      turnSender: null,
      reconCount: 0,
      approvalRequestCount: 0,
      disabled: Boolean(meta.disabled)
    });
  }

  bindToken(token, scope) {
    const existing = this.tokens.get(token) || {};
    const sessionTier = normalizeSessionTier(scope.sessionTier, {
      isElevated: Boolean(scope.isElevated),
      ownerOnly: Boolean(scope.ownerOnly)
    });
    this.tokens.set(token, {
      ...existing,
      bound: true,
      disabled: false,
      sessionId: scope.sessionId,
      chatJid: scope.chatJid,
      isOwner: Boolean(scope.isOwner),
      isElevated: Boolean(scope.isElevated),
      ownerOnly: Boolean(scope.ownerOnly),
      sessionTier,
      sandboxDir: scope.sandboxDir || existing.sandboxDir || null,
      announcerContext: scope.announcerContext !== undefined ? scope.announcerContext : existing.announcerContext || null
    });
  }

  setTokenFeedback(token, feedbackController) {
    const entry = this.tokens.get(token);
    if (entry) entry.activeFeedback = feedbackController;
  }

  /**
   * Binds the verified sender identity of the CURRENT turn (critical for collaborative sessions
   * AND Shared Elevated `!eai` sessions so non-owners can NEVER inherit Owner or Group Admin rights!).
   */
  setTokenTurnSender(token, senderMeta) {
    const entry = this.tokens.get(token);
    if (entry) {
      entry.turnSender = senderMeta || null;
      entry.reconCount = 0;
      entry.approvalRequestCount = 0;
    }
  }

  setTokenDisabled(token, disabled) {
    const entry = this.tokens.get(token);
    if (entry) entry.disabled = Boolean(disabled);
  }

  revokeToken(token) {
    this.tokens.delete(token);
  }

  _authenticate(req) {
    const authHeader = String(req.headers["authorization"] || "").trim();
    if (!authHeader.toLowerCase().startsWith("bearer ")) {
      return { ok: false, status: 401, error: "Unauthorized: Missing Bearer token" };
    }
    const token = authHeader.slice(7).trim();
    const ctx = this.tokens.get(token);
    if (!ctx) {
      return { ok: false, status: 401, error: "Unauthorized: Invalid or revoked session token" };
    }
    if (!ctx.bound) {
      return { ok: false, status: 403, error: "Forbidden: Standby token is not bound to an active session" };
    }
    return { ok: true, ctx };
  }

  /**
   * Computes deterministic effective privilege for the CURRENT turn.
   * Never trusts `ctx.isElevated` alone — always intersects with verified `ctx.turnSender`.
   */
  _getEffectiveAuth(ctx) {
    const sessionTier = normalizeSessionTier(ctx.sessionTier, {
      isElevated: ctx.isElevated,
      ownerOnly: ctx.ownerOnly
    });

    const sender = ctx.turnSender || null;
    const roleInfo = sender
      ? resolveSenderRole(sender, { config: this.config, db: this.db })
      : { role: "user", isOwner: false, isMod: false, scopeType: "none", allowedChats: [], modRecord: null };

    const effectiveTier = computeEffectiveTier(sessionTier, roleInfo.role);

    return {
      sessionTier,
      turnRole: roleInfo.role,
      isOwnerTurn: roleInfo.isOwner,
      isModTurn: roleInfo.isMod,
      effectiveTier,
      modScope: roleInfo.isMod
        ? { scopeType: roleInfo.scopeType, allowedChats: roleInfo.allowedChats }
        : null,
      sender: sender || { senderJid: null, senderLid: null, senderName: null, isOwner: false }
    };
  }

  _audit(ctx, eff, { targetChatJid = null, channel = "mcp", action, paramsSummary = null, outcome = "allowed", reason = null }) {
    try {
      this.db?.recordAuditLog?.({
        actorJid: eff?.sender?.senderJid || eff?.sender?.senderLid || null,
        actorName: eff?.sender?.senderName || null,
        actorRole: eff?.turnRole || "user",
        sourceChatJid: ctx?.chatJid || null,
        targetChatJid: targetChatJid || ctx?.chatJid || null,
        channel,
        action,
        paramsSummary,
        outcome,
        reason,
        sessionId: ctx?.sessionId || null
      });
    } catch {}
  }

  _notifyOwnerIfNeeded(ctx, eff, { category = "ops", severity = "info", title, targetChatJid = null, detail = "" }) {
    if (!this.ownerAlerts) return;
    this.ownerAlerts
      .notify({
        category,
        severity,
        title,
        actorName: eff?.sender?.senderName || null,
        actorJid: eff?.sender?.senderJid || eff?.sender?.senderLid || null,
        actorRole: eff?.turnRole || "user",
        sourceChatJid: ctx?.chatJid || null,
        targetChatJid: targetChatJid || ctx?.chatJid || null,
        detail
      })
      .catch(() => {});
  }

  _checkChatScope(ctx, targetJid, eff = null) {
    const auth = eff || this._getEffectiveAuth(ctx);
    const check = canAccessTargetChat({
      effectiveTier: auth.effectiveTier,
      sessionChatJid: ctx.chatJid,
      targetChatJid: targetJid,
      modScope: auth.modScope,
      config: this.config,
      db: this.db
    });
    return check.ok ? null : check.reason;
  }

  _isSameChat(ctx, rowChatJid, rowChatAlt = null) {
    const ctxChat = String(ctx.chatJid || "").trim().toLowerCase();
    if (!ctxChat) return false;
    const candidates = [rowChatJid, rowChatAlt]
      .map((v) => String(v || "").trim().toLowerCase())
      .filter(Boolean);
    if (candidates.length === 0) return false;
    return candidates.some((c) => areEquivalentChats(ctxChat, c, this.db));
  }

  _recordOutboundIfSameChat(ctx, eff, to, messageIds, meta = {}) {
    const ids = Array.isArray(messageIds) ? messageIds.filter(Boolean) : messageIds ? [messageIds] : [];
    const sameChat = areEquivalentChats(to, ctx.chatJid, this.db);
    if (sameChat) {
      if (ctx.activeFeedback) {
        ctx.activeFeedback.recordOutbound(ids, meta);
      } else {
        for (const id of ids) this.db?.bindBotMessageToSession(id, ctx.sessionId, to);
      }
      return;
    }

    // Cross-chat outbound message:
    // NEVER bind to source session's reply listener or edit with source session's footer (prevents CRIT-03 hijack!).
    this._audit(ctx, eff, {
      targetChatJid: to,
      action: `cross_chat_${meta.kind || "send"}`,
      paramsSummary: { to, kind: meta.kind, preview: meta.text ? String(meta.text).slice(0, 80) : null },
      outcome: "allowed"
    });
    if (eff.turnRole === "mod") {
      this._notifyOwnerIfNeeded(ctx, eff, {
        category: "mod_cross_chat",
        severity: "info",
        title: `Mod mengirim ${meta.kind || "pesan"} lintas-chat`,
        targetChatJid: to,
        detail: meta.text ? String(meta.text).slice(0, 120) : `kind=${meta.kind || "message"}`
      });
    }
  }

  _resolveAllowedMediaPath(ctx, filePath, eff = null) {
    const auth = eff || this._getEffectiveAuth(ctx);
    const isOwnerFull = auth.effectiveTier === "owner";

    // Only verified Owner turns may reference raw temp/media or global sandboxDir.
    // Sandboxed & Mod turns are strictly confined to their OWN session sandboxDir (staged inbox/ + workspace).
    const allowedBases = isOwnerFull
      ? [this.config.sandboxDir, this.config.tempMediaDir]
      : [ctx.sandboxDir];

    const baseRoot = isOwnerFull ? this.config.rootDir : ctx.sandboxDir || this.config.sandboxDir;
    const candidate =
      isPathInsideAny(filePath, allowedBases, baseRoot) ||
      (isOwnerFull ? isPathInsideAny(filePath, allowedBases, this.config.rootDir) : null);
    if (!candidate) return null;

    const real = resolveRealPathSafe(candidate, baseRoot);
    if (!real) return null;
    const realAllowedBases = allowedBases
      .filter(Boolean)
      .map((b) => resolveRealPathSafe(b, this.config.rootDir) || path.resolve(b));
    const safeReal = isPathInsideAny(real, realAllowedBases, baseRoot);
    if (!safeReal) return null;

    if (!isOwnerFull) {
      const denied = isDeniedPath(safeReal, {
        botRoot: this.config.rootDir,
        sandboxDir: ctx.sandboxDir,
        denyBotKitchen: true
      });
      if (denied) return null;
    }

    return safeReal;
  }

  _mediaBoundaryError(ctx, label = "Media", filePath = "", eff = null) {
    const auth = eff || this._getEffectiveAuth(ctx);
    const hintDir =
      auth.effectiveTier === "owner" ? this.config.sandboxDir : ctx.sandboxDir || this.config.sandboxDir;
    return `Security Violation: ${label} path '${filePath}' berada di luar batas sandbox sesi. Simpan atau salin file ke '${hintDir}' lalu panggil ulang tool ini.`;
  }

  _readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 2 * 1024 * 1024) {
          reject(new Error("Request body too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          reject(new Error("Invalid JSON body"));
        }
      });
      req.on("error", reject);
    });
  }

  _json(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }

  async _handleRequest(req, res) {
    const remoteIp = req.socket.remoteAddress;
    if (remoteIp !== "127.0.0.1" && remoteIp !== "::1" && remoteIp !== "::ffff:127.0.0.1") {
      return this._json(res, 403, { error: "Access Denied: Localhost only" });
    }

    const auth = this._authenticate(req);
    if (!auth.ok) {
      return this._json(res, auth.status, { error: auth.error });
    }
    const { ctx } = auth;
    const eff = this._getEffectiveAuth(ctx);
    const { method, url } = req;

    try {
      // Internal read-only endpoint queried by sandbox-guard-hook.js on EVERY tool call
      if (method === "GET" && url === "/internal/turn-policy") {
        const isAnnouncerTier =
          eff.effectiveTier === "announcer_setup" || eff.effectiveTier === "announcer_runtime";
        const allowShell =
          !isAnnouncerTier && !(eff.sessionTier === "owner_shared" && eff.effectiveTier !== "owner");
        return this._json(res, 200, {
          ok: true,
          sessionId: ctx.sessionId,
          chatJid: ctx.chatJid,
          sessionTier: eff.sessionTier,
          turnRole: eff.turnRole,
          effectiveTier: eff.effectiveTier,
          sandboxDir: ctx.sandboxDir,
          botRoot: this.config.rootDir,
          denyBotKitchen: eff.effectiveTier !== "owner",
          allowWriteOutsideSandbox: eff.effectiveTier === "owner",
          allowShell
        });
      }

      if (method === "GET" && url === "/status") {
        // Regular sandboxed & announcer users must not inspect global bot telemetry
        if (eff.effectiveTier !== "owner" && eff.effectiveTier !== "mod") {
          this._audit(ctx, eff, { action: "wa_status", outcome: "denied", reason: "requires_mod_or_owner" });
          return this._json(res, 403, {
            error: "Security Violation: wa_status hanya tersedia untuk Mod Bot atau Owner Bot."
          });
        }

        const status = this.getDaemonStatus ? await this.getDaemonStatus() : { ok: true };
        if (eff.effectiveTier === "mod") {
          return this._json(res, 200, {
            ok: true,
            scope: eff.modScope?.scopeType || "global",
            daemon: {
              status: status?.daemon?.status,
              uptimeSeconds: status?.daemon?.uptimeSeconds,
              activeSessions: status?.daemon?.activeSessions,
              maxActiveSessions: status?.daemon?.maxActiveSessions,
              sessionTtlLabel: status?.daemon?.sessionTtlLabel
            },
            gateway: {
              state: status?.gateway?.state,
              effectiveBotMode: status?.gateway?.effectiveBotMode
            },
            database: {
              chats: status?.database?.chats,
              mutedChats: status?.database?.mutedChats,
              pendingSchedules: status?.database?.pendingSchedules,
              memories: status?.database?.memories
            }
          });
        }
        return this._json(res, 200, status);
      }

      if (method !== "POST") {
        return this._json(res, 404, { error: "Not found" });
      }

      const body = await this._readJsonBody(req);

      // Internal audit hook callback from sandbox-guard-hook.js
      if (url === "/internal/hook-audit") {
        const toolName = String(body.toolName || "unknown");
        const target = String(body.target || "").slice(0, 180);
        const reason = String(body.reason || "denied_by_hook");
        const failClosed = Boolean(body.failClosed);
        const policyError = body.policyError ? String(body.policyError).slice(0, 80) : null;
        this._audit(ctx, eff, {
          channel: "hook",
          action: `hook_deny:${toolName}`,
          paramsSummary: {
            toolName,
            target,
            sessionTier: eff.sessionTier,
            effectiveTier: eff.effectiveTier,
            ...(failClosed ? { failClosed: true, policyError } : {})
          },
          outcome: "denied",
          reason
        });
        this._notifyOwnerIfNeeded(ctx, eff, {
          category: "security",
          severity: "critical",
          title: `Security Hook memblokir ${toolName}`,
          detail: `${reason}${target ? ` | target: ${target}` : ""}`
        });
        return this._json(res, 200, { ok: true });
      }

      const outboundWriteRoutes = new Set([
        "/send-message",
        "/send-media",
        "/send-album",
        "/send-sticker",
        "/edit-message",
        "/delete-message",
        "/send-poll",
        "/set-presence",
        "/send-reaction",
        "/send-event",
        "/send-location",
        "/send-contact",
        "/pin-message",
        "/forward-message",
        "/send-group-status",
        "/group-admin",
        "/memory-save",
        "/memory-delete",
        "/schedule-message",
        "/cancel-schedule",
        "/admin-settings",
        "/admin-sessions",
        "/admin-roles",
        "/request-approval",
        "/announcer/update-target",
        "/announcer/save-job",
        "/announcer/set-job-status",
        "/announcer/publish"
      ]);

      if (ctx.disabled && outboundWriteRoutes.has(url)) {
        return this._json(res, 403, {
          error: "Forbidden: Outbound WhatsApp messaging is disabled during internal summary."
        });
      }

      // -----------------------------------------------------------------------
      // Agentic Announcer Endpoints (Strict `announcer_setup` & `announcer_runtime` RBAC)
      // -----------------------------------------------------------------------
      if (url.startsWith("/announcer/")) {
        const isSetupOrOwner = eff.effectiveTier === "announcer_setup" || eff.effectiveTier === "owner";
        const isRuntime = eff.effectiveTier === "announcer_runtime";
        const senderJid = eff.sender?.senderJid || eff.sender?.senderLid || ctx.chatJid;
        const senderLid = eff.sender?.senderLid || null;
        const senderIsBotOwner = Boolean(eff.isOwnerTurn);

        if (url === "/announcer/list-targets") {
          if (!isSetupOrOwner) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_list_targets hanya tersedia pada sesi setup !announcer."
            });
          }
          const refresh = Boolean(body.refresh);
          let targets = this.db.listAnnouncerTargets([senderJid, senderLid], {
            includePending: true,
            includeRevoked: false
          });
          const engine = this.getAnnouncerEngine?.();
          let scanned = false;
          if ((refresh || targets.length === 0) && engine) {
            targets = await engine.scanAndSyncUserTargets({
              userJid: senderJid,
              userLid: senderLid,
              isOwner: senderIsBotOwner
            });
            scanned = true;
          }
          return this._json(res, 200, {
            ok: true,
            scannedFromWhatsApp: scanned,
            count: targets.length,
            targets: targets.map((t) => ({
              targetJid: t.targetJid,
              targetType: t.targetType,
              name: t.name,
              alias: t.alias,
              isDefault: t.isDefault,
              botIsAdmin: t.botIsAdmin,
              userIsAdmin: t.userIsAdmin,
              isAnnouncementOnly: t.isAnnouncementOnly,
              verificationStatus: t.verificationStatus,
              lastScannedAt: t.lastScannedAt
            }))
          });
        }

        if (url === "/announcer/update-target") {
          if (!isSetupOrOwner) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_update_target hanya tersedia pada sesi setup !announcer."
            });
          }
          const targetJid = normalizeJidLower(body.targetJid);
          if (!targetJid) return this._json(res, 400, { error: "Missing or invalid targetJid" });
          const updated = this.db.updateAnnouncerTargetAliasDefault([senderJid, senderLid], targetJid, {
            alias: body.alias,
            isDefault: typeof body.isDefault === "boolean" ? body.isDefault : undefined
          });
          if (!updated) {
            return this._json(res, 404, {
              error: `Target '${targetJid}' tidak ditemukan di savedata milikmu. Coba refresh target dulu.`
            });
          }
          return this._json(res, 200, { ok: true, target: updated });
        }

        if (url === "/announcer/list-jobs") {
          if (!isSetupOrOwner) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_list_jobs hanya tersedia pada sesi setup !announcer."
            });
          }
          const myJobs = this.db.listAnnouncerJobsByCreator([senderJid, senderLid], { includeDraft: true });
          const myTargets = this.db.listAnnouncerTargets([senderJid, senderLid], {
            includePending: true,
            includeRevoked: false
          });
          const myJobIds = new Set(myJobs.map((j) => j.id));
          const otherAdminJobs = [];
          const seenOther = new Set();

          for (const t of myTargets) {
            const targetJobs = this.db.listAnnouncerJobsByTarget(t.targetJid, {
              statuses: ["active", "paused"]
            });
            for (const tj of targetJobs) {
              if (myJobIds.has(tj.id) || seenOther.has(tj.id)) continue;
              seenOther.add(tj.id);
              otherAdminJobs.push({
                id: tj.id,
                title: tj.title,
                status: tj.status,
                creatorName: tj.creatorName || tj.creatorJid,
                triggerType: tj.triggerType,
                targetJid: t.targetJid,
                targetName: t.name,
                cooldownMinutes: tj.cooldownMinutes,
                scheduleConfig: tj.scheduleConfig,
                watcherConfig: tj.watcherConfig ? { urls: tj.watcherConfig.urls, pollIntervalMinutes: tj.watcherConfig.pollIntervalMinutes } : null
              });
            }
          }

          return this._json(res, 200, {
            ok: true,
            myJobs,
            otherAdminJobsOnMyTargets: otherAdminJobs,
            quotas: {
              isOwner: senderIsBotOwner,
              maxJobsPerUser: senderIsBotOwner ? null : this.config.announcerMaxJobsPerUser,
              minPollIntervalMinutes: senderIsBotOwner ? 5 : this.config.announcerMinPollIntervalMinutes
            }
          });
        }

        if (url === "/announcer/save-job") {
          if (!isSetupOrOwner) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_save_job hanya tersedia pada sesi setup !announcer."
            });
          }
          const title = String(body.title || "").trim();
          const triggerType = String(body.triggerType || "").trim().toLowerCase();
          if (!title) return this._json(res, 400, { error: "Missing required field: title" });
          if (!["scheduled", "watcher", "ondemand_profile"].includes(triggerType)) {
            return this._json(res, 400, {
              error: "triggerType harus salah satu dari: 'scheduled', 'watcher', atau 'ondemand_profile'."
            });
          }

          const rawTargets = Array.isArray(body.targets) ? body.targets : [];
          if (rawTargets.length === 0) {
            return this._json(res, 400, { error: "Minimal 1 target wajib dipilih." });
          }

          // Verify every requested target belongs to user's verified admin targets
          const verifiedTargets = [];
          for (const rt of rawTargets) {
            const tJid = normalizeJidLower(typeof rt === "string" ? rt : rt?.targetJid);
            if (!tJid) return this._json(res, 400, { error: "Format targetJid tidak valid." });
            const savedTarget = this.db.getAnnouncerTarget([senderJid, senderLid], tJid);
            if (!savedTarget) {
              return this._json(res, 403, {
                error: `Security Violation: Target '${tJid}' tidak ada di savedata target admin milikmu.`
              });
            }
            if (savedTarget.verificationStatus !== "verified" || !savedTarget.botIsAdmin) {
              return this._json(res, 400, {
                error: `Target '${savedTarget.name}' belum terverifikasi sebagai admin (status: ${savedTarget.verificationStatus}).`
              });
            }
            verifiedTargets.push({
              targetJid: savedTarget.targetJid,
              targetType: savedTarget.targetType,
              name: savedTarget.name,
              alias: savedTarget.alias,
              personaOverride: typeof rt === "object" && rt?.personaOverride ? String(rt.personaOverride).trim() : null
            });
          }

          const existingJob = body.id ? this.db.getAnnouncerJob(body.id) : null;
          if (existingJob) {
            const creatorEq = expandEquivalentJids([existingJob.creatorJid, existingJob.creatorLid], this.db);
            const actorEq = expandEquivalentJids([senderJid, senderLid], this.db);
            const isCreator = [...actorEq].some((id) => creatorEq.has(id));
            if (!isCreator && !senderIsBotOwner) {
              return this._json(res, 403, {
                error: "Security Violation: Kamu hanya bisa mengedit job Announcer milikmu sendiri."
              });
            }
          } else if (!senderIsBotOwner) {
            const currentCount = this.db.countActiveAnnouncerJobsByCreator([senderJid, senderLid], {
              includeDraft: true
            });
            const maxJobs = this.config.announcerMaxJobsPerUser ?? 5;
            if (currentCount >= maxJobs) {
              return this._json(res, 429, {
                error: `Kuota job Announcer kamu sudah penuh (${currentCount}/${maxJobs}). Hapus atau ubah job lama terlebih dahulu.`
              });
            }
          }

          // Enforce minimum polling interval for watcher jobs
          let watcherConfig = body.watcherConfig || null;
          if (triggerType === "watcher") {
            const urls = Array.isArray(watcherConfig?.urls)
              ? watcherConfig.urls.map((u) => String(u).trim()).filter(Boolean)
              : [];
            if (urls.length === 0) {
              return this._json(res, 400, { error: "Watcher job membutuhkan minimal 1 URL sumber berita/RSS." });
            }
            const minPoll = senderIsBotOwner ? 5 : this.config.announcerMinPollIntervalMinutes ?? 15;
            const requestedPoll = Number(watcherConfig?.pollIntervalMinutes) || 30;
            const pollIntervalMinutes = Math.max(minPoll, Math.min(requestedPoll, 1440));
            const urlsChanged =
              !existingJob ||
              JSON.stringify(existingJob.watcherConfig?.urls || []) !== JSON.stringify(urls);
            watcherConfig = {
              urls,
              pollIntervalMinutes,
              maxPostsPerCycle: Math.max(1, Math.min(Number(watcherConfig?.maxPostsPerCycle) || 1, 3)),
              digestOnBurst: watcherConfig?.digestOnBurst !== false,
              seeded: urlsChanged ? false : Boolean(existingJob?.watcherConfig?.seeded)
            };
          }

          const deliveryMode = body.deliveryMode === "adaptive" ? "adaptive" : "mirror";
          const cooldownMinutes = Math.max(
            senderIsBotOwner ? 0 : 10,
            Math.min(Number(body.cooldownMinutes ?? this.config.announcerDefaultCooldownMinutes ?? 30), 1440)
          );
          const jobId = existingJob
            ? existingJob.id
            : `ann_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
          // New jobs ALWAYS start as 'draft' until user explicitly closes setup with !announcer-save / !aktif!
          const nextStatus = existingJob ? existingJob.status : "draft";
          const draftJobObj = {
            id: jobId,
            creatorJid: existingJob?.creatorJid || senderJid,
            creatorLid: existingJob?.creatorLid || senderLid,
            creatorName: existingJob?.creatorName || eff.sender?.senderName || null,
            title,
            status: nextStatus,
            setupSessionId: existingJob ? existingJob.setupSessionId : ctx.sessionId,
            triggerType,
            deliveryMode,
            targets: verifiedTargets,
            personaPrompt: String(body.personaPrompt || "").trim(),
            styleExamples: Array.isArray(body.styleExamples)
              ? body.styleExamples.map((s) => String(s).trim()).filter(Boolean).slice(0, 5)
              : [],
            topicInstructions: String(body.topicInstructions || "").trim(),
            scheduleConfig: triggerType === "scheduled" ? body.scheduleConfig || { kind: "daily", hour: 8, minute: 0 } : null,
            watcherConfig,
            quietHours: body.quietHours || { enabled: true, startHour: 22, startMinute: 0, endHour: 6, endMinute: 0 },
            cooldownMinutes,
            allowMedia: body.allowMedia !== false
          };
          draftJobObj.nextRunAt =
            nextStatus === "active" ? computeNextAnnouncerRunAt(draftJobObj, Date.now()) : null;

          const saved = this.db.saveAnnouncerJob(draftJobObj);
          this._audit(ctx, eff, {
            targetChatJid: verifiedTargets[0]?.targetJid,
            action: existingJob ? "announcer_update_job" : "announcer_create_draft",
            paramsSummary: { jobId: saved.id, triggerType, status: saved.status, targets: verifiedTargets.length },
            outcome: "allowed"
          });

          return this._json(res, 200, {
            ok: true,
            job: saved,
            note:
              saved.status === "draft"
                ? "Job disimpan sebagai DRAFT. Belum aktif sebelum user menutup sesi dengan !announcer-save atau !aktif."
                : "Perubahan job berhasil disimpan."
          });
        }

        if (url === "/announcer/set-job-status") {
          if (!isSetupOrOwner) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_set_job_status hanya tersedia pada sesi setup !announcer."
            });
          }
          const jobId = String(body.jobId || "").trim();
          const action = String(body.action || "").trim().toLowerCase();
          if (!jobId || !["pause", "resume", "delete"].includes(action)) {
            return this._json(res, 400, { error: "Parameter wajib: jobId dan action ('pause' | 'resume' | 'delete')." });
          }
          const existing = this.db.getAnnouncerJob(jobId);
          if (!existing) return this._json(res, 404, { error: `Job '${jobId}' tidak ditemukan.` });
          const creatorEq = expandEquivalentJids([existing.creatorJid, existing.creatorLid], this.db);
          const actorEq = expandEquivalentJids([senderJid, senderLid], this.db);
          const isCreator = [...actorEq].some((id) => creatorEq.has(id));
          if (!isCreator && !senderIsBotOwner) {
            return this._json(res, 403, { error: "Security Violation: Kamu hanya boleh mengelola job milikmu sendiri." });
          }

          if (action === "delete") {
            this.db.deleteAnnouncerJob(jobId);
            return this._json(res, 200, { ok: true, action: "deleted", jobId });
          }
          if (action === "pause") {
            const updated = this.db.setAnnouncerJobStatus(jobId, "paused", { nextRunAt: null });
            return this._json(res, 200, { ok: true, action: "paused", job: updated });
          }
          // action === "resume"
          if (existing.status === "draft") {
            return this._json(res, 400, {
              error: "Job masih berstatus DRAFT. Minta user mengetik !announcer-save atau !aktif untuk mengaktifkannya secara eksplisit."
            });
          }
          const nextRunAt = computeNextAnnouncerRunAt(existing, Date.now());
          const updated = this.db.setAnnouncerJobStatus(jobId, "active", { lastError: null, nextRunAt });
          return this._json(res, 200, { ok: true, action: "resumed", job: updated });
        }

        if (url === "/announcer/test-source") {
          if (!isSetupOrOwner && !isRuntime) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_test_source hanya tersedia pada sesi Announcer."
            });
          }
          const rawUrl = String(body.url || "").trim();
          if (!rawUrl) return this._json(res, 400, { error: "Missing required field: url" });
          const resFetch = await fetchSourceItems(rawUrl);
          return this._json(res, 200, {
            ok: resFetch.ok,
            url: resFetch.url || rawUrl,
            status: resFetch.status || null,
            blockedByAntiBot: Boolean(resFetch.blockedByAntiBot),
            provider: resFetch.provider || null,
            format: resFetch.format || null,
            feedTitle: resFetch.feedTitle || null,
            itemCount: resFetch.itemCount || 0,
            sampleItems: (resFetch.items || []).slice(0, 3).map((it) => ({
              title: it.title,
              link: it.link,
              publishedAt: it.publishedAt,
              summary: (it.summary || "").slice(0, 160),
              hasImage: Boolean(it.imageUrl)
            })),
            error: resFetch.error || null
          });
        }

        if (url === "/announcer/download-image") {
          if (!isRuntime && eff.effectiveTier !== "owner") {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_download_image hanya tersedia untuk runtime publisher."
            });
          }
          const imageUrl = String(body.url || "").trim();
          if (!imageUrl) return this._json(res, 400, { error: "Missing required field: url" });
          const destDir = path.join(ctx.sandboxDir || this.config.announcerRuntimeDir, "inbox");
          const dl = await downloadSafeRemoteImage(imageUrl, destDir);
          if (!dl.ok) return this._json(res, 400, { ok: false, error: dl.error });
          return this._json(res, 200, dl);
        }

        if (url === "/announcer/publish") {
          if (!isRuntime) {
            return this._json(res, 403, {
              error: "Security Violation: wa_announcer_publish hanya boleh dipanggil oleh ephemeral runtime publisher."
            });
          }
          const annCtx = ctx.announcerContext || {};
          const allowedSet = new Set((annCtx.allowedTargetJids || []).map((j) => String(j).toLowerCase()));
          const requestedTargets = (Array.isArray(body.targetJids) ? body.targetJids : [body.targetJid])
            .map((j) => normalizeJidLower(j))
            .filter(Boolean);
          if (requestedTargets.length === 0) {
            return this._json(res, 400, { error: "Missing targetJids" });
          }
          for (const tj of requestedTargets) {
            if (!allowedSet.has(tj)) {
              return this._json(res, 403, {
                error: `Security Violation: Target '${tj}' tidak termasuk dalam daftar target terverifikasi runtime ini.`
              });
            }
          }

          let safeMediaPath = null;
          if (body.filePath) {
            if (annCtx.allowMedia === false) {
              return this._json(res, 400, { error: "Media dinonaktifkan untuk job ini." });
            }
            safeMediaPath = this._resolveAllowedMediaPath(ctx, body.filePath, eff);
            if (!safeMediaPath) {
              return this._json(res, 403, {
                error: this._mediaBoundaryError(ctx, "Announcer Media", body.filePath, eff)
              });
            }
          }

          const deliveries = [];
          for (const tj of requestedTargets) {
            const delivered = await deliverAnnouncementToTarget({
              gatewayCall: this.gatewayCall,
              db: this.db,
              targetJid: tj,
              text: body.text,
              filePath: safeMediaPath,
              jobId: annCtx.jobId || null,
              triggerType: annCtx.triggerType || "scheduled",
              sourceUrl: body.sourceUrl || annCtx.sourceUrl || null,
              itemKey: body.itemKey || annCtx.itemKey || null,
              title: body.title || annCtx.title || null,
              logger: this.logger
            });
            deliveries.push(delivered);
            try {
              annCtx.onDelivered?.(delivered);
            } catch {}
          }
          return this._json(res, 200, { ok: true, deliveries });
        }

        return this._json(res, 404, { error: `Unknown announcer endpoint: ${url}` });
      }

      if (url === "/send-message") {
        const { to, text, quoteMessageId, mentions } = body;
        if (!to || !text) return this._json(res, 400, { error: "Missing required fields: to, text" });
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) {
          this._audit(ctx, eff, { targetChatJid: to, action: "wa_send_message", outcome: "denied", reason: deny });
          return this._json(res, 403, { error: deny });
        }

        const result = await this.gatewayCall("send_message", { to, text, quoteMessageId, mentions });
        const ids = result?.messageIds?.length ? result.messageIds : result?.messageId ? [result.messageId] : [];
        this._recordOutboundIfSameChat(ctx, eff, to, ids, { kind: "text", text });
        return this._json(res, 200, result);
      }

      if (url === "/send-media") {
        const { to, filePath, caption, mimetype, fileName, asDocument, ptt, gifPlayback, quoteMessageId } = body;
        if (!to || !filePath) return this._json(res, 400, { error: "Missing required fields: to, filePath" });
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) {
          this._audit(ctx, eff, { targetChatJid: to, action: "wa_send_media", outcome: "denied", reason: deny });
          return this._json(res, 403, { error: deny });
        }

        const safePath = this._resolveAllowedMediaPath(ctx, filePath, eff);
        if (!safePath) {
          const errMsg = this._mediaBoundaryError(ctx, "Media", filePath, eff);
          this._audit(ctx, eff, { targetChatJid: to, action: "wa_send_media", outcome: "denied", reason: errMsg });
          return this._json(res, 403, { error: errMsg });
        }

        const result = await this.gatewayCall(
          "send_media",
          {
            to,
            filePath: safePath,
            caption,
            mimetype,
            fileName,
            asDocument,
            ptt,
            gifPlayback: typeof gifPlayback === "boolean" ? gifPlayback : undefined,
            quoteMessageId
          },
          55000
        );
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "media", text: caption || null });
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-album") {
        const { to, items, caption, quoteMessageId } = body;
        if (!to || !Array.isArray(items) || items.length < 2 || items.length > 30) {
          return this._json(res, 400, {
            error: "Missing or invalid fields: to and items (array of 2-30 images/videos) are required"
          });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) {
          this._audit(ctx, eff, { targetChatJid: to, action: "wa_send_album", outcome: "denied", reason: deny });
          return this._json(res, 403, { error: deny });
        }

        const resolvedItems = [];
        for (let idx = 0; idx < items.length; idx++) {
          const rawItem = typeof items[idx] === "string" ? { filePath: items[idx] } : items[idx];
          const rawPath = rawItem?.filePath;
          if (!rawPath || typeof rawPath !== "string") {
            return this._json(res, 400, { error: `Album item #${idx + 1} is missing filePath` });
          }
          const safePath = this._resolveAllowedMediaPath(ctx, rawPath, eff);
          if (!safePath) {
            const errMsg = this._mediaBoundaryError(ctx, "Album media", rawPath, eff);
            this._audit(ctx, eff, { targetChatJid: to, action: "wa_send_album", outcome: "denied", reason: errMsg });
            return this._json(res, 403, { error: errMsg });
          }
          resolvedItems.push({
            filePath: safePath,
            caption: typeof rawItem.caption === "string" ? rawItem.caption : undefined,
            mimetype: typeof rawItem.mimetype === "string" ? rawItem.mimetype : undefined
          });
        }

        const result = await this.gatewayCall(
          "send_album",
          {
            to,
            items: resolvedItems,
            caption,
            quoteMessageId
          },
          120000
        );
        if (result?.messageIds?.length) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageIds, { kind: "album", text: caption || null });
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-sticker") {
        const { to, filePath, quoteMessageId, packName, author, emojis } = body;
        if (!to || !filePath) return this._json(res, 400, { error: "Missing required fields: to, filePath" });
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });

        const safePath = this._resolveAllowedMediaPath(ctx, filePath, eff);
        if (!safePath) {
          return this._json(res, 403, {
            error: this._mediaBoundaryError(ctx, "Sticker", filePath, eff)
          });
        }

        const result = await this.gatewayCall(
          "send_sticker",
          {
            to,
            filePath: safePath,
            quoteMessageId,
            packName,
            author,
            emojis
          },
          55000
        );
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "sticker" });
        }
        return this._json(res, 200, result);
      }

      if (url === "/edit-message") {
        const { to, messageId, text, mentions } = body;
        if (!to || !messageId || !text) {
          return this._json(res, 400, { error: "Missing required fields: to, messageId, text" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });

        // Enforce bot-message ownership (fromMe=true) before calling gateway
        const msgRow = this.db?.getMessageById(messageId);
        if (msgRow && !msgRow.fromMe) {
          return this._json(res, 403, {
            error: "Security Violation: wa_edit_message hanya boleh mengedit pesan milik bot sendiri."
          });
        }

        const result = await this.gatewayCall("edit_message", {
          to,
          messageId,
          text,
          mentions,
          requireFromMe: true
        });
        return this._json(res, 200, result);
      }

      if (url === "/delete-message") {
        const { to, messageId } = body;
        if (!to || !messageId) return this._json(res, 400, { error: "Missing required fields: to, messageId" });
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });

        // Prevent regular members from bypassing Group Admin RBAC by deleting others' messages via wa_delete_message!
        const msgRow = this.db?.getMessageById(messageId);
        if (msgRow && !msgRow.fromMe) {
          this._audit(ctx, eff, {
            targetChatJid: to,
            action: "wa_delete_message",
            paramsSummary: { messageId },
            outcome: "denied",
            reason: "not_bot_message"
          });
          return this._json(res, 403, {
            error:
              "Security Violation: wa_delete_message hanya boleh menghapus pesan milik bot sendiri. Gunakan wa_group_admin(delete_member_message) untuk moderasi pesan member."
          });
        }

        const result = await this.gatewayCall("delete_message", {
          to,
          messageId,
          requireFromMe: true
        });
        return this._json(res, 200, result);
      }

      if (url === "/send-poll") {
        const { to, name, values, selectableCount } = body;
        if (!to || !name || !Array.isArray(values) || values.length < 2) {
          return this._json(res, 400, { error: "Missing required fields: to, name, values (>=2)" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_poll", { to, name, values, selectableCount });
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "poll", text: name });
        }
        return this._json(res, 200, result);
      }

      if (url === "/set-presence") {
        const { to, presence, ttlMs } = body;
        if (!to || !presence) return this._json(res, 400, { error: "Missing required fields: to, presence" });
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("set_presence", {
          to,
          presence,
          turnId: ctx.activeFeedback?.turnId || ctx.sessionId,
          ttlMs
        });
        return this._json(res, 200, result);
      }

      if (url === "/send-reaction") {
        const { to, messageId, emoji, key } = body;
        const target = to || key?.remoteJid;
        if (!target) return this._json(res, 400, { error: "Missing required field: to" });
        const deny = this._checkChatScope(ctx, target, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_reaction", { to: target, messageId, emoji, key });
        return this._json(res, 200, result);
      }

      if (url === "/group-info") {
        const { groupJid } = body;
        if (!groupJid) return this._json(res, 400, { error: "Missing required field: groupJid" });
        const deny = this._checkChatScope(ctx, groupJid, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("group_info", { groupJid });
        return this._json(res, 200, result);
      }

      if (url === "/check-number") {
        const { phone, includeProfile = true } = body;
        if (!phone) return this._json(res, 400, { error: "Missing required field: phone" });
        if (eff.effectiveTier === "sandboxed") {
          ctx.reconCount = (ctx.reconCount || 0) + 1;
          if (ctx.reconCount > 5) {
            return this._json(res, 429, {
              error: "Rate Limit: Maksimal 5 pemeriksaan nomor/profil per turn pada mode sandboxed."
            });
          }
        }
        const result = await this.gatewayCall("check_number", { phone, includeProfile });
        return this._json(res, 200, result);
      }

      if (url === "/chat-context") {
        const requestedChat = body.chatJid || ctx.chatJid;
        let effectiveChat = ctx.chatJid;
        if (body.chatJid && !areEquivalentChats(body.chatJid, ctx.chatJid, this.db)) {
          const deny = this._checkChatScope(ctx, body.chatJid, eff);
          if (deny) {
            if (eff.effectiveTier === "sandboxed") {
              effectiveChat = ctx.chatJid;
            } else {
              this._audit(ctx, eff, { targetChatJid: body.chatJid, action: "wa_chat_context", outcome: "denied", reason: deny });
              return this._json(res, 403, { error: deny });
            }
          } else {
            effectiveChat = requestedChat;
            this._audit(ctx, eff, { targetChatJid: effectiveChat, action: "wa_chat_context", outcome: "allowed" });
          }
        }
        if (!effectiveChat) return this._json(res, 400, { error: "Missing chatJid" });
        const rows = this.db.getChatContext({
          chatJid: effectiveChat,
          aroundMessageId: body.aroundMessageId || null,
          beforeMessageId: body.beforeMessageId || null,
          before: body.before ?? 5,
          after: body.after ?? 2,
          limit: body.limit ?? 10,
          sinceMinutes: body.sinceMinutes ?? null
        });
        return this._json(res, 200, { ok: true, chatJid: effectiveChat, count: rows.length, messages: rows });
      }

      if (url === "/search-messages") {
        const requestedChat = body.chatJid || ctx.chatJid;
        let effectiveChat = ctx.chatJid;
        if (body.chatJid && !areEquivalentChats(body.chatJid, ctx.chatJid, this.db)) {
          const deny = this._checkChatScope(ctx, body.chatJid, eff);
          if (deny) {
            if (eff.effectiveTier === "sandboxed") {
              // Backwards-compatible sandbox behavior: silently pin search to own chatJid
              effectiveChat = ctx.chatJid;
            } else {
              this._audit(ctx, eff, { targetChatJid: body.chatJid, action: "wa_search_messages", outcome: "denied", reason: deny });
              return this._json(res, 403, { error: deny });
            }
          } else {
            effectiveChat = requestedChat;
            this._audit(ctx, eff, {
              targetChatJid: effectiveChat,
              action: "wa_search_messages",
              paramsSummary: { query: body.query || "" },
              outcome: "allowed"
            });
          }
        }
        const rows = this.db.searchMessages({
          chatJid: effectiveChat,
          query: body.query || "",
          sender: body.sender || null,
          mediaType: body.mediaType || null,
          sinceTs: body.sinceTs || null,
          limit: body.limit ?? 20
        });
        return this._json(res, 200, { ok: true, chatJid: effectiveChat, count: rows.length, messages: rows });
      }

      if (url === "/get-media") {
        const { messageId } = body;
        if (!messageId) return this._json(res, 400, { error: "Missing required field: messageId" });

        let expectedChatJids = null;
        if (eff.effectiveTier !== "owner") {
          const msgRow = this.db.getMessageById(messageId);
          if (msgRow) {
            const targetChat = msgRow.chatJid || msgRow.chatAlt;
            const deny = this._checkChatScope(ctx, targetChat, eff);
            if (deny) {
              this._audit(ctx, eff, { targetChatJid: targetChat, action: "wa_get_media", outcome: "denied", reason: deny });
              return this._json(res, 403, {
                error: "Security Violation: Cannot download media from outside your authorized chat scope."
              });
            }
          } else if (eff.effectiveTier === "sandboxed") {
            // Fail-closed: if not indexed in SQLite, require wa-gateway to verify remoteJid in memoryStore!
            expectedChatJids = [...expandEquivalentJids([ctx.chatJid], this.db)];
          } else if (eff.effectiveTier === "mod" && eff.modScope?.scopeType === "chats") {
            expectedChatJids = [
              ...expandEquivalentJids([ctx.chatJid, ...(eff.modScope.allowedChats || [])], this.db)
            ];
          }
        }

        const result = await this.gatewayCall("download_media", { messageId, expectedChatJids }, 55000);
        if (result?.ok && result.data && ctx.sandboxDir) {
          const srcAbs = result.data.absolutePath
            ? result.data.absolutePath
            : result.data.filePath
            ? path.isAbsolute(result.data.filePath)
              ? result.data.filePath
              : path.resolve(this.config.rootDir, result.data.filePath)
            : null;
          if (srcAbs && fs.existsSync(srcAbs)) {
            try {
              const inboxDir = path.join(path.resolve(ctx.sandboxDir), "inbox");
              if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
              const destAbs = path.join(inboxDir, path.basename(srcAbs));
              if (!fs.existsSync(destAbs)) fs.copyFileSync(srcAbs, destAbs);
              result.data = {
                ...result.data,
                filePath: destAbs,
                absolutePath: destAbs,
                relativeSandboxPath: path.join("inbox", path.basename(srcAbs)).replace(/\\/g, "/")
              };
            } catch {}
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/session-history") {
        const requestedChat = body.chatJid || ctx.chatJid;
        let effectiveChat = ctx.chatJid;
        if (body.chatJid && !areEquivalentChats(body.chatJid, ctx.chatJid, this.db)) {
          const deny = this._checkChatScope(ctx, body.chatJid, eff);
          if (deny) {
            if (eff.effectiveTier === "sandboxed") effectiveChat = ctx.chatJid;
            else return this._json(res, 403, { error: deny });
          } else {
            effectiveChat = requestedChat;
          }
        }
        const overviews = this.db.getRecentOverviews(effectiveChat, body.limit ?? 5);
        return this._json(res, 200, { ok: true, chatJid: effectiveChat, overviews });
      }

      if (url === "/send-event") {
        const { to, name, description, startDate, endDate, location, call, extraGuestsAllowed } = body;
        if (!to || !name || !startDate) {
          return this._json(res, 400, { error: "Missing required fields: to, name, startDate" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_event", {
          to,
          name,
          description,
          startDate,
          endDate,
          location,
          call,
          extraGuestsAllowed
        });
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "event", text: name });
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-location") {
        const { to, latitude, longitude, name, address, quoteMessageId } = body;
        if (!to || latitude === undefined || longitude === undefined) {
          return this._json(res, 400, { error: "Missing required fields: to, latitude, longitude" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_location", {
          to,
          latitude,
          longitude,
          name,
          address,
          quoteMessageId
        });
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "location" });
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-contact") {
        const { to, fullName, phone, organization, quoteMessageId } = body;
        if (!to || !fullName || !phone) {
          return this._json(res, 400, { error: "Missing required fields: to, fullName, phone" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_contact", {
          to,
          fullName,
          phone,
          organization,
          quoteMessageId
        });
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "contact" });
        }
        return this._json(res, 200, result);
      }

      if (url === "/get-profile-picture") {
        const { target, highRes = true } = body;
        if (!target) return this._json(res, 400, { error: "Missing required field: target" });
        if (eff.effectiveTier === "sandboxed") {
          ctx.reconCount = (ctx.reconCount || 0) + 1;
          if (ctx.reconCount > 5) {
            return this._json(res, 429, {
              error: "Rate Limit: Maksimal 5 permintaan profil/nomor per turn pada mode sandboxed."
            });
          }
        }
        const result = await this.gatewayCall("get_profile_picture", { target, highRes });
        if (result?.ok && result.data?.hasProfilePicture && ctx.sandboxDir) {
          const srcAbs = result.data.absolutePath;
          if (srcAbs && fs.existsSync(srcAbs)) {
            try {
              const inboxDir = path.join(path.resolve(ctx.sandboxDir), "inbox");
              if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
              const destAbs = path.join(inboxDir, path.basename(srcAbs));
              if (!fs.existsSync(destAbs)) fs.copyFileSync(srcAbs, destAbs);
              result.data = {
                ...result.data,
                filePath: destAbs,
                absolutePath: destAbs,
                relativeSandboxPath: path.join("inbox", path.basename(srcAbs)).replace(/\\/g, "/")
              };
            } catch {}
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/forward-message") {
        const { to, messageId, force = false } = body;
        if (!to || !messageId) {
          return this._json(res, 400, { error: "Missing required fields: to, messageId" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });

        let expectedChatJids = null;
        if (eff.effectiveTier !== "owner") {
          const msgRow = this.db.getMessageById(messageId);
          if (msgRow) {
            const srcChat = msgRow.chatJid || msgRow.chatAlt;
            const srcDeny = this._checkChatScope(ctx, srcChat, eff);
            if (srcDeny) {
              return this._json(res, 403, {
                error: "Security Violation: Cannot forward messages from outside your authorized chat scope."
              });
            }
          } else if (eff.effectiveTier === "sandboxed") {
            expectedChatJids = [...expandEquivalentJids([ctx.chatJid], this.db)];
          } else if (eff.effectiveTier === "mod" && eff.modScope?.scopeType === "chats") {
            expectedChatJids = [
              ...expandEquivalentJids([ctx.chatJid, ...(eff.modScope.allowedChats || [])], this.db)
            ];
          }
        }

        const result = await this.gatewayCall("forward_message", { to, messageId, force, expectedChatJids });
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "forward" });
        }
        return this._json(res, 200, result);
      }

      if (url === "/pin-message") {
        const { to, messageId, action = "pin", durationSeconds = 604800 } = body;
        if (!to || !messageId) {
          return this._json(res, 400, { error: "Missing required fields: to, messageId" });
        }
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });

        // In group chats, enforce live WhatsApp Group Admin RBAC (even Owner/Mod must be group admin!)
        if (String(to).endsWith("@g.us")) {
          const sender = eff.sender;
          if (!sender?.senderJid && !sender?.senderLid) {
            return this._json(res, 403, {
              error: "Security Violation: Missing verified sender identity for group pin."
            });
          }
          const roleRes = await this.gatewayCall("group_roles", {
            groupJid: to,
            senderJid: sender.senderJid,
            senderLid: sender.senderLid,
            forceRefresh: true
          });
          if (!roleRes?.data?.senderIsGroupAdmin) {
            return this._json(res, 403, {
              error: "Security Violation: Hanya Admin Grup WhatsApp yang dapat menyematkan (pin/unpin) pesan di grup."
            });
          }
        }

        const result = await this.gatewayCall("pin_message", { to, messageId, action, durationSeconds });
        this._audit(ctx, eff, { targetChatJid: to, action: `wa_pin_message:${action}`, paramsSummary: { messageId }, outcome: "allowed" });
        return this._json(res, 200, result);
      }

      if (url === "/send-group-status") {
        const { to, text, filePath, mimetype, backgroundColor, font, mentions } = body;
        if (!to || !String(to).endsWith("@g.us")) {
          return this._json(res, 400, { error: "Missing or invalid group JID (must end with @g.us)" });
        }
        if (!text && !filePath) {
          return this._json(res, 400, { error: "Missing required fields: text or filePath" });
        }

        // Cross-group status is allowed ONLY for verified Owner/Mod (in scope); regular users locked to current group
        const scopeDeny = this._checkChatScope(ctx, to, eff);
        if (scopeDeny) {
          return this._json(res, 403, {
            error: "Security Violation: Story Grup hanya dapat diunggah dari dalam grup yang bersangkutan (kecuali Owner/Mod sesuai scope)."
          });
        }

        const sender = eff.sender;
        if (!sender?.senderJid && !sender?.senderLid) {
          return this._json(res, 403, { error: "Security Violation: Missing verified sender identity." });
        }

        const chatSettings = this.db?.getChatSettings(to);
        const policy =
          chatSettings?.groupStatusPolicy || this.config.defaultGroupStatusPolicy || "members";

        if (policy === "disabled") {
          return this._json(res, 403, {
            error: "Fitur Story Grup saat ini dinonaktifkan di grup ini."
          });
        }

        const roleRes = await this.gatewayCall("group_roles", {
          groupJid: to,
          senderJid: sender.senderJid,
          senderLid: sender.senderLid,
          forceRefresh: true
        });
        const roles = roleRes?.data || {};
        const isGroupAdmin = Boolean(roles.senderIsGroupAdmin);
        const isPrivileged = Boolean(isGroupAdmin || eff.isOwnerTurn || eff.isModTurn);

        if (policy === "admins" && !isGroupAdmin) {
          return this._json(res, 403, {
            error: "Kebijakan grup ini membatasi Story Grup hanya untuk Admin Grup WhatsApp."
          });
        }

        if (policy === "members") {
          if ((roles.isAnnouncementOnly || roles.isCommunityAnnounce) && !isGroupAdmin) {
            return this._json(res, 403, {
              error: "Grup ini dalam mode Pengumuman (hanya Admin) sehingga Story Grup dibatasi untuk Admin Grup."
            });
          }
          if (roles.senderIsMember === false && !isGroupAdmin && !eff.isOwnerTurn) {
            return this._json(res, 403, {
              error: "Security Violation: Hanya anggota aktif grup ini yang dapat memposting Story Grup."
            });
          }
        }

        const senderKey = sender.senderJid || sender.senderLid;
        if (this.db && !isPrivileged) {
          const userCooldownMs = this.config.groupStatusUserCooldownMs ?? 180000;
          const chatHourlyLimit = this.config.groupStatusChatHourlyLimit ?? 6;
          const rate = this.db.getGroupStatusRateState({
            chatJid: to,
            senderJid: senderKey,
            userCooldownMs,
            chatWindowMs: 3600000
          });
          if (rate.userCooldownRemainingMs > 0) {
            const waitSec = Math.ceil(rate.userCooldownRemainingMs / 1000);
            return this._json(res, 429, {
              error: `Cooldown Story Grup: tunggu ${waitSec} detik lagi sebelum mengunggah story berikutnya.`
            });
          }
          if (rate.chatCountInWindow >= chatHourlyLimit) {
            return this._json(res, 429, {
              error: `Batas kuota Story Grup tercapai (${rate.chatCountInWindow}/${chatHourlyLimit} per jam). Coba lagi nanti.`
            });
          }
        }

        let safePath = null;
        if (filePath) {
          safePath = this._resolveAllowedMediaPath(ctx, filePath, eff);
          if (!safePath) {
            return this._json(res, 403, {
              error: this._mediaBoundaryError(ctx, "Group status media", filePath, eff)
            });
          }
        }

        const result = await this.gatewayCall(
          "send_group_status",
          {
            to,
            text,
            filePath: safePath,
            mimetype,
            backgroundColor,
            font,
            mentions
          },
          55000
        );
        if (result?.ok) {
          this.db?.recordGroupStatusPost({
            chatJid: to,
            senderJid: senderKey,
            waMsgId: result.messageId || null,
            mediaType: result.mediaType || (safePath ? "media" : "text")
          });
        }
        if (result?.messageId) {
          this._recordOutboundIfSameChat(ctx, eff, to, result.messageId, { kind: "group_status", text: text || null });
        }
        return this._json(res, 200, result);
      }

      if (url === "/group-admin") {
        const { groupJid, action, participants, subject, description, enabled, messageId } = body;
        if (!groupJid || !String(groupJid).endsWith("@g.us")) {
          return this._json(res, 400, { error: "Missing or invalid groupJid (must end with @g.us)" });
        }
        if (!action) return this._json(res, 400, { error: "Missing required field: action" });

        // Cross-group moderation allowed ONLY for verified Owner/Mod (in scope) from elevated sessions;
        // regular users are locked strictly to current group!
        const scopeDeny = this._checkChatScope(ctx, groupJid, eff);
        if (scopeDeny) {
          return this._json(res, 403, {
            error: "Security Violation: Moderasi grup hanya boleh dijalankan dari dalam grup yang bersangkutan (atau oleh Owner/Mod sesuai scope)."
          });
        }

        // Strict Separation of Duties ALWAYS enforced live on target groupJid:
        // BOTH current turn sender AND bot MUST be WhatsApp Group Admins in `groupJid`!
        const sender = eff.sender;
        if (!sender?.senderJid && !sender?.senderLid) {
          return this._json(res, 403, { error: "Security Violation: Missing verified sender identity." });
        }
        const roleRes = await this.gatewayCall("group_roles", {
          groupJid,
          senderJid: sender.senderJid,
          senderLid: sender.senderLid,
          forceRefresh: true
        });
        const roles = roleRes?.data;
        if (!roles?.senderIsGroupAdmin) {
          this._audit(ctx, eff, {
            targetChatJid: groupJid,
            action: `wa_group_admin:${action}`,
            outcome: "denied",
            reason: "sender_not_group_admin"
          });
          return this._json(res, 403, {
            error:
              "Security Violation: Hanya Admin Grup WhatsApp yang berhak melakukan moderasi grup (Owner/Mod bot yang bukan admin grup tidak diizinkan)."
          });
        }
        if (!roles?.botIsGroupAdmin) {
          return this._json(res, 403, {
            error: "Action Denied: Bot belum menjadi Admin di grup ini sehingga tidak dapat melakukan moderasi."
          });
        }

        const result = await this.gatewayCall("group_admin", {
          groupJid,
          action,
          participants,
          subject,
          description,
          enabled,
          messageId,
          superadminIds: roles.superadminIds || []
        });
        this._audit(ctx, eff, {
          targetChatJid: groupJid,
          action: `wa_group_admin:${action}`,
          paramsSummary: { participants, subject, enabled, messageId },
          outcome: "allowed"
        });
        if (eff.turnRole === "mod") {
          this._notifyOwnerIfNeeded(ctx, eff, {
            category: "mod_ops",
            severity: "info",
            title: `Mod menjalankan wa_group_admin (${action})`,
            targetChatJid: groupJid,
            detail: JSON.stringify({ participants, subject, enabled }).slice(0, 180)
          });
        }
        return this._json(res, 200, result);
      }

      // -----------------------------------------------------------------------
      // Per-Chat Isolated Active Memory Routes
      // Sandboxed locked to ctx.chatJid; Owner & Mod (in scope) may target body.chatJid!
      // -----------------------------------------------------------------------
      const resolveMemoryTargetChat = () => {
        const requested = body.chatJid ? String(body.chatJid).trim() : null;
        if (!requested || areEquivalentChats(requested, ctx.chatJid, this.db)) {
          return { ok: true, chatJid: ctx.chatJid, isCrossChat: false };
        }
        const deny = this._checkChatScope(ctx, requested, eff);
        if (deny) return { ok: false, error: deny };
        return { ok: true, chatJid: normalizeJidLower(requested) || requested, isCrossChat: true };
      };

      if (url === "/memory-recall") {
        const target = resolveMemoryTargetChat();
        if (!target.ok) return this._json(res, 403, { error: target.error });
        const chatJid = target.chatJid;
        if (!chatJid) return this._json(res, 400, { error: "Session missing chatJid scope" });

        const { query = "", keys = null, category = null, limit = 10 } = body;
        let memories = [];
        if (Array.isArray(keys) && keys.length > 0) {
          memories = this.db.getChatMemoriesByKeys(
            chatJid,
            keys.map((k) => normalizeMemoryKey(k)).filter(Boolean)
          );
        } else {
          memories = this.db.searchChatMemories({
            chatJid,
            query,
            category: category ? normalizeCategory(category) : null,
            limit
          });
        }

        if (memories.length > 0) {
          this.db.touchChatMemoriesAccessed(
            chatJid,
            memories.map((m) => m.id)
          );
        }

        return this._json(res, 200, {
          ok: true,
          chatJid,
          count: memories.length,
          memories
        });
      }

      if (url === "/memory-list") {
        const target = resolveMemoryTargetChat();
        if (!target.ok) return this._json(res, 403, { error: target.error });
        const chatJid = target.chatJid;
        if (!chatJid) return this._json(res, 400, { error: "Session missing chatJid scope" });

        const rows = this.db.listChatMemories(chatJid, { limit: body.limit ?? 60 });
        return this._json(res, 200, {
          ok: true,
          chatJid,
          count: rows.length,
          maxAllowed: this.config.maxMemoriesPerChat ?? 60,
          memories: rows.map((m) => ({
            id: m.id,
            key: m.key,
            category: m.category,
            triggers: m.triggers,
            protected: m.protected,
            preview: m.content.slice(0, 120),
            createdByName: m.createdByName,
            accessCount: m.accessCount,
            updatedAt: m.updatedAt
          }))
        });
      }

      if (url === "/memory-save") {
        const target = resolveMemoryTargetChat();
        if (!target.ok) return this._json(res, 403, { error: target.error });
        const chatJid = target.chatJid;
        if (!chatJid) return this._json(res, 400, { error: "Session missing chatJid scope" });

        const key = normalizeMemoryKey(body.key);
        if (!key) {
          return this._json(res, 400, {
            error: "Missing or invalid 'key' (gunakan slug seperti 'person:andri' atau 'joke:kopi-susu')."
          });
        }

        const validation = validateMemoryContent(body.content);
        if (!validation.ok) {
          return this._json(res, 400, { error: validation.error });
        }

        const category = normalizeCategory(body.category);
        const triggers = normalizeTriggers(body.triggers, key);
        const existing = this.db.getChatMemoryByKey(chatJid, key);
        const wantsProtected = body.protected === true;

        if (!existing) {
          const maxMem = this.config.maxMemoriesPerChat ?? 60;
          const curCount = this.db.countChatMemories(chatJid);
          if (curCount >= maxMem) {
            return this._json(res, 429, {
              error: `Kuota memory chat ini penuh (${curCount}/${maxMem}). Hapus atau gabungkan memory lama terlebih dahulu.`
            });
          }
        }

        const sender = eff.sender;
        let isGroupAdmin = false;
        if (
          (existing?.protected || wantsProtected) &&
          String(chatJid).endsWith("@g.us") &&
          !eff.isOwnerTurn &&
          !eff.isModTurn
        ) {
          try {
            const roleRes = await this.gatewayCall("group_roles", {
              groupJid: chatJid,
              senderJid: sender.senderJid,
              senderLid: sender.senderLid,
              forceRefresh: true
            });
            isGroupAdmin = Boolean(roleRes?.data?.senderIsGroupAdmin);
          } catch {}
        }

        const perm = canModifyMemory(existing, {
          isOwner: eff.isOwnerTurn,
          isMod: eff.isModTurn,
          isGroupAdmin,
          wantsProtected
        });
        if (!perm.ok) {
          return this._json(res, 403, { error: perm.error });
        }

        const saved = this.db.upsertChatMemory({
          chatJid,
          key,
          category,
          triggers,
          content: validation.content,
          createdByJid: sender.senderJid || sender.senderLid || null,
          createdByName: sender.senderName || null,
          protectedFlag:
            wantsProtected || Boolean(existing?.protected && (eff.isOwnerTurn || eff.isModTurn || isGroupAdmin))
        });

        if (target.isCrossChat || wantsProtected) {
          this._audit(ctx, eff, {
            targetChatJid: chatJid,
            action: "wa_memory_save",
            paramsSummary: { key, category, protected: saved.protected },
            outcome: "allowed"
          });
        }

        return this._json(res, 200, {
          ok: true,
          action: existing ? "updated" : "created",
          memory: saved
        });
      }

      if (url === "/memory-delete") {
        const target = resolveMemoryTargetChat();
        if (!target.ok) return this._json(res, 403, { error: target.error });
        const chatJid = target.chatJid;
        if (!chatJid) return this._json(res, 400, { error: "Session missing chatJid scope" });

        const key = body.key ? normalizeMemoryKey(body.key) : null;
        const id = body.id !== undefined && body.id !== null ? Number(body.id) : null;
        if (!key && !Number.isFinite(id)) {
          return this._json(res, 400, { error: "Provide 'key' or 'id' of the memory to delete." });
        }

        const existing = key
          ? this.db.getChatMemoryByKey(chatJid, key)
          : this.db.getChatMemoryById(chatJid, id);
        if (!existing) {
          return this._json(res, 404, { error: "Memory tidak ditemukan di chat ini." });
        }

        const sender = eff.sender;
        let isGroupAdmin = false;
        if (existing.protected && String(chatJid).endsWith("@g.us") && !eff.isOwnerTurn && !eff.isModTurn) {
          try {
            const roleRes = await this.gatewayCall("group_roles", {
              groupJid: chatJid,
              senderJid: sender.senderJid,
              senderLid: sender.senderLid,
              forceRefresh: true
            });
            isGroupAdmin = Boolean(roleRes?.data?.senderIsGroupAdmin);
          } catch {}
        }

        const perm = canModifyMemory(existing, {
          isOwner: eff.isOwnerTurn,
          isMod: eff.isModTurn,
          isGroupAdmin
        });
        if (!perm.ok) {
          return this._json(res, 403, { error: perm.error });
        }

        const deleted = this.db.deleteChatMemory({ chatJid, key: existing.key });
        if (target.isCrossChat || existing.protected) {
          this._audit(ctx, eff, {
            targetChatJid: chatJid,
            action: "wa_memory_delete",
            paramsSummary: { key: existing.key, id: existing.id },
            outcome: "allowed"
          });
        }
        return this._json(res, 200, { ok: deleted, deletedKey: existing.key, deletedId: existing.id });
      }

      // -----------------------------------------------------------------------
      // Scheduled Reminders & Delayed Messages (24/7 Daemon Scheduler)
      // -----------------------------------------------------------------------
      if (url === "/schedule-message") {
        if (!this.scheduler) return this._json(res, 503, { error: "Scheduler not available" });
        const to = body.to || ctx.chatJid;
        if (!to) return this._json(res, 400, { error: "Missing target chat JID 'to'" });
        const deny = this._checkChatScope(ctx, to, eff);
        if (deny) return this._json(res, 403, { error: deny });

        const sender = eff.sender;
        const result = this.scheduler.schedule({
          chatJid: to,
          createdByJid: sender.senderJid || sender.senderLid || "unknown",
          createdByName: sender.senderName || null,
          text: body.text,
          mentions: body.mentions || [],
          runAt: body.runAt ?? null,
          delaySeconds: body.delaySeconds ?? null,
          recurrence: body.recurrence || "once",
          isOwner: eff.isOwnerTurn || eff.isModTurn
        });
        if (!result.ok) {
          return this._json(res, result.status || 400, { error: result.error });
        }
        if (!areEquivalentChats(to, ctx.chatJid, this.db)) {
          this._audit(ctx, eff, {
            targetChatJid: to,
            action: "wa_schedule_message",
            paramsSummary: { id: result.schedule.id, recurrence: result.schedule.recurrence },
            outcome: "allowed"
          });
        }
        return this._json(res, 200, { ok: true, schedule: result.schedule });
      }

      if (url === "/list-schedules") {
        const requestedChat = body.chatJid || ctx.chatJid;
        let effectiveChat = ctx.chatJid;
        if (body.chatJid && !areEquivalentChats(body.chatJid, ctx.chatJid, this.db)) {
          const deny = this._checkChatScope(ctx, body.chatJid, eff);
          if (deny) {
            if (eff.effectiveTier === "sandboxed") effectiveChat = ctx.chatJid;
            else return this._json(res, 403, { error: deny });
          } else {
            effectiveChat = requestedChat;
          }
        }
        const items = this.db.listScheduledMessages(effectiveChat, { status: "pending", limit: 30 });
        return this._json(res, 200, {
          ok: true,
          chatJid: effectiveChat,
          count: items.length,
          schedules: items
        });
      }

      if (url === "/cancel-schedule") {
        const { scheduleId } = body;
        if (!scheduleId) return this._json(res, 400, { error: "Missing required field: scheduleId" });
        const existing = this.db.getScheduledMessage(scheduleId);
        if (!existing || existing.status !== "pending") {
          return this._json(res, 404, { error: `Jadwal '${scheduleId}' tidak ditemukan atau sudah tidak aktif.` });
        }
        const deny = this._checkChatScope(ctx, existing.chatJid, eff);
        if (deny) return this._json(res, 403, { error: deny });

        const sender = eff.sender;
        const senderSet = expandEquivalentJids([sender.senderJid, sender.senderLid], this.db);
        const isCreator = senderSet.has(String(existing.createdByJid || "").toLowerCase());
        let allowed = Boolean(eff.isOwnerTurn || eff.isModTurn || isCreator);

        if (!allowed && String(existing.chatJid).endsWith("@g.us")) {
          try {
            const roleRes = await this.gatewayCall("group_roles", {
              groupJid: existing.chatJid,
              senderJid: sender.senderJid,
              senderLid: sender.senderLid,
              forceRefresh: true
            });
            allowed = Boolean(roleRes?.data?.senderIsGroupAdmin);
          } catch {}
        }

        if (!allowed) {
          return this._json(res, 403, {
            error: "Hanya pembuat pengingat, Admin Grup, Mod Bot, atau Owner Bot yang dapat membatalkan jadwal ini."
          });
        }

        const cancelled = this.db.cancelScheduledMessage(scheduleId, existing.chatJid);
        this._audit(ctx, eff, {
          targetChatJid: existing.chatJid,
          action: "wa_cancel_schedule",
          paramsSummary: { scheduleId },
          outcome: "allowed"
        });
        return this._json(res, 200, { ok: cancelled, scheduleId });
      }

      // -----------------------------------------------------------------------
      // Chat Discovery & Owner/Mod Control Plane Routes (v2.2)
      // -----------------------------------------------------------------------
      if (url === "/list-chats") {
        if (eff.effectiveTier === "sandboxed") {
          this._audit(ctx, eff, { action: "wa_list_chats", outcome: "denied", reason: "requires_mod_or_owner" });
          return this._json(res, 403, {
            error: "Security Violation: wa_list_chats hanya tersedia untuk Mod Bot atau Owner Bot."
          });
        }

        const excludeChatJids =
          eff.effectiveTier === "mod" ? getOwnerPrivateDmJids({ config: this.config, db: this.db }) : [];
        const allowedChatJids =
          eff.effectiveTier === "mod" && eff.modScope?.scopeType === "chats"
            ? eff.modScope.allowedChats
            : null;

        const chats = this.db.listChats({
          type: body.type || "all",
          query: body.query || "",
          onlyMuted: Boolean(body.onlyMuted),
          onlyWhitelisted: Boolean(body.onlyWhitelisted),
          excludeChatJids,
          allowedChatJids,
          limit: body.limit ?? 40
        });
        return this._json(res, 200, { ok: true, count: chats.length, chats });
      }

      if (url === "/list-groups") {
        if (eff.effectiveTier === "sandboxed") {
          this._audit(ctx, eff, { action: "wa_list_groups", outcome: "denied", reason: "requires_mod_or_owner" });
          return this._json(res, 403, {
            error: "Security Violation: wa_list_groups hanya tersedia untuk Mod Bot atau Owner Bot."
          });
        }

        if (body.refresh !== false) {
          try {
            await this.gatewayCall("list_groups", {}, 20000);
          } catch {}
        }

        const allowedChatJids =
          eff.effectiveTier === "mod" && eff.modScope?.scopeType === "chats"
            ? eff.modScope.allowedChats
            : null;

        const groups = this.db.listChats({
          type: "group",
          query: body.query || "",
          onlyMuted: Boolean(body.onlyMuted),
          onlyWhitelisted: Boolean(body.onlyWhitelisted),
          allowedChatJids,
          limit: body.limit ?? 50
        });
        return this._json(res, 200, { ok: true, count: groups.length, groups });
      }

      if (url === "/admin-settings") {
        if (eff.effectiveTier === "sandboxed") {
          this._audit(ctx, eff, { action: "wa_admin_settings", outcome: "denied", reason: "requires_mod_or_owner" });
          return this._json(res, 403, {
            error: "Security Violation: wa_admin_settings hanya tersedia untuk Mod Bot atau Owner Bot."
          });
        }

        const action = String(body.action || "").trim().toLowerCase();
        const ownerOnlyActions = new Set([
          "set_model",
          "reset_model",
          "set_access_mode",
          "whitelist_allow",
          "whitelist_disallow",
          "set_ttl",
          "set_alerts"
        ]);
        if (ownerOnlyActions.has(action) && eff.effectiveTier !== "owner") {
          this._audit(ctx, eff, {
            targetChatJid: body.chatJid || null,
            action: `wa_admin_settings:${action}`,
            outcome: "denied",
            reason: "owner_only_setting"
          });
          return this._json(res, 403, {
            error: `Security Violation: Aksi '${action}' hanya diizinkan untuk Owner Bot.`
          });
        }

        const targetChat = body.chatJid ? normalizeJidLower(body.chatJid) : normalizeJidLower(ctx.chatJid);
        const requireChatScope = () => {
          if (!targetChat || !isValidWhatsAppJid(targetChat)) {
            return { ok: false, status: 400, error: "Invalid or missing target chatJid." };
          }
          const deny = this._checkChatScope(ctx, targetChat, eff);
          if (deny) return { ok: false, status: 403, error: deny };
          return { ok: true };
        };

        if (action === "mute" || action === "unmute") {
          const check = requireChatScope();
          if (!check.ok) return this._json(res, check.status, { error: check.error });
          const updated = this.db.upsertChatSettings(targetChat, { muted: action === "mute" });
          this._audit(ctx, eff, { targetChatJid: targetChat, action: `admin_${action}`, outcome: "allowed" });
          if (eff.turnRole === "mod") {
            this._notifyOwnerIfNeeded(ctx, eff, {
              category: "mod_ops",
              severity: "info",
              title: `Mod menjalankan ${action}`,
              targetChatJid: targetChat
            });
          }
          return this._json(res, 200, { ok: true, action, settings: updated });
        }

        if (action === "blockuser" || action === "unblockuser") {
          const rawTarget = String(body.userJid || "").trim();
          if (!rawTarget) return this._json(res, 400, { error: "Missing required field: userJid" });
          const normalized = rawTarget.includes("@")
            ? normalizeJidLower(rawTarget)
            : `${rawTarget.replace(/\D/g, "")}@s.whatsapp.net`;
          if (!normalized || !isValidWhatsAppJid(normalized)) {
            return this._json(res, 400, { error: `Invalid userJid: '${rawTarget}'` });
          }

          // Anti-privilege-sabotage: nobody can block Owner; Mod cannot block Owner or other Mods!
          const targetRole = resolveSenderRole({ senderJid: normalized }, { config: this.config, db: this.db });
          if (action === "blockuser" && (targetRole.isOwner || (eff.effectiveTier === "mod" && targetRole.isMod))) {
            this._audit(ctx, eff, {
              targetChatJid: normalized,
              action: "admin_blockuser",
              outcome: "denied",
              reason: "cannot_block_privileged_role"
            });
            return this._json(res, 403, {
              error: `Security Violation: Tidak dapat memblokir ${targetRole.isOwner ? "Owner Bot" : "sesama Mod Bot"}.`
            });
          }

          if (action === "blockuser") {
            this.db.blockUser(normalized, body.reason || `Blocked by ${eff.turnRole} via wa_admin_settings`);
            this._audit(ctx, eff, { targetChatJid: normalized, action: "admin_blockuser", paramsSummary: { reason: body.reason || null }, outcome: "allowed" });
            if (eff.turnRole === "mod") {
              this._notifyOwnerIfNeeded(ctx, eff, {
                category: "mod_ops",
                severity: "warning",
                title: "Mod memblokir user",
                targetChatJid: normalized,
                detail: body.reason || "via MCP"
              });
            }
            return this._json(res, 200, { ok: true, action, userJid: normalized });
          }
          const ok = this.db.unblockUser(normalized);
          this._audit(ctx, eff, { targetChatJid: normalized, action: "admin_unblockuser", outcome: "allowed" });
          return this._json(res, 200, { ok, action, userJid: normalized });
        }

        if (action === "list_blocked") {
          const users = this.db.listBlockedUsers(body.limit ?? 50);
          return this._json(res, 200, { ok: true, count: users.length, blockedUsers: users });
        }

        if (action === "set_groupstatus") {
          const check = requireChatScope();
          if (!check.ok) return this._json(res, check.status, { error: check.error });
          const policy = String(body.policy || "").trim().toLowerCase();
          const mapped = policy === "off" ? "disabled" : policy === "reset" ? null : policy;
          if (mapped !== null && !["members", "admins", "disabled"].includes(mapped)) {
            return this._json(res, 400, { error: "policy must be 'members', 'admins', 'disabled'/'off', or 'reset'" });
          }
          const updated = this.db.upsertChatSettings(targetChat, { groupStatusPolicy: mapped });
          this._audit(ctx, eff, { targetChatJid: targetChat, action: "admin_groupstatus", paramsSummary: { policy: mapped }, outcome: "allowed" });
          return this._json(res, 200, { ok: true, settings: updated });
        }

        if (action === "set_trigger" || action === "reset_trigger" || action === "get_trigger") {
          const check = requireChatScope();
          if (!check.ok) return this._json(res, check.status, { error: check.error });
          if (!targetChat.endsWith("@g.us")) {
            return this._json(res, 400, { error: "Trigger hanya berlaku untuk grup (@g.us)." });
          }
          if (action === "get_trigger") {
            return this._json(res, 200, { ok: true, trigger: this.db.getGroupTrigger(targetChat) });
          }
          if (action === "reset_trigger") {
            const removed = this.db.deleteGroupTrigger(targetChat);
            this._audit(ctx, eff, { targetChatJid: targetChat, action: "admin_reset_trigger", outcome: "allowed" });
            return this._json(res, 200, { ok: removed, chatJid: targetChat });
          }
          const updated = this.db.setGroupTrigger(targetChat, {
            welcomeEnabled: body.welcomeEnabled,
            welcomeTemplate: body.welcomeTemplate,
            goodbyeEnabled: body.goodbyeEnabled,
            goodbyeTemplate: body.goodbyeTemplate,
            updatedBy: eff.sender?.senderJid || eff.turnRole
          });
          this._audit(ctx, eff, { targetChatJid: targetChat, action: "admin_set_trigger", outcome: "allowed" });
          return this._json(res, 200, { ok: true, trigger: updated });
        }

        // Owner-only settings below
        if (action === "set_model" || action === "reset_model") {
          const check = requireChatScope();
          if (!check.ok) return this._json(res, check.status, { error: check.error });
          if (action === "reset_model") {
            const updated = this.db.upsertChatSettings(targetChat, { model: null, effort: null });
            this._audit(ctx, eff, { targetChatJid: targetChat, action: "admin_reset_model", outcome: "allowed" });
            return this._json(res, 200, { ok: true, settings: updated });
          }
          const rawModel = String(body.model || "").trim();
          if (!rawModel) return this._json(res, 400, { error: "Missing required field: model" });
          const preset = MODEL_SHORTCUTS[rawModel.toLowerCase()];
          const parsed = preset || parseModelCommandArgs([rawModel, body.effort || ""]);
          const updated = this.db.upsertChatSettings(targetChat, { model: parsed.model, effort: parsed.effort });
          this._audit(ctx, eff, { targetChatJid: targetChat, action: "admin_set_model", paramsSummary: parsed, outcome: "allowed" });
          return this._json(res, 200, { ok: true, settings: updated });
        }

        if (action === "set_access_mode") {
          const mode = String(body.mode || "").trim().toLowerCase();
          if (!["open", "whitelist"].includes(mode)) {
            return this._json(res, 400, { error: "mode must be 'open' or 'whitelist'" });
          }
          this.db.setSystemSetting("access_mode", mode);
          this._audit(ctx, eff, { action: "admin_access_mode", paramsSummary: { mode }, outcome: "allowed" });
          return this._json(res, 200, { ok: true, accessMode: mode });
        }

        if (action === "whitelist_allow" || action === "whitelist_disallow") {
          const check = requireChatScope();
          if (!check.ok) return this._json(res, check.status, { error: check.error });
          const updated =
            action === "whitelist_allow"
              ? this.db.upsertChatSettings(targetChat, { allowed: true, muted: false })
              : this.db.upsertChatSettings(targetChat, { allowed: false });
          this._audit(ctx, eff, { targetChatJid: targetChat, action: `admin_${action}`, outcome: "allowed" });
          return this._json(res, 200, { ok: true, settings: updated });
        }

        if (action === "set_ttl") {
          const val = String(body.ttl || "").trim().toLowerCase();
          if (val === "reset") {
            this.db.deleteSystemSetting("session_ttl_ms");
          } else {
            const ms = parseDurationMs(val);
            if (ms === null) return this._json(res, 400, { error: `Invalid TTL duration: '${val}'` });
            this.db.setSystemSetting("session_ttl_ms", String(ms));
          }
          this.getSessionManager?.()?.refreshAllTtlTimers?.();
          this._audit(ctx, eff, { action: "admin_set_ttl", paramsSummary: { ttl: val }, outcome: "allowed" });
          return this._json(res, 200, { ok: true, ttl: val });
        }

        if (action === "set_alerts") {
          const enabled = body.enabled === true || String(body.enabled).toLowerCase() === "on";
          this.db.setSystemSetting("owner_alerts_enabled", enabled ? "true" : "false");
          this._audit(ctx, eff, { action: "admin_set_alerts", paramsSummary: { enabled }, outcome: "allowed" });
          return this._json(res, 200, { ok: true, ownerAlertsEnabled: enabled });
        }

        return this._json(res, 400, { error: `Unsupported admin-settings action: '${action}'` });
      }

      if (url === "/admin-sessions") {
        if (eff.effectiveTier === "sandboxed") {
          return this._json(res, 403, {
            error: "Security Violation: wa_admin_sessions hanya tersedia untuk Mod Bot atau Owner Bot."
          });
        }
        const sm = this.getSessionManager?.();
        if (!sm) return this._json(res, 503, { error: "SessionManager not attached" });

        const action = String(body.action || "list").trim().toLowerCase();
        if (action === "list") {
          let list = sm.listRuntimeSessions();
          if (eff.effectiveTier === "mod") {
            list = list.filter((s) => {
              if (isOwnerPrivateDm(s.chatJid, { config: this.config, db: this.db })) return false;
              const sc = isChatInModScope(eff.modScope, s.chatJid, { config: this.config, db: this.db });
              return sc.ok;
            });
          }
          const stats = sm.getSessionStats?.() || {};
          return this._json(res, 200, { ok: true, count: list.length, stats, sessions: list });
        }

        if (action === "end") {
          const targetSid = String(body.sessionId || "").trim();
          if (!targetSid) return this._json(res, 400, { error: "Missing required field: sessionId" });
          const targetSession = sm.sessions?.get?.(targetSid) || sm.coldSessions?.get?.(targetSid);
          if (!targetSession) return this._json(res, 404, { error: `Session '${targetSid}' tidak ditemukan.` });

          if (eff.effectiveTier === "mod") {
            const tTier = normalizeSessionTier(targetSession.sessionTier, {
              isElevated: targetSession.isElevated,
              ownerOnly: targetSession.ownerOnly
            });
            if (tTier === "owner_admin" || tTier === "owner_shared") {
              this._audit(ctx, eff, {
                targetChatJid: targetSession.chatJid,
                action: "admin_end_session",
                paramsSummary: { sessionId: targetSid },
                outcome: "denied",
                reason: "mod_cannot_kill_owner_session"
              });
              return this._json(res, 403, {
                error: "Security Violation: Mod Bot tidak diizinkan menghentikan sesi Elevated milik Owner Bot."
              });
            }
            const sc = isChatInModScope(eff.modScope, targetSession.chatJid, { config: this.config, db: this.db });
            if (!sc.ok) return this._json(res, 403, { error: sc.reason });
          }

          const ended = await sm.cancelOrEndSession({
            sessionId: targetSid,
            senderJid: eff.sender?.senderJid,
            senderLid: eff.sender?.senderLid,
            chatJid: targetSession.chatJid,
            isOwner: eff.effectiveTier === "owner",
            actorRole: eff.effectiveTier === "owner" ? "owner" : "mod",
            modScope: eff.modScope
          });
          this._audit(ctx, eff, {
            targetChatJid: targetSession.chatJid,
            action: "admin_end_session",
            paramsSummary: { sessionId: targetSid, ended },
            outcome: "allowed"
          });
          return this._json(res, 200, { ok: ended > 0, ended, sessionId: targetSid });
        }

        return this._json(res, 400, { error: `Unsupported admin-sessions action: '${action}'` });
      }

      if (url === "/admin-roles") {
        if (eff.effectiveTier !== "owner") {
          this._audit(ctx, eff, { action: "wa_admin_roles", outcome: "denied", reason: "owner_only" });
          return this._json(res, 403, {
            error: "Security Violation: wa_admin_roles hanya diizinkan untuk Owner Bot."
          });
        }
        const action = String(body.action || "list").trim().toLowerCase();
        if (action === "list") {
          const roles = this.db.listActiveBotRoles();
          return this._json(res, 200, {
            ok: true,
            ownerCount: (this.config.ownerJids || []).length,
            modCount: roles.length,
            mods: roles
          });
        }
        const rawUser = String(body.userJid || "").trim();
        if (!rawUser) return this._json(res, 400, { error: "Missing required field: userJid" });
        const normalized = rawUser.includes("@")
          ? normalizeJidLower(rawUser)
          : `${rawUser.replace(/\D/g, "")}@s.whatsapp.net`;
        if (!normalized || !isValidWhatsAppJid(normalized)) {
          return this._json(res, 400, { error: `Invalid userJid: '${rawUser}'` });
        }

        if (action === "add_mod") {
          const record = this.db.upsertBotRole({
            userJid: normalized,
            role: "mod",
            scopeType: body.scopeType === "chats" ? "chats" : "global",
            allowedChats: Array.isArray(body.allowedChats) ? body.allowedChats : [],
            addedBy: eff.sender?.senderJid || "owner",
            note: body.note || null
          });
          this._audit(ctx, eff, {
            targetChatJid: normalized,
            action: "admin_add_mod",
            paramsSummary: { scopeType: record.scopeType, allowedChats: record.allowedChats },
            outcome: "allowed"
          });
          return this._json(res, 200, { ok: true, mod: record });
        }

        if (action === "set_scope") {
          const updated = this.db.updateBotRoleScope(normalized, {
            scopeType: body.scopeType === "chats" ? "chats" : "global",
            allowedChats: Array.isArray(body.allowedChats) ? body.allowedChats : []
          });
          if (!updated) return this._json(res, 404, { error: `Mod '${normalized}' tidak ditemukan.` });
          this._audit(ctx, eff, {
            targetChatJid: normalized,
            action: "admin_set_mod_scope",
            paramsSummary: { scopeType: updated.scopeType, allowedChats: updated.allowedChats },
            outcome: "allowed"
          });
          return this._json(res, 200, { ok: true, mod: updated });
        }

        if (action === "remove_mod") {
          const ok = this.db.revokeBotRole(normalized);
          this._audit(ctx, eff, { targetChatJid: normalized, action: "admin_remove_mod", outcome: "allowed" });
          return this._json(res, 200, { ok, userJid: normalized });
        }

        return this._json(res, 400, { error: `Unsupported admin-roles action: '${action}'` });
      }

      if (url === "/admin-audit") {
        if (eff.effectiveTier === "sandboxed") {
          return this._json(res, 403, {
            error: "Security Violation: wa_admin_audit hanya tersedia untuk Mod Bot atau Owner Bot."
          });
        }
        // Mod Bot can only inspect their OWN audit trail; Owner inspects everything
        const logs = this.db.listAuditLogs({
          actorJid:
            eff.effectiveTier === "mod"
              ? eff.sender?.senderJid || eff.sender?.senderLid || "__none__"
              : body.actorJid || null,
          actorRole: eff.effectiveTier === "owner" ? body.actorRole || null : null,
          action: body.action || null,
          outcome: body.outcome || null,
          targetChatJid: body.targetChatJid || null,
          limit: body.limit ?? 25
        });
        return this._json(res, 200, { ok: true, count: logs.length, logs });
      }

      if (url === "/request-approval") {
        if (!this.approvalGate) {
          return this._json(res, 503, { error: "Owner Approval Gate tidak aktif pada daemon ini." });
        }

        // Prevent prompt-injected turns from flooding Owner DM
        ctx.approvalRequestCount = (ctx.approvalRequestCount || 0) + 1;
        if (ctx.approvalRequestCount > 2) {
          this._audit(ctx, eff, {
            action: "wa_request_approval",
            outcome: "denied",
            reason: "turn_rate_limit_exceeded"
          });
          return this._json(res, 429, {
            error: "Rate Limit: Maksimal 2 pengajuan approval gate per turn."
          });
        }

        const requesterRole =
          eff.turnRole === "mod" ? "mod" : eff.turnRole === "user" ? "user" : "agent";
        const requesterJid = eff.sender?.senderJid || eff.sender?.senderLid || null;
        const requesterName = eff.sender?.senderName || null;

        const result = await this.approvalGate.submitRequest({
          requesterJid,
          requesterName,
          requesterRole,
          sourceChatJid: ctx.chatJid,
          sourceSessionId: ctx.sessionId,
          actionType: body.actionType,
          summary: body.summary,
          payload: body.payload,
          ttlMs: body.ttlMs ?? null
        });

        if (!result.ok) {
          return this._json(res, result.status || 400, { error: result.error });
        }

        const displayNo = result.request.slotNo ?? result.request.id;
        return this._json(res, 200, {
          ok: true,
          request: {
            id: displayNo,
            slotNo: displayNo,
            requestId: result.request.id,
            status: result.request.status,
            actionType: result.request.actionType,
            summary: result.request.summary,
            expiresAt: result.request.expiresAt
          },
          ownerNotified: result.ownerNotified,
          message: `Permintaan persetujuan #${displayNo} telah dikirim ke Owner DM (!gate). Selesaikan turn ini tanpa menunggu; eksekusi akan berjalan otomatis di background jika disetujui Owner.`
        });
      }

      return this._json(res, 404, { error: `Unknown bridge endpoint: ${url}` });
    } catch (err) {
      this.logger.error?.({ err, url }, "[bridge-server] Request error");
      return this._json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async start(port = this.config.internalBridgePort) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          this._json(res, 500, { error: err.message });
        });
      });
      this.server.on("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : port;
        this.logger.info?.({ port: this.port }, "[bridge-server] Loopback authenticated bridge active");
        resolve(this.port);
      });
    });
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    this.server = null;
  }
}

export default BridgeServer;
