import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildCompactSummaryPrompt,
  buildFollowUpPrompt,
  buildInitialSessionPrompt
} from "./prompt-builder.js";
import { buildTurnMemoryContext } from "./memory-engine.js";
import { TurnFeedbackController } from "./feedback-controller.js";
import { resolveChatModel } from "../shared/config.js";
import { computeNextAnnouncerRunAt } from "./announcer/policy.js";
import {
  areEquivalentChats,
  expandEquivalentJids,
  isChatInModScope,
  normalizeSessionTier,
  resolveSenderRole
} from "../shared/rbac.js";

/**
 * Copies lazy-downloaded media into the session's own isolated `inbox/` folder
 * so `agy --sandbox` can natively read images, stickers, PDFs, audio, and video via `read_file`.
 */
export function stageMediaIntoSandbox(mediaData, sandboxDir, rootDir) {
  if (!mediaData || !sandboxDir) return mediaData;
  const srcPath = mediaData.absolutePath
    ? mediaData.absolutePath
    : mediaData.filePath
    ? path.isAbsolute(mediaData.filePath)
      ? mediaData.filePath
      : path.resolve(rootDir, mediaData.filePath)
    : null;

  if (!srcPath || !fs.existsSync(srcPath)) return mediaData;

  const resolvedSandbox = path.resolve(sandboxDir);
  if (path.resolve(srcPath).startsWith(resolvedSandbox + path.sep)) {
    return { ...mediaData, filePath: path.resolve(srcPath), absolutePath: path.resolve(srcPath) };
  }

  try {
    const inboxDir = path.join(resolvedSandbox, "inbox");
    if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
    const baseName = path.basename(srcPath);
    const destPath = path.join(inboxDir, baseName);
    if (!fs.existsSync(destPath)) {
      fs.copyFileSync(srcPath, destPath);
    }
    return {
      ...mediaData,
      originalPath: mediaData.filePath,
      filePath: destPath,
      absolutePath: destPath,
      relativeSandboxPath: path.join("inbox", baseName).replace(/\\/g, "/")
    };
  } catch {
    return mediaData;
  }
}

function parseSummaryOutput(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return { topic: null, summary: "" };
  const topicMatch = clean.match(/Topik\s*:\s*(.+)/i);
  const topic = topicMatch ? topicMatch[1].trim().slice(0, 100) : clean.split("\n")[0].slice(0, 80);
  const summary = clean.replace(/\s+\n/g, "\n").slice(0, 380);
  return { topic, summary };
}

/**
 * Manages true parallel `!agent` sessions keyed by `sessionId` (NOT `chatJid`!):
 * - Multiple `!agent` sessions in the same group run in parallel (up to `maxActiveSessions`).
 * - Replies within the SAME session serialize cleanly via that session's FIFO queue.
 * - Sliding TTL timer expires idle sessions, extracts a micro-overview before closing,
 *   cleans sandbox + agy history, and transitions to `expired_unnotified` for one-shot ❌.
 * - Survives `wa-gateway` logout/disconnect by pausing cleanly without restarting.
 */
export class SessionManager {
  constructor({ config, db, agyPool, bridgeServer, historyCleaner, gatewayCall, logger = console }) {
    this.config = config;
    this.db = db;
    this.agyPool = agyPool;
    this.bridgeServer = bridgeServer;
    this.historyCleaner = historyCleaner;
    this.gatewayCall = gatewayCall;
    this.logger = logger;

    this.sessions = new Map(); // sessionId -> Warm RuntimeSession
    this.coldSessions = new Map(); // sessionId -> ColdSessionRecord (0 MB agy RAM, resumable via --resume)
    this.globalQueue = []; // FIFO queue when all Warm slots are currently running
    this._drainingGlobalQueue = false;
    this.paused = true; // Starts paused until wa-gateway reports 'connected'
    this.userLastStart = new Map(); // senderJid -> timestamp
  }

  getColdSessionTtlMs() {
    return this.config.coldSessionTtlMs ?? 24 * 60 * 60 * 1000;
  }

  getMaxTotalSessions() {
    return Math.max(this.config.maxTotalSessions ?? 10, this.config.maxActiveSessions ?? 4);
  }

  /**
   * Restores surviving `cold` sessions from SQLite on daemon startup, sweeping any that
   * have already exceeded `coldSessionTtlMs` (24h) or `maxTotalSessions` (10).
   */
  restoreColdSessionsFromDb() {
    const coldRows = this.db.listColdSessions?.() || [];
    const now = Date.now();
    const coldTtlMs = this.getColdSessionTtlMs();
    const maxTotal = this.getMaxTotalSessions();
    let restored = 0;
    let expired = 0;

    for (const row of coldRows) {
      const ageMs = now - (row.lastActiveAt || row.createdAt || now);
      const isOverAge = coldTtlMs > 0 && ageMs >= coldTtlMs;
      const isOverCap = this.sessions.size + this.coldSessions.size >= maxTotal;

      if (isOverAge || isOverCap) {
        this._cleanupSessionAssets(row.sandboxDir, row.agyConversationId);
        this.db.markSessionExpiredUnnotified(row.sessionId);
        expired++;
        continue;
      }

      const coldEntry = {
        sessionId: row.sessionId,
        chatJid: row.chatJid,
        initiatorJid: row.initiatorJid,
        initiatorLid: null,
        initiatorName: row.initiatorName || row.initiatorJid,
        initiatorRole: row.isOwnerInitiator ? "owner" : "user",
        isOwnerInitiator: Boolean(row.isOwnerInitiator),
        isElevated: Boolean(row.isElevated),
        ownerOnly: Boolean(row.ownerOnly),
        sessionTier: row.sessionTier || (row.isElevated ? (row.ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed"),
        model: row.model || this.config.defaultModel,
        effort: row.effort || null,
        agyConversationId: row.agyConversationId || null,
        sandboxDir: row.sandboxDir || null,
        turnCount: row.turnCount || 0,
        createdAt: row.createdAt || now,
        lastActiveAt: row.lastActiveAt || now,
        coldEnteredAt: row.lastActiveAt || now,
        coldTimer: null
      };
      this.coldSessions.set(row.sessionId, coldEntry);
      this._armColdTimer(coldEntry);
      restored++;
    }

    if (restored > 0 || expired > 0) {
      this.logger.info?.(
        { restored, expired },
        "[session-manager] Restored Cold sessions from SQLite"
      );
    }
    return { restored, expired };
  }

  _cleanupSessionAssets(sandboxDir, convId, { delayMs = 0 } = {}) {
    const run = () => {
      if (sandboxDir) {
        try {
          this.historyCleaner?.cleanupSandboxDir?.(sandboxDir);
        } catch {}
      }
      if (convId && this.config.cleanupAgyHistory && this.config.agyHistoryMode === "auto") {
        try {
          this.historyCleaner?.deleteConversationArtifacts?.(convId);
        } catch {}
      }
    };
    if (delayMs > 0) {
      setTimeout(run, delayMs).unref?.();
    } else {
      run();
    }
  }

  setPaused(isPaused, reason = "") {
    const changed = this.paused !== Boolean(isPaused);
    this.paused = Boolean(isPaused);
    if (changed) {
      this.logger.info?.({ paused: this.paused, reason }, "[session-manager] Operational state changed");
    }
    if (!this.paused) {
      this.agyPool.prewarm("both");
    }
  }

  isPaused() {
    return this.paused;
  }

  checkCooldown(senderJid, isOwnerOrMod) {
    if (isOwnerOrMod || !this.config.userCooldownMs) return 0;
    const last = this.userLastStart.get(senderJid) || 0;
    const elapsed = Date.now() - last;
    if (elapsed < this.config.userCooldownMs) {
      return Math.ceil((this.config.userCooldownMs - elapsed) / 1000);
    }
    this.userLastStart.set(senderJid, Date.now());
    return 0;
  }

  async startNewSession(
    msg,
    { promptText, isElevated = false, ownerOnly = false, sessionTier = null, _fromGlobalQueue = false }
  ) {
    if (this.paused) {
      return { ok: false, reason: "paused" };
    }

    const roleInfo = resolveSenderRole(msg, { config: this.config, db: this.db });
    const resolvedTier = normalizeSessionTier(sessionTier, { isElevated, ownerOnly });
    const isAnnouncerSetup = resolvedTier === "announcer_setup";

    // If user already has an active/cold announcer_setup session in this chat, resume it cleanly instead of duplicating!
    if (isAnnouncerSetup) {
      const existingSetup = this.db.findActiveAnnouncerSetupSession(msg.chatJid, [
        msg.senderJid,
        msg.senderLid
      ]);
      if (existingSetup) {
        return this.continueSession(existingSetup.sessionId, msg, {
          promptText:
            promptText ||
            "Lanjutkan sesi setup Announcer ini dan tampilkan ringkasan target & draft/job saat ini.",
          _fromGlobalQueue
        });
      }
    }

    const effectiveCap = roleInfo.isOwner
      ? this.config.maxActiveSessions + (this.config.ownerReservedSessionSlots ?? 0)
      : this.config.maxActiveSessions;

    if (this.sessions.size >= effectiveCap) {
      // Demote oldest idle Warm session to Cold (0 MB RAM) to make room
      const demoted = await this._demoteOldestIdleWarmToCold();
      if (!demoted && this.sessions.size >= effectiveCap) {
        if (!_fromGlobalQueue) {
          const maxGlobalQueue = this.config.maxGlobalQueueSize ?? 10;
          if (this.globalQueue.length < maxGlobalQueue) {
            this.globalQueue.push({
              type: "start",
              msg,
              opts: { promptText, isElevated, ownerOnly, sessionTier },
              queuedAt: Date.now()
            });
            await this.gatewayCall("send_reaction", {
              to: msg.chatJid,
              messageId: msg.id,
              key: msg.key,
              emoji: "🕒"
            }).catch(() => {});
            return {
              ok: true,
              queued: true,
              reason: "global_queue",
              queuePosition: this.globalQueue.length
            };
          }
          await this.gatewayCall("send_message", {
            to: msg.chatJid,
            text: `⏳ *Semua slot sesi & antrean global sedang penuh (${this.sessions.size}/${this.config.maxActiveSessions} warm, ${this.globalQueue.length} antre).* Coba lagi sebentar atau akhiri sesi lama dengan \`!end\`.`,
            quoteMessageId: msg.id
          }).catch(() => {});
        }
        return { ok: false, reason: "capacity_full" };
      }
    }

    // Enforce total session cap (Warm + Cold <= maxTotalSessions) by evicting oldest Cold session
    this._enforceTotalSessionCap({ reserveOne: true });

    const chatSettings = this.db.getChatSettings(msg.chatJid);
    const { model, effort } = isAnnouncerSetup
      ? { model: this.config.announcerSetupModel || "gemini-helium-medium", effort: null }
      : resolveChatModel(chatSettings, this.config);

    const sessionId = isAnnouncerSetup
      ? `ann_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`
      : `ses_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const proc = this.agyPool.claim({
      sessionId,
      chatJid: msg.chatJid,
      isOwner: Boolean(roleInfo.isOwner),
      isElevated: Boolean(isElevated),
      ownerOnly: Boolean(ownerOnly),
      sessionTier: resolvedTier,
      model,
      effort
    });

    const runtime = {
      sessionId,
      chatJid: msg.chatJid,
      initiatorJid: msg.senderJid,
      initiatorLid: msg.senderLid || null,
      initiatorName: msg.senderName || msg.senderJid,
      initiatorRole: roleInfo.role,
      isOwnerInitiator: Boolean(roleInfo.isOwner),
      isElevated: Boolean(isElevated),
      ownerOnly: Boolean(ownerOnly),
      noTtl: false,
      sessionTier: resolvedTier,
      model,
      effort,
      proc,
      agyConversationId: proc.conversationId || null,
      sandboxDir: proc.sandboxDir,
      resumedFromCold: false,
      queue: [],
      running: false,
      activeAbort: null,
      turnCount: 0,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      ttlTimer: null,
      closing: false
    };

    this.sessions.set(sessionId, runtime);
    this.db.createSession({
      sessionId,
      chatJid: msg.chatJid,
      initiatorJid: msg.senderJid,
      initiatorName: msg.senderName || null,
      isOwnerInitiator: Boolean(roleInfo.isOwner),
      isElevated: Boolean(isElevated),
      ownerOnly: Boolean(ownerOnly),
      noTtl: false,
      sessionTier: resolvedTier,
      model,
      effort,
      agyConversationId: proc.conversationId || null,
      sandboxDir: proc.sandboxDir
    });

    this._resetTtlTimer(runtime);
    this._enqueueTurn(runtime, { msg, promptText, isFirstTurn: true });
    return { ok: true, sessionId, sessionTier: resolvedTier };
  }

  async continueSession(sessionId, msg, { promptText, _fromGlobalQueue = false }) {
    if (this.paused) {
      return { ok: false, reason: "paused" };
    }
    let runtime = this.sessions.get(sessionId);
    let rehydrated = false;

    if (!runtime || runtime.closing) {
      // Check in-memory Cold registry or SQLite for a resumable Cold (or surviving active) session
      const coldEntry = this.coldSessions.get(sessionId) || null;
      const dbSession = this.db.getSession(sessionId);
      const source = coldEntry || (dbSession && (dbSession.status === "cold" || dbSession.status === "active") ? dbSession : null);

      if (source) {
        const roleInfo = resolveSenderRole(msg, { config: this.config, db: this.db });
        // Lock announcer_setup continuation strictly to its initiator (or Owner)
        if (source.sessionTier === "announcer_setup") {
          const senderSet = expandEquivalentJids([msg.senderJid, msg.senderLid], this.db);
          const initSet = expandEquivalentJids([source.initiatorJid, source.initiatorLid], this.db);
          const isSameInitiator = [...senderSet].some((id) => initSet.has(id));
          if (!isSameInitiator && !roleInfo.isOwner) {
            await this.gatewayCall("send_reaction", {
              to: msg.chatJid,
              messageId: msg.id,
              key: msg.key,
              emoji: "🔒"
            }).catch(() => {});
            return { ok: false, reason: "announcer_setup_initiator_only" };
          }
        }

        // Ensure a Warm slot is available before waking Cold -> Warm
        const effectiveCap = roleInfo.isOwner
          ? this.config.maxActiveSessions + (this.config.ownerReservedSessionSlots ?? 0)
          : this.config.maxActiveSessions;

        if (this.sessions.size >= effectiveCap) {
          const demoted = await this._demoteOldestIdleWarmToCold();
          if (!demoted && this.sessions.size >= effectiveCap) {
            if (!_fromGlobalQueue) {
              const maxGlobalQueue = this.config.maxGlobalQueueSize ?? 10;
              if (this.globalQueue.length < maxGlobalQueue) {
                this.globalQueue.push({
                  type: "continue",
                  sessionId,
                  msg,
                  opts: { promptText },
                  queuedAt: Date.now()
                });
                await this.gatewayCall("send_reaction", {
                  to: msg.chatJid,
                  messageId: msg.id,
                  key: msg.key,
                  emoji: "🕒"
                }).catch(() => {});
                return {
                  ok: true,
                  sessionId,
                  queued: true,
                  reason: "global_queue",
                  queuePosition: this.globalQueue.length
                };
              }
              await this.gatewayCall("send_reaction", {
                to: msg.chatJid,
                messageId: msg.id,
                key: msg.key,
                emoji: "🚫"
              }).catch(() => {});
            }
            return { ok: false, reason: "capacity_full", sessionId };
          }
        }

        // Clear Cold state and promote to Warm via `agy --resume`
        if (coldEntry) {
          if (coldEntry.coldTimer) clearTimeout(coldEntry.coldTimer);
          this.coldSessions.delete(sessionId);
        }

        const model =
          source.model ||
          (source.sessionTier === "announcer_setup"
            ? this.config.announcerSetupModel || "gemini-helium-medium"
            : this.config.defaultModel);
        const effort = source.effort ?? null;
        const resumeConvId = source.agyConversationId || dbSession?.agyConversationId || null;
        const existingSandboxDir = source.sandboxDir || dbSession?.sandboxDir || null;

        const proc = this.agyPool.claim({
          sessionId,
          chatJid: source.chatJid,
          isOwner: Boolean(source.isOwnerInitiator),
          isElevated: Boolean(source.isElevated),
          ownerOnly: Boolean(source.ownerOnly),
          sessionTier: source.sessionTier || "sandboxed",
          model,
          effort,
          resumeConversationId: resumeConvId,
          existingSandboxDir
        });

        runtime = {
          sessionId,
          chatJid: source.chatJid,
          initiatorJid: source.initiatorJid,
          initiatorLid: source.initiatorLid || null,
          initiatorName: source.initiatorName || msg.senderName || source.initiatorJid,
          initiatorRole: source.initiatorRole || (source.isOwnerInitiator ? "owner" : "user"),
          isOwnerInitiator: Boolean(source.isOwnerInitiator),
          isElevated: Boolean(source.isElevated),
          ownerOnly: Boolean(source.ownerOnly),
          noTtl: false,
          sessionTier: source.sessionTier || "sandboxed",
          model,
          effort,
          proc,
          agyConversationId: resumeConvId || proc.conversationId || null,
          sandboxDir: proc.sandboxDir,
          resumedFromCold: Boolean(resumeConvId),
          queue: [],
          running: false,
          activeAbort: null,
          turnCount: source.turnCount || 0,
          createdAt: source.createdAt || Date.now(),
          lastActiveAt: Date.now(),
          ttlTimer: null,
          closing: false
        };
        this.sessions.set(sessionId, runtime);
        this.db.markSessionActive(sessionId, { agyConversationId: runtime.agyConversationId });
        rehydrated = true;

        this.logger.info?.(
          { sessionId, chatJid: runtime.chatJid, resumeConvId: Boolean(resumeConvId) },
          "[session-manager] Promoted Cold session back to Warm"
        );
      } else {
        // In-memory runtime & cold record already gone; treat as expired once
        this.db.unbindSession(sessionId);
        await this.gatewayCall("send_reaction", {
          to: msg.chatJid,
          messageId: msg.id,
          key: msg.key,
          emoji: "❌"
        }).catch(() => {});
        return { ok: false, reason: "expired" };
      }
    }

    // Lock active announcer_setup session strictly to initiator or Owner
    if (runtime.sessionTier === "announcer_setup" && !rehydrated) {
      const senderSet = expandEquivalentJids([msg.senderJid, msg.senderLid], this.db);
      const initSet = expandEquivalentJids([runtime.initiatorJid, runtime.initiatorLid], this.db);
      const roleInfo = resolveSenderRole(msg, { config: this.config, db: this.db });
      const isSameInitiator = [...senderSet].some((id) => initSet.has(id));
      if (!isSameInitiator && !roleInfo.isOwner) {
        await this.gatewayCall("send_reaction", {
          to: msg.chatJid,
          messageId: msg.id,
          key: msg.key,
          emoji: "🔒"
        }).catch(() => {});
        return { ok: false, reason: "announcer_setup_initiator_only" };
      }
    }

    this._resetTtlTimer(runtime);

    // If this session is currently busy running a turn, queue safely (FIFO) without interrupting it
    if (runtime.running) {
      const maxQueue = this.config.maxSessionQueueSize ?? 3;
      if (runtime.queue.length >= maxQueue) {
        this.gatewayCall("send_reaction", {
          to: msg.chatJid,
          messageId: msg.id,
          key: msg.key,
          emoji: "🚫"
        }).catch(() => {});
        return { ok: false, reason: "session_queue_full", sessionId };
      }

      this.gatewayCall("send_reaction", {
        to: msg.chatJid,
        messageId: msg.id,
        key: msg.key,
        emoji: "🕒"
      }).catch(() => {});
    }

    const useInitialPrompt = rehydrated && !runtime.resumedFromCold;
    this._enqueueTurn(runtime, {
      msg,
      promptText,
      isFirstTurn: useInitialPrompt,
      announcerResumeNote:
        rehydrated && runtime.sessionTier === "announcer_setup"
          ? "Sesi setup dilanjutkan dari Cold state. Muat savedata & draft job terbaru lewat wa_announcer_list_targets & wa_announcer_list_jobs bila perlu."
          : null
    });
    return { ok: true, sessionId, rehydrated, queued: runtime.running, queuePosition: runtime.queue.length };
  }

  /**
   * Explicitly closes an `announcer_setup` session (`!announcer-save` / `!aktif` vs `!end`).
   * Only activates draft jobs when `activate === true`!
   */
  async closeAnnouncerSetupSession({
    sessionId = null,
    senderJid,
    senderLid = null,
    chatJid,
    activate = true
  }) {
    let targetSession = sessionId ? this.db.getSession(sessionId) : null;
    if (!targetSession || targetSession.sessionTier !== "announcer_setup" || !["active", "cold"].includes(targetSession.status)) {
      targetSession = this.db.findActiveAnnouncerSetupSession(chatJid, [senderJid, senderLid]);
    }

    let activatedJobs = [];
    if (activate) {
      activatedJobs = this.db.activateDraftAnnouncerJobs({
        setupSessionId: targetSession?.sessionId || null,
        creatorJids: [senderJid, senderLid],
        computeNextRunFn: (job, now) => computeNextAnnouncerRunAt(job, now)
      });
    }

    if (targetSession) {
      const runtime = this.sessions.get(targetSession.sessionId);
      if (runtime) {
        try {
          runtime.activeAbort?.abort();
        } catch {}
        runtime.queue.length = 0;
        await this.expireSession(runtime.sessionId, { skipSummary: true, reason: activate ? "announcer_saved" : "announcer_cancelled" });
      } else if (this.coldSessions.has(targetSession.sessionId)) {
        await this.expireColdSession(targetSession.sessionId, { reason: activate ? "announcer_saved" : "announcer_cancelled" });
      } else {
        this._cleanupSessionAssets(targetSession.sandboxDir, targetSession.agyConversationId);
        this.db.unbindSession(targetSession.sessionId);
      }
    }

    return {
      closedSessionId: targetSession?.sessionId || null,
      activatedJobs
    };
  }

  async cancelOrEndSession({
    sessionId = null,
    senderJid,
    senderLid = null,
    chatJid,
    isOwner = false,
    actorRole = null,
    modScope = null
  }) {
    const resolvedRole = actorRole || (isOwner ? "owner" : "user");
    const senderSet = expandEquivalentJids([senderJid, senderLid], this.db);

    const isInitiator = (s) => {
      const initSet = expandEquivalentJids([s.initiatorJid, s.initiatorLid], this.db);
      for (const id of senderSet) {
        if (initSet.has(id)) return true;
      }
      return s.initiatorJid === senderJid;
    };

    const canTerminate = (s) => {
      if (resolvedRole === "owner") return true;
      if (isInitiator(s)) return true;
      if (resolvedRole === "mod") {
        // Mod Bot cannot terminate Owner Elevated sessions!
        if (s.sessionTier === "owner_admin" || s.sessionTier === "owner_shared") return false;
        const sc = isChatInModScope(modScope || { scopeType: "global", allowedChats: [] }, s.chatJid, {
          config: this.config,
          db: this.db
        });
        return sc.ok;
      }
      return false;
    };

    const warmTargets = [];
    const coldTargets = [];
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s && canTerminate(s)) warmTargets.push(s);
      const c = this.coldSessions.get(sessionId);
      if (c && canTerminate(c)) coldTargets.push(c);
    } else {
      for (const s of this.sessions.values()) {
        if (areEquivalentChats(s.chatJid, chatJid, this.db) && canTerminate(s)) {
          warmTargets.push(s);
        }
      }
      for (const c of this.coldSessions.values()) {
        if (areEquivalentChats(c.chatJid, chatJid, this.db) && canTerminate(c)) {
          coldTargets.push(c);
        }
      }
    }

    let ended = 0;
    for (const s of warmTargets) {
      try {
        s.activeAbort?.abort();
      } catch {}
      s.queue.length = 0;
      await this.expireSession(s.sessionId, { skipSummary: true, reason: "manual_end" });
      ended++;
    }
    for (const c of coldTargets) {
      await this.expireColdSession(c.sessionId, { reason: "manual_end" });
      ended++;
    }

    // Also close any persisted announcer_setup session in DB for this chat/sender
    if (ended === 0) {
      const persistedSetup = this.db.findActiveAnnouncerSetupSession(chatJid, [senderJid, senderLid]);
      if (persistedSetup && (!sessionId || persistedSetup.sessionId === sessionId)) {
        this._cleanupSessionAssets(persistedSetup.sandboxDir, persistedSetup.agyConversationId);
        this.db.unbindSession(persistedSetup.sessionId);
        ended++;
      }
    }
    return ended;
  }

  _enqueueTurn(runtime, item) {
    runtime.queue.push(item);
    if (!runtime.running) {
      setImmediate(() => this._drainSessionQueue(runtime));
    }
  }

  async _drainSessionQueue(runtime) {
    if (runtime.running || runtime.closing) return;
    const next = runtime.queue.shift();
    if (!next) return;

    runtime.running = true;
    const { msg, promptText, isFirstTurn, announcerResumeNote = null } = next;
    const turnId = `turn_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
    const abortController = new AbortController();
    runtime.activeAbort = abortController;

    const timeoutMs = runtime.isElevated
      ? this.config.turnTimeoutMs
      : this.config.sandboxedTurnTimeoutMs;
    const inactivityTimeoutMs = this.config.turnInactivityTimeoutMs ?? 300000;

    const turnRoleInfo = resolveSenderRole(msg, { config: this.config, db: this.db });
    const turnSenderPayload = {
      senderJid: msg.senderJid,
      senderLid: msg.senderLid,
      senderName: msg.senderName,
      isOwner: Boolean(turnRoleInfo.isOwner),
      isMod: Boolean(turnRoleInfo.isMod),
      botRole: turnRoleInfo.role,
      modScope: turnRoleInfo.isMod
        ? { scopeType: turnRoleInfo.scopeType, allowedChats: turnRoleInfo.allowedChats }
        : null
    };

    const feedback = new TurnFeedbackController({
      gatewayCall: this.gatewayCall,
      db: this.db,
      config: this.config,
      chatJid: runtime.chatJid,
      chatAlt: msg.chatAlt || null,
      triggerMsgId: msg.id,
      triggerKey: msg.key,
      sessionId: runtime.sessionId,
      turnId,
      isElevated: runtime.isElevated,
      ownerOnly: runtime.ownerOnly,
      sessionTier: runtime.sessionTier,
      timeoutMs,
      inactivityTimeoutMs
    });

    this.bridgeServer.setTokenFeedback(runtime.proc.processToken, feedback);
    this.bridgeServer.setTokenTurnSender(runtime.proc.processToken, turnSenderPayload);
    await feedback.start();

    try {
      // Resolve live (cached 60s) group admin roles for group chats so AI knows who is admin on EVERY turn
      let groupRoles = null;
      if (msg.isGroup && runtime.chatJid.endsWith("@g.us")) {
        try {
          const roleRes = await this.gatewayCall("group_roles", {
            groupJid: runtime.chatJid,
            senderJid: msg.senderJid,
            senderLid: msg.senderLid
          });
          if (roleRes?.ok && roleRes.data) {
            groupRoles = roleRes.data;
          }
        } catch (err) {
          this.logger.warn?.({ err: err.message, chatJid: runtime.chatJid }, "[session-manager] group_roles lookup warning");
        }
      }
      // Lazy media downloads strictly on demand for triggered / active turns
      // Stage into session sandbox/inbox/ so `agy --sandbox` can always inspect them via read_file
      let attachedMedia = null;
      if (msg.media) {
        try {
          const dl = await this.gatewayCall("download_media", { messageId: msg.id });
          if (dl?.ok && dl.data) {
            attachedMedia = stageMediaIntoSandbox(dl.data, runtime.sandboxDir, this.config.rootDir);
          }
        } catch (err) {
          this.logger.warn?.({ err: err.message, msgId: msg.id }, "[session-manager] Attached media download warning");
        }
      }

      let quotedMedia = null;
      if (msg.quoted?.id && msg.quoted?.hasMedia) {
        try {
          const dl = await this.gatewayCall("download_media", { messageId: msg.quoted.id });
          if (dl?.ok && dl.data) {
            quotedMedia = stageMediaIntoSandbox(dl.data, runtime.sandboxDir, this.config.rootDir);
          }
        } catch (err) {
          this.logger.warn?.(
            { err: err.message, quotedId: msg.quoted.id },
            "[session-manager] Quoted media download warning"
          );
        }
      }

      // If process died unexpectedly between turns, respawn a fresh warm one for this session
      if (runtime.proc.closed) {
        this.bridgeServer.revokeToken(runtime.proc.processToken);
        runtime.proc = this.agyPool.claim({
          sessionId: runtime.sessionId,
          chatJid: runtime.chatJid,
          isOwner: runtime.isOwnerInitiator,
          isElevated: runtime.isElevated,
          ownerOnly: runtime.ownerOnly,
          sessionTier: runtime.sessionTier,
          model: runtime.model,
          effort: runtime.effort
        });
        runtime.sandboxDir = runtime.proc.sandboxDir;
        this.bridgeServer.setTokenFeedback(runtime.proc.processToken, feedback);
        this.bridgeServer.setTokenTurnSender(runtime.proc.processToken, turnSenderPayload);
      }

      // Build isolated per-chat Active Memory context (thin index on Turn 1 + real-time triggered entries + intent cues)
      const memoryContext = buildTurnMemoryContext(this.db, runtime.chatJid, {
        promptText,
        quotedText: msg.quoted?.text || "",
        isFirstTurn
      });

      const msgWithRole = {
        ...msg,
        isOwner: turnRoleInfo.isOwner,
        isMod: turnRoleInfo.isMod,
        botRole: turnRoleInfo.role
      };

      let prompt;
      if (isFirstTurn) {
        if (promptText && !runtime.firstUserPrompt) {
          runtime.firstUserPrompt = String(promptText).replace(/\s+/g, " ").trim();
        }
        const recentOverviews = this.db.getRecentOverviews(
          runtime.chatJid,
          3,
          24 * 60 * 60 * 1000
        );
        const chatPersona = this.db.getChatSettings(runtime.chatJid)?.persona || null;
        prompt = buildInitialSessionPrompt({
          msg: msgWithRole,
          promptText,
          session: runtime,
          attachedMedia,
          quotedMedia,
          groupRoles,
          recentOverviews,
          memoryContext,
          chatPersona,
          projectsDir: this.config.projectsDir,
          announcerResumeNote
        });
      } else {
        prompt = buildFollowUpPrompt({
          msg: msgWithRole,
          promptText,
          session: runtime,
          attachedMedia,
          quotedMedia,
          groupRoles,
          memoryContext
        });
      }

      let result;
      try {
        result = await runtime.proc.sendTurn(prompt, {
          timeoutMs,
          inactivityTimeoutMs,
          signal: abortController.signal,
          onProgress: (progress) => feedback.onProgress(progress)
        });
      } catch (resumeErr) {
        // Graceful fallback: if resuming a Cold session via `agy --resume` fails, rebuild fresh in same sandboxDir!
        if (runtime.resumedFromCold && !abortController.signal.aborted) {
          this.logger.warn?.(
            { err: resumeErr.message, sessionId: runtime.sessionId, prevConvId: runtime.agyConversationId },
            "[session-manager] Cold --resume failed; falling back to fresh agy process in same sandbox"
          );
          this.bridgeServer.revokeToken(runtime.proc.processToken);
          runtime.proc.dispose({ preserveHistory: false });
          runtime.resumedFromCold = false;
          runtime.proc = this.agyPool.claim({
            sessionId: runtime.sessionId,
            chatJid: runtime.chatJid,
            isOwner: runtime.isOwnerInitiator,
            isElevated: runtime.isElevated,
            ownerOnly: runtime.ownerOnly,
            sessionTier: runtime.sessionTier,
            model: runtime.model,
            effort: runtime.effort,
            resumeConversationId: null,
            existingSandboxDir: runtime.sandboxDir
          });
          runtime.sandboxDir = runtime.proc.sandboxDir;
          this.bridgeServer.setTokenFeedback(runtime.proc.processToken, feedback);
          this.bridgeServer.setTokenTurnSender(runtime.proc.processToken, turnSenderPayload);

          const recentOverviews = this.db.getRecentOverviews(runtime.chatJid, 3, 24 * 60 * 60 * 1000);
          const fallbackPersona = this.db.getChatSettings(runtime.chatJid)?.persona || null;
          const fallbackPrompt = buildInitialSessionPrompt({
            msg: msgWithRole,
            promptText,
            session: runtime,
            attachedMedia,
            quotedMedia,
            groupRoles,
            recentOverviews,
            memoryContext,
            chatPersona: fallbackPersona,
            projectsDir: this.config.projectsDir,
            announcerResumeNote:
              announcerResumeNote ||
              "Catatan: Sesi sebelumnya baru saja dibangun ulang otomatis dari Cold state (resume history gagal), namun seluruh file di folder sandbox masih utuh."
          });
          result = await runtime.proc.sendTurn(fallbackPrompt, {
            timeoutMs,
            inactivityTimeoutMs,
            signal: abortController.signal,
            onProgress: (progress) => feedback.onProgress(progress)
          });
        } else {
          throw resumeErr;
        }
      }

      runtime.resumedFromCold = false;
      runtime.turnCount++;
      runtime.lastActiveAt = Date.now();
      if (result?.ok && typeof result.stdout === "string" && result.stdout.trim()) {
        runtime.lastBotReply = result.stdout.replace(/\s+/g, " ").trim().slice(0, 160);
      }
      const resolvedConvId = result?.conversationId || runtime.proc.conversationId || runtime.agyConversationId || null;
      if (resolvedConvId) runtime.agyConversationId = resolvedConvId;
      this.db.touchSession(runtime.sessionId, {
        incrementTurn: true,
        agyConversationId: resolvedConvId
      });

      await feedback.finish({
        ok: Boolean(result?.ok),
        stdout: result?.stdout || "",
        aborted: Boolean(result?.aborted),
        timedOut: Boolean(result?.timedOut),
        timeoutReason: result?.timeoutReason || null,
        errorMessage: !result?.ok ? result?.stderr : null
      });
    } catch (err) {
      this.logger.error?.({ err, sessionId: runtime.sessionId }, "[session-manager] Turn execution failed");
      await feedback.finish({
        ok: false,
        errorMessage: err instanceof Error ? err.message : String(err)
      });
    } finally {
      this.bridgeServer.setTokenFeedback(runtime.proc.processToken, null);
      this.bridgeServer.setTokenTurnSender(runtime.proc.processToken, null);
      runtime.activeAbort = null;
      runtime.running = false;
      this._resetTtlTimer(runtime);

      if (!runtime.closing && runtime.queue.length > 0) {
        setImmediate(() => this._drainSessionQueue(runtime));
      } else if (!runtime.closing && this.globalQueue.length > 0) {
        setImmediate(() => this._drainGlobalQueue());
      }
    }
  }

  getEffectiveSessionTtlMs() {
    const raw = this.db?.getSystemSetting?.("session_ttl_ms", null);
    if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
      const parsed = Number.parseInt(String(raw), 10);
      if (Number.isFinite(parsed) && (parsed === 0 || parsed >= 10000)) {
        return parsed;
      }
    }
    return this.config.sessionTtlMs ?? 600000;
  }

  refreshAllTtlTimers() {
    for (const runtime of this.sessions.values()) {
      this._resetTtlTimer(runtime);
    }
  }

  _resetTtlTimer(runtime) {
    if (runtime.ttlTimer) {
      clearTimeout(runtime.ttlTimer);
      runtime.ttlTimer = null;
    }
    if (runtime.closing) return;

    const ttlMs = this.getEffectiveSessionTtlMs();
    if (!ttlMs || ttlMs <= 0) {
      // Warm TTL disabled: session stays Warm until evicted via LRU (maxActiveSessions) or !end
      return;
    }
    runtime.ttlTimer = setTimeout(() => {
      if (runtime.running) {
        // Never demote mid-turn; re-check after current turn finishes
        this._resetTtlTimer(runtime);
        return;
      }
      this.demoteToCold(runtime.sessionId, { reason: "warm_ttl_idle" }).catch(() => {});
    }, ttlMs);
    if (runtime.ttlTimer.unref) runtime.ttlTimer.unref();
  }

  _armColdTimer(coldEntry) {
    if (coldEntry.coldTimer) {
      clearTimeout(coldEntry.coldTimer);
      coldEntry.coldTimer = null;
    }
    const coldTtlMs = this.getColdSessionTtlMs();
    if (!coldTtlMs || coldTtlMs <= 0) return;

    const elapsed = Date.now() - (coldEntry.lastActiveAt || coldEntry.coldEnteredAt || Date.now());
    const remaining = Math.max(1000, coldTtlMs - elapsed);
    coldEntry.coldTimer = setTimeout(() => {
      this.expireColdSession(coldEntry.sessionId, { reason: "cold_ttl_expired" }).catch(() => {});
    }, remaining);
    if (coldEntry.coldTimer.unref) coldEntry.coldTimer.unref();
  }

  /**
   * Demotes an idle Warm session to Cold (0 MB agy RAM):
   * - Disposes `agy` process WITHOUT deleting conversation history or sandbox dir
   * - Marks SQLite row `status = 'cold'` so replies auto-resume via `agy --resume`
   * - Arms 24h Cold TTL timer; after expiry, deletes sandbox + history just like `!end`
   */
  async demoteToCold(sessionId, { reason = "warm_ttl_idle" } = {}) {
    const runtime = this.sessions.get(sessionId);
    if (!runtime || runtime.closing || runtime.running) return false;
    runtime.closing = true;
    if (runtime.ttlTimer) clearTimeout(runtime.ttlTimer);
    this.sessions.delete(sessionId);

    const convId = runtime.proc?.conversationId || runtime.agyConversationId || null;
    this.logger.info?.(
      { sessionId, chatJid: runtime.chatJid, turns: runtime.turnCount, reason, hasConvId: Boolean(convId) },
      "[session-manager] Demoting idle Warm session to Cold (0 MB RAM)"
    );

    this.bridgeServer.revokeToken(runtime.proc.processToken);
    runtime.proc.dispose({ preserveHistory: true });
    this.db.markSessionCold(sessionId, { agyConversationId: convId });

    const now = Date.now();
    const coldEntry = {
      sessionId: runtime.sessionId,
      chatJid: runtime.chatJid,
      initiatorJid: runtime.initiatorJid,
      initiatorLid: runtime.initiatorLid || null,
      initiatorName: runtime.initiatorName,
      initiatorRole: runtime.initiatorRole,
      isOwnerInitiator: runtime.isOwnerInitiator,
      isElevated: runtime.isElevated,
      ownerOnly: runtime.ownerOnly,
      sessionTier: runtime.sessionTier,
      model: runtime.model,
      effort: runtime.effort,
      agyConversationId: convId,
      sandboxDir: runtime.sandboxDir,
      turnCount: runtime.turnCount,
      createdAt: runtime.createdAt,
      lastActiveAt: runtime.lastActiveAt,
      coldEnteredAt: now,
      coldTimer: null
    };
    this.coldSessions.set(sessionId, coldEntry);
    this._armColdTimer(coldEntry);
    this._enforceTotalSessionCap({ reserveOne: false });

    if (this.globalQueue.length > 0) {
      setImmediate(() => this._drainGlobalQueue());
    }
    return true;
  }

  /**
   * Backwards-compatible alias for `demoteToCold`.
   */
  async reapIdlePersistentWorker(sessionId) {
    return this.demoteToCold(sessionId, { reason: "announcer_idle_cold" });
  }

  /**
   * Permanently deletes a Cold session (sandbox + agy history + marks expired_unnotified -> 1x ❌ on stale reply).
   */
  async expireColdSession(sessionId, { reason = "cold_ttl_expired" } = {}) {
    const cold = this.coldSessions.get(sessionId);
    if (!cold) return false;
    if (cold.coldTimer) clearTimeout(cold.coldTimer);
    this.coldSessions.delete(sessionId);

    this.logger.info?.(
      { sessionId, chatJid: cold.chatJid, turns: cold.turnCount, reason },
      "[session-manager] Expiring Cold session permanently"
    );

    this._cleanupSessionAssets(cold.sandboxDir, cold.agyConversationId);
    this.db.markSessionExpiredUnnotified(sessionId);
    return true;
  }

  _enforceTotalSessionCap({ reserveOne = false } = {}) {
    const maxTotal = this.getMaxTotalSessions();
    const limit = reserveOne ? Math.max(0, maxTotal - 1) : maxTotal;
    while (this.sessions.size + this.coldSessions.size > limit && this.coldSessions.size > 0) {
      let oldestCold = null;
      for (const c of this.coldSessions.values()) {
        if (!oldestCold || c.lastActiveAt < oldestCold.lastActiveAt) {
          oldestCold = c;
        }
      }
      if (!oldestCold) break;
      this.expireColdSession(oldestCold.sessionId, { reason: "total_cap_evict" }).catch(() => {});
    }
  }

  async _demoteOldestIdleWarmToCold() {
    let oldest = null;
    for (const s of this.sessions.values()) {
      if (!s.running && !s.closing) {
        if (!oldest || s.lastActiveAt < oldest.lastActiveAt) {
          oldest = s;
        }
      }
    }
    if (!oldest) return false;
    return this.demoteToCold(oldest.sessionId, { reason: "warm_cap_lru" });
  }

  async _drainGlobalQueue() {
    if (this._drainingGlobalQueue || this.paused || this.globalQueue.length === 0) return;
    this._drainingGlobalQueue = true;
    try {
      while (this.globalQueue.length > 0 && !this.paused) {
        const next = this.globalQueue[0];
        let res;
        if (next.type === "start") {
          res = await this.startNewSession(next.msg, { ...next.opts, _fromGlobalQueue: true });
        } else {
          res = await this.continueSession(next.sessionId, next.msg, { ...next.opts, _fromGlobalQueue: true });
        }
        if (res?.reason === "capacity_full") {
          // Still all Warm slots busy; stop draining and wait for next turn finish
          break;
        }
        this.globalQueue.shift();
      }
    } finally {
      this._drainingGlobalQueue = false;
    }
  }

  /**
   * Gracefully expires a session:
   * 1. Extracts a micro-overview (<=350 chars) while agy is still warm (zero cold-start).
   * 2. Disposes agy process, revokes bridge token, removes sandbox dir & agy brain history.
   * 3. Marks session `expired_unnotified` so the first stale reply triggers 1x ❌ + unbind.
   */
  async expireSession(sessionId, { skipSummary = false, reason = "ttl_idle" } = {}) {
    const runtime = this.sessions.get(sessionId);
    if (!runtime || runtime.closing) return;

    runtime.closing = true;
    if (runtime.ttlTimer) clearTimeout(runtime.ttlTimer);
    this.sessions.delete(sessionId);

    this.logger.info?.(
      { sessionId, chatJid: runtime.chatJid, turns: runtime.turnCount, reason },
      "[session-manager] Expiring session"
    );

    // 1. Optional compact micro-summary:
    //    - 1-turn sessions: deterministic 0-token overview from initial prompt (avoids an extra LLM turn)
    //    - Multi-turn (>=2) sessions: warm LLM micro-summary while process is idle
    if (!skipSummary && runtime.turnCount === 1) {
      const basePrompt = String(runtime.firstUserPrompt || "").trim();
      if (basePrompt) {
        const topic = basePrompt.slice(0, 50);
        const replySnippet = runtime.lastBotReply ? ` -> ${runtime.lastBotReply.slice(0, 140)}` : "";
        const summary = `${basePrompt.slice(0, 160)}${replySnippet}`.slice(0, 320);
        this.db.saveSessionOverview({
          sessionId: runtime.sessionId,
          chatJid: runtime.chatJid,
          topic,
          summary
        });
      }
    } else if (!skipSummary && runtime.turnCount >= 2 && !runtime.proc.closed && !runtime.proc.busy) {
      try {
        this.bridgeServer.setTokenDisabled(runtime.proc.processToken, true);
        const sumRes = await runtime.proc.sendTurn(buildCompactSummaryPrompt(), {
          timeoutMs: 20000
        });
        if (sumRes?.ok && sumRes.stdout) {
          const { topic, summary } = parseSummaryOutput(sumRes.stdout);
          if (summary) {
            this.db.saveSessionOverview({
              sessionId: runtime.sessionId,
              chatJid: runtime.chatJid,
              topic,
              summary
            });
          }
        }
      } catch (err) {
        this.logger.warn?.({ err: err.message, sessionId }, "[session-manager] Micro-summary skipped");
      }
    }

    // 2. Dispose process + revoke token + clean sandbox dir
    const convId = runtime.proc.conversationId;
    this.bridgeServer.revokeToken(runtime.proc.processToken);
    runtime.proc.dispose();

    // Delay slightly so agy releases handles before deleting sandbox/history
    const sandboxToClean = runtime.sandboxDir;
    setTimeout(() => {
      this.historyCleaner.cleanupSandboxDir(sandboxToClean);
      if (convId && this.config.cleanupAgyHistory && this.config.agyHistoryMode === "auto") {
        this.historyCleaner.deleteConversationArtifacts(convId);
      }
    }, 1800).unref?.();

    // 3. Transition DB state -> expired_unnotified (ready for 1x ❌ on next reply, then unbind)
    this.db.markSessionExpiredUnnotified(sessionId);

    if (this.globalQueue.length > 0) {
      setImmediate(() => this._drainGlobalQueue());
    }
  }

  getActiveConversationIds() {
    const ids = [...this.agyPool.getStandbyConversationIds()];
    for (const s of this.sessions.values()) {
      if (s.proc?.conversationId && !s.proc.closed) ids.push(s.proc.conversationId);
      else if (s.agyConversationId) ids.push(s.agyConversationId);
    }
    for (const c of this.coldSessions.values()) {
      if (c.agyConversationId) ids.push(c.agyConversationId);
    }
    return ids;
  }

  getActiveSandboxDirs() {
    const dirs = [];
    for (const s of this.sessions.values()) {
      if (s.sandboxDir) dirs.push(s.sandboxDir);
    }
    for (const c of this.coldSessions.values()) {
      if (c.sandboxDir) dirs.push(c.sandboxDir);
    }
    for (const profile of ["sandboxed", "mod_elevated", "elevated"]) {
      const p = this.agyPool.standby?.[profile];
      if (p?.sandboxDir) dirs.push(p.sandboxDir);
    }
    return dirs;
  }

  getSessionStats() {
    const warmCount = this.sessions.size;
    const coldCount = this.coldSessions.size;
    return {
      warmCount,
      warmCap: this.config.maxActiveSessions,
      coldCount,
      totalCount: warmCount + coldCount,
      totalCap: this.getMaxTotalSessions(),
      globalQueueCount: this.globalQueue.length,
      warmTtlMs: this.getEffectiveSessionTtlMs(),
      coldTtlMs: this.getColdSessionTtlMs()
    };
  }

  listRuntimeSessions() {
    const now = Date.now();
    const warmTtlMs = this.getEffectiveSessionTtlMs();
    const coldTtlMs = this.getColdSessionTtlMs();
    const list = [];

    for (const s of this.sessions.values()) {
      const idleMs = Math.max(0, now - s.lastActiveAt);
      list.push({
        sessionId: s.sessionId,
        chatJid: s.chatJid,
        initiatorName: s.initiatorName,
        initiatorRole: s.initiatorRole || (s.isOwnerInitiator ? "owner" : "user"),
        isElevated: s.isElevated,
        ownerOnly: s.ownerOnly,
        sessionTier: s.sessionTier || (s.isElevated ? (s.ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed"),
        state: "warm",
        model: s.model,
        effort: s.effort,
        running: s.running,
        queuedTurns: s.queue.length,
        turnCount: s.turnCount,
        idleSeconds: Math.floor(idleMs / 1000),
        ttlRemainingSeconds: warmTtlMs > 0 ? Math.max(0, Math.ceil((warmTtlMs - idleMs) / 1000)) : null
      });
    }

    for (const c of this.coldSessions.values()) {
      const idleMs = Math.max(0, now - c.lastActiveAt);
      list.push({
        sessionId: c.sessionId,
        chatJid: c.chatJid,
        initiatorName: c.initiatorName,
        initiatorRole: c.initiatorRole || (c.isOwnerInitiator ? "owner" : "user"),
        isElevated: c.isElevated,
        ownerOnly: c.ownerOnly,
        sessionTier: c.sessionTier || (c.isElevated ? (c.ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed"),
        state: "cold",
        model: c.model,
        effort: c.effort,
        running: false,
        queuedTurns: 0,
        turnCount: c.turnCount,
        idleSeconds: Math.floor(idleMs / 1000),
        ttlRemainingSeconds: coldTtlMs > 0 ? Math.max(0, Math.ceil((coldTtlMs - idleMs) / 1000)) : null
      });
    }
    return list;
  }

  /**
   * Executes an Owner-approved immutable `escalated_prompt` snapshot asynchronously
   * in a dedicated one-shot elevated (`owner_admin`) worker process.
   * Never mutates or re-prompts from chat; disposes worker & revokes token cleanly on completion.
   */
  async executeApprovedPrompt({ request, snapshot, ownerJid = null, ownerName = null }) {
    if (this.paused) {
      return { ok: false, error: "SessionManager sedang paused (wa-gateway offline)." };
    }
    const targetChatJid = snapshot?.targetChatJid || request?.sourceChatJid || ownerJid || "owner@s.whatsapp.net";
    const chatSettings = this.db.getChatSettings(targetChatJid);
    const { model, effort } = resolveChatModel(chatSettings, this.config);

    const sessionId = `gate_${request.id}_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
    const proc = this.agyPool.claim({
      sessionId,
      chatJid: targetChatJid,
      isOwner: true,
      isElevated: true,
      ownerOnly: true,
      sessionTier: "owner_admin",
      model,
      effort
    });

    const resolvedOwnerJid =
      ownerJid || this.config?.ownerJids?.[0] || this.config?.ownerLids?.[0] || "owner@s.whatsapp.net";

    this.bridgeServer.setTokenTurnSender(proc.processToken, {
      senderJid: resolvedOwnerJid,
      senderLid: null,
      senderName: ownerName || "Owner (via !gate)",
      isOwner: true,
      isMod: false,
      botRole: "owner",
      modScope: null
    });

    const displayNo = request.slotNo ?? request.id;
    const promptLines = [
      `[OWNER-APPROVED GATE EXECUTION — Request #${displayNo}]`,
      `- Disetujui oleh Owner: ${ownerName || resolvedOwnerJid} (${resolvedOwnerJid})`,
      `- Pemohon Asal: ${request.requesterJid || "agent"} [${request.requesterRole}]`,
      `- Chat Asal: ${request.sourceChatJid || "-"}`,
      `- Chat Target: ${targetChatJid}`,
      `- Ringkasan Disetujui: ${request.summary}`,
      ...(snapshot?.contextNote ? [`- Catatan Konteks: ${snapshot.contextNote}`] : []),
      ``,
      `INSTRUKSI SNAPSHOT IMMUTABLE (KERJAKAN HANYA TUGAS INI, JANGAN MELEBAR):`,
      `"""`,
      snapshot.prompt,
      `"""`,
      ``,
      `Kembalikan ringkasan hasil eksekusi secara singkat dan jelas dalam Bahasa Indonesia (tanpa footer sesi).`
    ];

    try {
      const timeoutMs = this.config.turnTimeoutMs || 1800000;
      const inactivityTimeoutMs = this.config.turnInactivityTimeoutMs ?? 300000;
      const res = await proc.sendTurn(promptLines.join("\n"), {
        timeoutMs,
        inactivityTimeoutMs
      });

      if (!res?.ok) {
        return {
          ok: false,
          error: res?.stderr || (res?.timedOut ? "Eksekusi gate melebihi batas waktu." : "Eksekusi agy gagal.")
        };
      }
      return {
        ok: true,
        output: String(res.stdout || "").trim() || "Tugas berhasil dijalankan."
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      const convId = proc.conversationId;
      const sandboxToClean = proc.sandboxDir;
      this.bridgeServer.setTokenTurnSender(proc.processToken, null);
      this.bridgeServer.revokeToken(proc.processToken);
      proc.dispose();
      setTimeout(() => {
        this.historyCleaner?.cleanupSandboxDir?.(sandboxToClean);
        if (convId && this.config.cleanupAgyHistory && this.config.agyHistoryMode === "auto") {
          this.historyCleaner?.deleteConversationArtifacts?.(convId);
        }
      }, 1500).unref?.();
    }
  }

  async shutdownAll() {
    for (const s of this.sessions.values()) {
      try {
        s.activeAbort?.abort();
      } catch {}
      if (s.ttlTimer) clearTimeout(s.ttlTimer);
      const convId = s.proc?.conversationId || s.agyConversationId || null;
      this.bridgeServer.revokeToken(s.proc.processToken);
      s.proc.dispose({ preserveHistory: Boolean(convId) });
      if (convId) {
        this.db.markSessionCold(s.sessionId, { agyConversationId: convId });
      } else {
        this.db.markSessionExpiredUnnotified(s.sessionId);
      }
    }
    this.sessions.clear();
    for (const c of this.coldSessions.values()) {
      if (c.coldTimer) clearTimeout(c.coldTimer);
    }
    this.coldSessions.clear();
    this.globalQueue.length = 0;
    this.agyPool.disposeStandby();
  }
}

export default SessionManager;
