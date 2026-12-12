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

    this.sessions = new Map(); // sessionId -> RuntimeSession
    this.paused = true; // Starts paused until wa-gateway reports 'connected'
    this.userLastStart = new Map(); // senderJid -> timestamp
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

  async startNewSession(msg, { promptText, isElevated = false, ownerOnly = false, sessionTier = null }) {
    if (this.paused) {
      return { ok: false, reason: "paused" };
    }

    const roleInfo = resolveSenderRole(msg, { config: this.config, db: this.db });
    const resolvedTier = normalizeSessionTier(sessionTier, { isElevated, ownerOnly });
    const isAnnouncerSetup = resolvedTier === "announcer_setup";

    // If user already has an active announcer_setup session in this chat, resume it cleanly instead of duplicating!
    if (isAnnouncerSetup) {
      const existingSetup = this.db.findActiveAnnouncerSetupSession(msg.chatJid, [
        msg.senderJid,
        msg.senderLid
      ]);
      if (existingSetup) {
        return this.continueSession(existingSetup.sessionId, msg, {
          promptText:
            promptText ||
            "Lanjutkan sesi setup Announcer ini dan tampilkan ringkasan target & draft/job saat ini."
        });
      }
    }

    const effectiveCap = roleInfo.isOwner
      ? this.config.maxActiveSessions + (this.config.ownerReservedSessionSlots ?? 1)
      : this.config.maxActiveSessions;

    if (this.sessions.size >= effectiveCap) {
      // Try evicting the oldest idle session first if capacity is reached
      const evicted = await this._evictOldestIdleIfPossible();
      if (!evicted && this.sessions.size >= effectiveCap) {
        await this.gatewayCall("send_message", {
          to: msg.chatJid,
          text: `⏳ *Semua slot sesi aktif sedang penuh (${this.sessions.size}/${this.config.maxActiveSessions}).* Coba lagi sebentar atau akhiri sesi lama dengan \`!end\`.`,
          quoteMessageId: msg.id
        }).catch(() => {});
        return { ok: false, reason: "capacity_full" };
      }
    }

    const chatSettings = this.db.getChatSettings(msg.chatJid);
    const { model, effort } = isAnnouncerSetup
      ? { model: this.config.announcerSetupModel || "gemini-4-neon-medium", effort: null }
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
      noTtl: isAnnouncerSetup,
      sessionTier: resolvedTier,
      model,
      effort,
      proc,
      sandboxDir: proc.sandboxDir,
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
      noTtl: isAnnouncerSetup,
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

  async continueSession(sessionId, msg, { promptText }) {
    if (this.paused) {
      return { ok: false, reason: "paused" };
    }
    let runtime = this.sessions.get(sessionId);
    let rehydrated = false;

    if (!runtime || runtime.closing) {
      // Check if this is a persistent no-TTL announcer_setup session whose worker was reaped from RAM
      const dbSession = this.db.getSession(sessionId);
      if (dbSession && dbSession.status === "active" && (dbSession.noTtl || dbSession.sessionTier === "announcer_setup")) {
        // Lock announcer_setup continuation strictly to its initiator (or Owner)
        const senderSet = expandEquivalentJids([msg.senderJid, msg.senderLid], this.db);
        const initSet = expandEquivalentJids([dbSession.initiatorJid], this.db);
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

        const model = dbSession.model || this.config.announcerSetupModel || "gemini-4-neon-medium";
        const proc = this.agyPool.claim({
          sessionId: dbSession.sessionId,
          chatJid: dbSession.chatJid,
          isOwner: dbSession.isOwnerInitiator,
          isElevated: false,
          ownerOnly: false,
          sessionTier: "announcer_setup",
          model,
          effort: null
        });
        runtime = {
          sessionId: dbSession.sessionId,
          chatJid: dbSession.chatJid,
          initiatorJid: dbSession.initiatorJid,
          initiatorLid: msg.senderLid || null,
          initiatorName: dbSession.initiatorName || msg.senderName || dbSession.initiatorJid,
          initiatorRole: roleInfo.role,
          isOwnerInitiator: dbSession.isOwnerInitiator,
          isElevated: false,
          ownerOnly: false,
          noTtl: true,
          sessionTier: "announcer_setup",
          model,
          effort: null,
          proc,
          sandboxDir: proc.sandboxDir,
          queue: [],
          running: false,
          activeAbort: null,
          turnCount: dbSession.turnCount || 0,
          createdAt: dbSession.createdAt || Date.now(),
          lastActiveAt: Date.now(),
          ttlTimer: null,
          closing: false
        };
        this.sessions.set(dbSession.sessionId, runtime);
        rehydrated = true;
      } else {
        // In-memory runtime already gone; treat as expired once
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

    this._enqueueTurn(runtime, {
      msg,
      promptText,
      isFirstTurn: rehydrated,
      announcerResumeNote: rehydrated
        ? "Worker sebelumnya di-idle/reap dari RAM untuk hemat memori; sesi setup dilanjutkan otomatis. Muat savedata & draft job terbaru lewat wa_announcer_list_targets & wa_announcer_list_jobs."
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
    if (!targetSession || targetSession.sessionTier !== "announcer_setup" || targetSession.status !== "active") {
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
      } else {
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

    const targets = [];
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s && canTerminate(s)) targets.push(s);
    } else {
      for (const s of this.sessions.values()) {
        if (areEquivalentChats(s.chatJid, chatJid, this.db) && canTerminate(s)) {
          targets.push(s);
        }
      }
    }

    let ended = 0;
    for (const s of targets) {
      try {
        s.activeAbort?.abort();
      } catch {}
      s.queue.length = 0;
      await this.expireSession(s.sessionId, { skipSummary: true, reason: "manual_end" });
      ended++;
    }

    // Also close any idle-reaped persistent announcer_setup session in DB for this chat/sender
    if (ended === 0) {
      const persistedSetup = this.db.findActiveAnnouncerSetupSession(chatJid, [senderJid, senderLid]);
      if (persistedSetup && (!sessionId || persistedSetup.sessionId === sessionId)) {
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
        const recentOverviews = this.db.getRecentOverviews(
          runtime.chatJid,
          3,
          24 * 60 * 60 * 1000
        );
        prompt = buildInitialSessionPrompt({
          msg: msgWithRole,
          promptText,
          session: runtime,
          attachedMedia,
          quotedMedia,
          groupRoles,
          recentOverviews,
          memoryContext,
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

      const result = await runtime.proc.sendTurn(prompt, {
        timeoutMs,
        inactivityTimeoutMs,
        signal: abortController.signal,
        onProgress: (progress) => feedback.onProgress(progress)
      });

      runtime.turnCount++;
      runtime.lastActiveAt = Date.now();
      this.db.touchSession(runtime.sessionId, {
        incrementTurn: true,
        agyConversationId: result?.conversationId || runtime.proc.conversationId || null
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

    // Persistent no-TTL sessions (announcer_setup): NEVER expire in SQLite!
    // Instead, reap ONLY the idle RAM worker after announcerWorkerIdleReapMs; user reply auto-resumes!
    if (runtime.noTtl || runtime.sessionTier === "announcer_setup") {
      const reapMs = this.config.announcerWorkerIdleReapMs ?? 600000;
      runtime.ttlTimer = setTimeout(() => {
        if (runtime.running) {
          this._resetTtlTimer(runtime);
          return;
        }
        this.reapIdlePersistentWorker(runtime.sessionId).catch(() => {});
      }, reapMs);
      if (runtime.ttlTimer.unref) runtime.ttlTimer.unref();
      return;
    }

    const ttlMs = this.getEffectiveSessionTtlMs();
    if (!ttlMs || ttlMs <= 0) {
      // TTL disabled: session persists until evicted via LRU (maxActiveSessions) or !end
      return;
    }
    runtime.ttlTimer = setTimeout(() => {
      if (runtime.running) {
        // Never expire mid-turn; re-check after current turn finishes
        this._resetTtlTimer(runtime);
        return;
      }
      this.expireSession(runtime.sessionId, { reason: "ttl_idle" }).catch(() => {});
    }, ttlMs);
    if (runtime.ttlTimer.unref) runtime.ttlTimer.unref();
  }

  /**
   * Releases ONLY the in-memory `agy` worker for a persistent `announcer_setup` session to free RAM,
   * while keeping the SQLite session row `active` & reply listeners intact for seamless auto-resume!
   */
  async reapIdlePersistentWorker(sessionId) {
    const runtime = this.sessions.get(sessionId);
    if (!runtime || runtime.closing || runtime.running) return false;
    runtime.closing = true;
    if (runtime.ttlTimer) clearTimeout(runtime.ttlTimer);
    this.sessions.delete(sessionId);

    this.logger.info?.(
      { sessionId, chatJid: runtime.chatJid },
      "[session-manager] Reaping idle announcer_setup worker from RAM (SQLite session stays active)"
    );
    const convId = runtime.proc.conversationId;
    this.bridgeServer.revokeToken(runtime.proc.processToken);
    runtime.proc.dispose();

    const sandboxToClean = runtime.sandboxDir;
    setTimeout(() => {
      this.historyCleaner.cleanupSandboxDir(sandboxToClean);
      if (convId && this.config.cleanupAgyHistory && this.config.agyHistoryMode === "auto") {
        this.historyCleaner.deleteConversationArtifacts(convId);
      }
    }, 1800).unref?.();
    return true;
  }

  async _evictOldestIdleIfPossible() {
    let oldest = null;
    for (const s of this.sessions.values()) {
      if (!s.running && !s.closing) {
        if (!oldest || s.lastActiveAt < oldest.lastActiveAt) {
          oldest = s;
        }
      }
    }
    if (!oldest) return false;
    if (oldest.noTtl || oldest.sessionTier === "announcer_setup") {
      await this.reapIdlePersistentWorker(oldest.sessionId);
      return true;
    }
    await this.expireSession(oldest.sessionId, { reason: "capacity_evict" });
    return true;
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

    // 1. Optional compact micro-summary while process is warm & idle
    if (!skipSummary && runtime.turnCount >= 1 && !runtime.proc.closed && !runtime.proc.busy) {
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
  }

  getActiveConversationIds() {
    const ids = [...this.agyPool.getStandbyConversationIds()];
    for (const s of this.sessions.values()) {
      if (s.proc?.conversationId && !s.proc.closed) ids.push(s.proc.conversationId);
    }
    return ids;
  }

  getActiveSandboxDirs() {
    const dirs = [];
    for (const s of this.sessions.values()) {
      if (s.sandboxDir) dirs.push(s.sandboxDir);
    }
    for (const profile of ["sandboxed", "mod_elevated", "elevated"]) {
      const p = this.agyPool.standby?.[profile];
      if (p?.sandboxDir) dirs.push(p.sandboxDir);
    }
    return dirs;
  }

  listRuntimeSessions() {
    const list = [];
    for (const s of this.sessions.values()) {
      list.push({
        sessionId: s.sessionId,
        chatJid: s.chatJid,
        initiatorName: s.initiatorName,
        initiatorRole: s.initiatorRole || (s.isOwnerInitiator ? "owner" : "user"),
        isElevated: s.isElevated,
        ownerOnly: s.ownerOnly,
        sessionTier: s.sessionTier || (s.isElevated ? (s.ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed"),
        model: s.model,
        effort: s.effort,
        running: s.running,
        queuedTurns: s.queue.length,
        turnCount: s.turnCount,
        idleSeconds: Math.floor((Date.now() - s.lastActiveAt) / 1000)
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
      this.bridgeServer.revokeToken(s.proc.processToken);
      s.proc.dispose();
      if (!s.noTtl && s.sessionTier !== "announcer_setup") {
        this.db.markSessionExpiredUnnotified(s.sessionId);
      }
    }
    this.sessions.clear();
    this.agyPool.disposeStandby();
  }
}

export default SessionManager;
