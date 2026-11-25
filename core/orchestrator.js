#!/usr/bin/env node
/**
 * AgenticWhatsappBot - Master Orchestrator Process
 *
 * Coordinates the Baileys child socket process, Warm Persistent Fast Dispatcher Pool,
 * Bounded Concurrent Heavy Worker Pool (3 slots + Owner priority queue),
 * Live-Edited "AI Sedang Berpikir..." Status Bubbles, Localhost HTTP Bridge,
 * Per-Turn Outbound Isolation, and Supervisor Compaction.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import config from "./config.js";
import {
  runDispatcherAgy,
  runWorkerAgy,
  buildDispatcherPrompt,
  buildWorkerPrompt,
  getTrackedBotSessionCount,
  flushBotAgySessions,
  pruneAgyBrainHistory,
  deleteAgySessionBrain,
  cleanupTaskRunDir,
  warmDispatcherPool
} from "./agy-runner.js";

// -----------------------------------------------------------------------------
// Workspace Initialization & Hygiene
// -----------------------------------------------------------------------------
function bootstrapWorkspace() {
  const dirs = [
    config.authDir,
    config.sandboxDir,
    config.runsDir,
    config.projectsDir,
    config.payloadsDir,
    config.tempMediaDir,
    config.logsDir
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  // Startup hygiene: clean any leftover ephemeral sub-sandbox directories
  try {
    if (fs.existsSync(config.runsDir)) {
      const leftoverRuns = fs.readdirSync(config.runsDir);
      for (const run of leftoverRuns) {
        const runPath = path.join(config.runsDir, run);
        fs.rmSync(runPath, { recursive: true, force: true });
      }
      if (leftoverRuns.length > 0) {
        console.log(`[orchestrator] Cleaned ${leftoverRuns.length} stale sub-sandbox run directories.`);
      }
    }
  } catch (err) {
    console.warn(`[orchestrator] Stale runs cleanup warning: ${err.message}`);
  }

  if (!fs.existsSync(config.overviewPath) && fs.existsSync(config.overviewTemplatePath)) {
    fs.copyFileSync(config.overviewTemplatePath, config.overviewPath);
    console.log("[orchestrator] Bootstrapped overview.md from template.");
  }
}

bootstrapWorkspace();

// -----------------------------------------------------------------------------
// State Machine & Concurrency Management
// -----------------------------------------------------------------------------
// Overall bot state: "RUNNING" | "COMPACTING" | "STOPPED_LOGGED_OUT"
let botOperationalState = "RUNNING";
let pendingCompaction = false;
let isCompacting = false;

// Per-Chat Session Management (chatJid -> session object)
const chatSessions = new Map();

function getOrCreateSession(chatJid, isOwner = false) {
  let session = chatSessions.get(chatJid);
  if (!session) {
    session = {
      chatJid,
      isOwner: Boolean(isOwner),
      sessionId: null,
      turnCount: 0,
      lastActive: Date.now(),
      sessionLog: [],
      idleTimer: null
    };
    chatSessions.set(chatJid, session);
  } else if (isOwner) {
    session.isOwner = true;
  }
  return session;
}

function purgeSingleChatSession(chatJid) {
  const session = chatSessions.get(chatJid);
  if (session) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.sessionId && config.cleanupAgyHistory && config.agyHistoryMode === "auto") {
      deleteAgySessionBrain(session.sessionId);
    }
    chatSessions.delete(chatJid);
  }
  warmDispatcherPool.disposeChat(`owner:${chatJid}`);
  warmDispatcherPool.disposeChat(`user:${chatJid}`);
}

function resetSessionIdleTimer(chatJid) {
  const session = chatSessions.get(chatJid);
  if (!session) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    console.log(`[orchestrator] Idle session expired for ${chatJid} (${config.idlePurgeMs}ms). Purging session.`);
    purgeSingleChatSession(chatJid);
  }, config.idlePurgeMs);
  if (session.idleTimer.unref) session.idleTimer.unref();
}

// -----------------------------------------------------------------------------
// Dual-Lane Concurrency Architecture
// -----------------------------------------------------------------------------
// 1. Fast Lane (Tier 1 Dispatcher): Serialized per chat, parallel across chats (globally capped)
const chatQueues = new Map(); // chatJid -> Array<msgData>
const activeChatTurns = new Map(); // chatJid -> { turnId, abortController, startTime, senderJid }

// 2. Heavy Worker Pool (Tier 2 Worker): Ephemeral sub-sandboxes, 3 concurrent slots + Owner priority queue
const activeHeavyWorkers = new Map(); // taskId -> { taskId, task, abortController, startTime, targetJid, senderJid, senderName, isOwner, statusMsgId }
const heavyTaskQueue = []; // Priority-ordered queue (Owner ahead of Non-Owner, FIFO within priority)

// 3. Per-Turn & Role-Aware Outbound Message Tracking (fixes parallel-group race condition)
const outboundByTurnId = new Set(); // turnId / taskId that explicitly called wa_send_message / wa_send_media / etc.
const lastDispatcherOutboundPerChat = new Map(); // chatJid -> timestamp (for warm dispatcher turns)

function recordOutboundForRequest(to, turnId, role) {
  if (turnId) {
    outboundByTurnId.add(turnId);
    // Bound set size safely
    if (outboundByTurnId.size > 2000) {
      const first = outboundByTurnId.values().next().value;
      if (first) outboundByTurnId.delete(first);
    }
  }
  if (to && role !== "worker") {
    lastDispatcherOutboundPerChat.set(to, Date.now());
  }
}

// 4. Anti-spam & Cooldown tracking
const groupLastResponseTime = new Map(); // remoteJid -> timestamp
const userLastRequestTime = new Map(); // senderJid -> timestamp

function getChatQueue(chatJid) {
  let q = chatQueues.get(chatJid);
  if (!q) {
    q = [];
    chatQueues.set(chatJid, q);
  }
  return q;
}

function getTotalPendingMessages() {
  let count = 0;
  for (const q of chatQueues.values()) {
    count += q.length;
  }
  return count;
}

/**
 * Direct heavy-task classifier to bypass Tier 1 triage cold/double-hop for obvious sandbox jobs.
 */
function shouldRouteDirectlyToHeavyWorker(msgData) {
  const text = (msgData.promptText || msgData.text || "").toLowerCase();
  if (!text) return false;

  const heavyPatterns = [
    /\bgit\s+clone\b/i,
    /https?:\/\/(www\.)?(github\.com|gitlab\.com|youtube\.com|youtu\.be|tiktok\.com|instagram\.com|anilist\.co)/i,
    /\b(buat|buatkan|bikin|bikinkan|susun|generate)\b.*\b(makalah|paper|laporan|essay|esai|docx|pdf|xlsx|pptx|presentasi|slide|excel|word|script|aplikasi|web|repo)\b/i,
    /\b(analisis|analisa|audit|review)\b.*\b(repo|repository|codebase|github|file|pdf|docx|dokumen)\b/i,
    /\b(download|unduh|yt-dlp|scrape|scraping)\b/i
  ];

  return heavyPatterns.some((rx) => rx.test(text));
}

/**
 * Inserts a task into heavyTaskQueue with Owner priority (ahead of Non-Owner tasks, FIFO within tier).
 * Returns 1-based queue position.
 */
function enqueueHeavyTaskWithPriority(task) {
  if (task.msgData.isOwner) {
    const firstNonOwnerIdx = heavyTaskQueue.findIndex((item) => !item.msgData.isOwner);
    if (firstNonOwnerIdx === -1) {
      heavyTaskQueue.push(task);
      return heavyTaskQueue.length;
    }
    heavyTaskQueue.splice(firstNonOwnerIdx, 0, task);
    return firstNonOwnerIdx + 1;
  }
  heavyTaskQueue.push(task);
  return heavyTaskQueue.length;
}

// WhatsApp process state
let waChild = null;
let waStatus = "disconnected";
let botJid = null;
let botLid = null;
let consecutiveCrashes = 0;
let lastCrashTime = 0;
let isRestartingWa = false;
const startTime = Date.now();

// Pending IPC action promises (requestId -> { resolve, reject, timer })
const pendingActions = new Map();

// Helper to send action to Baileys child with timeout
function sendWaAction(type, payload, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!waChild || !waChild.connected) {
      return reject(new Error("WhatsApp socket child process is offline"));
    }
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const timer = setTimeout(() => {
      pendingActions.delete(requestId);
      reject(new Error(`Action timeout (${timeoutMs}ms) waiting for WhatsApp response`));
    }, timeoutMs);

    pendingActions.set(requestId, { resolve, reject, timer });
    try {
      waChild.send({ type, payload: { ...payload, requestId } });
    } catch (err) {
      clearTimeout(timer);
      pendingActions.delete(requestId);
      reject(err);
    }
  });
}

// -----------------------------------------------------------------------------
// Localhost-Only HTTP Internal Bridge
// -----------------------------------------------------------------------------
function startInternalBridge() {
  const server = http.createServer(async (req, res) => {
    const remoteIp = req.socket.remoteAddress;
    if (remoteIp !== "127.0.0.1" && remoteIp !== "::1" && remoteIp !== "::ffff:127.0.0.1") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Access Denied: Localhost only" }));
    }

    const { method, url } = req;
    const turnId = String(req.headers["x-turn-id"] || "").trim() || null;
    const agyRole = String(req.headers["x-agy-role"] || "").trim() || null;

    if (method === "GET" && url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          status: waStatus,
          botMode: config.botMode,
          botJid,
          botLid,
          operationalState: botOperationalState,
          isCompacting,
          uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
          models: {
            dispatcher: `${config.dispatcherModel} (${config.dispatcherEffort})`,
            worker: `${config.workerModel} (${config.workerEffort})`,
            supervisor: `${config.supervisorModel} (${config.supervisorEffort})`
          },
          warmPool: warmDispatcherPool.getStats(),
          activeFastTurnsCount: activeChatTurns.size,
          maxConcurrentFastTurns: config.maxConcurrentFastTurns,
          activeHeavyWorkersCount: activeHeavyWorkers.size,
          maxConcurrentWorkers: config.maxConcurrentWorkers,
          heavyQueueLength: heavyTaskQueue.length,
          activeSessionsCount: chatSessions.size,
          totalQueuedMessages: getTotalPendingMessages()
        })
      );
    }

    const postRoutes = new Set([
      "/send-message",
      "/send-media",
      "/send-sticker",
      "/send-reaction",
      "/group-info",
      "/edit-message",
      "/delete-message",
      "/send-poll",
      "/set-presence"
    ]);

    if (method === "POST" && postRoutes.has(url)) {
      if (isCompacting && url !== "/group-info") {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            error: "Access Denied: Compactor cycle is active. WhatsApp messaging is strictly forbidden."
          })
        );
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body || "{}");

          if (url === "/send-message") {
            const { to, text, quoteMessageId, mentions } = parsed;
            if (!to || !text) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, text" }));
            }

            recordOutboundForRequest(to, turnId, agyRole);
            const result = await sendWaAction("send_message", { to, text, quoteMessageId, mentions });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/send-media") {
            const { to, filePath, caption, mimetype, fileName, asDocument, ptt, quoteMessageId } = parsed;
            if (!to || !filePath) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, filePath" }));
            }

            const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(config.rootDir, filePath);
            const inSandbox = resolvedPath.startsWith(config.sandboxDir);
            const inTempMedia = resolvedPath.startsWith(config.tempMediaDir);

            if (!inSandbox && !inTempMedia) {
              res.writeHead(403, { "Content-Type": "application/json" });
              return res.end(
                JSON.stringify({
                  error: "Security violation: Media must reside in sandbox/ or temp/media/"
                })
              );
            }

            recordOutboundForRequest(to, turnId, agyRole);
            const result = await sendWaAction("send_media", {
              to,
              filePath: resolvedPath,
              caption,
              mimetype,
              fileName,
              asDocument,
              ptt,
              quoteMessageId
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/send-sticker") {
            const { to, filePath, quoteMessageId } = parsed;
            if (!to || !filePath) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, filePath" }));
            }

            const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(config.rootDir, filePath);
            const inSandbox = resolvedPath.startsWith(config.sandboxDir);
            const inTempMedia = resolvedPath.startsWith(config.tempMediaDir);

            if (!inSandbox && !inTempMedia) {
              res.writeHead(403, { "Content-Type": "application/json" });
              return res.end(
                JSON.stringify({
                  error: "Security violation: Sticker media must reside in sandbox/ or temp/media/"
                })
              );
            }

            recordOutboundForRequest(to, turnId, agyRole);
            const result = await sendWaAction("send_sticker", { to, filePath: resolvedPath, quoteMessageId });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/edit-message") {
            const { to, messageId, text, mentions } = parsed;
            if (!to || !messageId || !text) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, messageId, text" }));
            }
            recordOutboundForRequest(to, turnId, agyRole);
            const result = await sendWaAction("edit_message", { to, messageId, text, mentions });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/delete-message") {
            const { to, messageId } = parsed;
            if (!to || !messageId) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, messageId" }));
            }
            const result = await sendWaAction("delete_message", { to, messageId });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/send-poll") {
            const { to, name, values, selectableCount } = parsed;
            if (!to || !name || !Array.isArray(values) || values.length < 2) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, name, values (>=2)" }));
            }
            recordOutboundForRequest(to, turnId, agyRole);
            const result = await sendWaAction("send_poll", { to, name, values, selectableCount });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/set-presence") {
            const { to, presence, ttlMs } = parsed;
            if (!to || !presence) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, presence" }));
            }
            const result = await sendWaAction("set_presence", { to, presence, ttlMs });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/send-reaction") {
            const { to, messageId, emoji, key } = parsed;
            if (!to && !key?.remoteJid) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to or key" }));
            }

            const result = await sendWaAction("send_reaction", { to, messageId, emoji, key });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/group-info") {
            const { groupJid } = parsed;
            if (!groupJid) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required field: groupJid" }));
            }

            const result = await sendWaAction("group_info", { groupJid });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.listen(config.internalBridgePort, "127.0.0.1", () => {
    console.log(`[orchestrator] Internal bridge active on 127.0.0.1:${config.internalBridgePort}`);
  });

  return server;
}

const bridgeServer = startInternalBridge();

// -----------------------------------------------------------------------------
// WhatsApp Child Process Management
// -----------------------------------------------------------------------------
function forkWhatsAppProcess() {
  console.log("[orchestrator] Forking WhatsApp Baileys child process...");
  isRestartingWa = false;

  waChild = fork(config.whatsappEntryPath, [], {
    cwd: config.rootDir,
    env: process.env,
    stdio: ["inherit", "inherit", "inherit", "ipc"]
  });

  waChild.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { type, payload } = msg;

    if (type === "status") {
      waStatus = payload?.status || "unknown";
      if (payload?.botJid) botJid = payload.botJid;
      if (payload?.botLid) botLid = payload.botLid;

      if (waStatus === "connected") {
        consecutiveCrashes = 0;
        // Pre-warm a standby dispatcher process for near-instant first message latency
        warmDispatcherPool.prewarmStandby();
      }

      if (waStatus === "logged_out") {
        handleLoggedOutHardStop();
      }
    }

    if (type === "action_result") {
      const { requestId, ok, messageId, data, mimetype, presence, error } = payload || {};
      const pending = pendingActions.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingActions.delete(requestId);
        if (ok) {
          const resultObj = { ok: true };
          if (messageId !== undefined) resultObj.messageId = messageId;
          if (data !== undefined) resultObj.data = data;
          if (mimetype !== undefined) resultObj.mimetype = mimetype;
          if (presence !== undefined) resultObj.presence = presence;
          pending.resolve(resultObj);
        } else {
          pending.reject(new Error(error || "Unknown action failure"));
        }
      }
    }

    if (type === "incoming_message") {
      handleIncomingMessage(payload);
    }

    if (type === "error") {
      console.error("[orchestrator] WhatsApp child reported error:", payload?.message);
    }
  });

  waChild.on("exit", (code, signal) => {
    console.warn(`[orchestrator] WhatsApp child exited with code ${code}, signal ${signal}`);

    for (const [, pending] of pendingActions.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("WhatsApp process terminated unexpectedly"));
    }
    pendingActions.clear();

    if (code === 42) {
      handleLoggedOutHardStop();
      return;
    }

    if (botOperationalState === "STOPPED_LOGGED_OUT" || isRestartingWa) {
      return;
    }

    const now = Date.now();
    if (now - lastCrashTime < 120000) {
      consecutiveCrashes++;
    } else {
      consecutiveCrashes = 1;
    }
    lastCrashTime = now;

    if (consecutiveCrashes < 3) {
      console.log(`[orchestrator] Re-forking WhatsApp process in 3s (attempt ${consecutiveCrashes}/3)...`);
      setTimeout(forkWhatsAppProcess, 3000);
    } else {
      console.error("[orchestrator] CRITICAL: 3 consecutive crashes in 2 minutes.");
      if (config.autoRollbackOnCrash) {
        console.log("[orchestrator] Triggering emergency compactor recovery...");
        fork(config.compactorPath, ["--mode", "recover"], { cwd: config.rootDir });
      }
      console.error("[orchestrator] WhatsApp child auto-restart halted. Inspect logs/ and check syntax.");
    }
  });
}

function handleLoggedOutHardStop() {
  botOperationalState = "STOPPED_LOGGED_OUT";
  console.error("\n=======================================================");
  console.error("[orchestrator] FATAL: WhatsApp DisconnectReason.loggedOut (401)");
  console.error("Credentials revoked. Halting automated execution.");
  console.error("MANUAL ACTION REQUIRED: Run 'node whatsapp/index.js' to pair via Pairing Code.");
  console.error("=======================================================\n");

  for (const [, turn] of activeChatTurns.entries()) {
    try {
      turn.abortController.abort();
    } catch {}
  }
  for (const [, worker] of activeHeavyWorkers.entries()) {
    try {
      worker.abortController.abort();
    } catch {}
  }
  activeChatTurns.clear();
  activeHeavyWorkers.clear();
  heavyTaskQueue.length = 0;

  warmDispatcherPool.disposeAll();

  for (const [, s] of chatSessions.entries()) {
    if (s.idleTimer) clearTimeout(s.idleTimer);
  }
  chatSessions.clear();

  try {
    bridgeServer.close();
  } catch {}
  process.exit(0);
}

// -----------------------------------------------------------------------------
// Message Routing & Built-in Commands
// -----------------------------------------------------------------------------
async function handleIncomingMessage(msgData) {
  if (botOperationalState === "STOPPED_LOGGED_OUT") return;

  const { isOwner, text, remoteJid, senderJid } = msgData;
  const trimmed = (text || "").trim();
  const cmdLower = trimmed.toLowerCase();

  // Per-user !cancel command (Owner can also pass "!cancel <taskId>")
  if (cmdLower === "!cancel" || cmdLower.startsWith("!cancel ")) {
    const argTaskId = trimmed.slice("!cancel".length).trim();
    let cancelledActive = 0;
    let cancelledQueued = 0;

    // 1. Check active heavy workers
    for (const [taskId, worker] of activeHeavyWorkers.entries()) {
      const matchesTarget = argTaskId
        ? isOwner && taskId === argTaskId
        : worker.senderJid === senderJid && worker.targetJid === remoteJid;
      if (matchesTarget) {
        try {
          worker.abortController.abort();
          cancelledActive++;
        } catch {}
      }
    }

    // 2. Check queued heavy tasks
    for (let i = heavyTaskQueue.length - 1; i >= 0; i--) {
      const item = heavyTaskQueue[i];
      const matchesTarget = argTaskId
        ? isOwner && item.taskId === argTaskId
        : item.msgData.senderJid === senderJid && item.msgData.remoteJid === remoteJid;
      if (matchesTarget) {
        heavyTaskQueue.splice(i, 1);
        cancelledQueued++;
        if (item.statusMsgId) {
          sendWaAction("edit_message", {
            to: item.msgData.remoteJid,
            messageId: item.statusMsgId,
            text: "🚫 *Tugas dibatalkan dari antrean.*"
          }).catch(() => {});
        }
      }
    }

    const reply =
      cancelledActive + cancelledQueued > 0
        ? `🚫 Dibatalkan: ${cancelledActive} tugas aktif dan ${cancelledQueued} tugas antrean.`
        : "ℹ️ Tidak ada tugas berat milikmu yang sedang berjalan atau mengantre.";
    await sendWaAction("send_message", { to: remoteJid, text: reply, quoteMessageId: msgData.id }).catch(() => {});
    return;
  }

  // !jobs monitoring command (available to Owner and users to check 3 heavy slots + queue)
  if (cmdLower === "!jobs") {
    const now = Date.now();
    const lines = [`*📊 Status Heavy Worker Pool (${activeHeavyWorkers.size}/${config.maxConcurrentWorkers})*`];
    if (activeHeavyWorkers.size === 0) {
      lines.push(`• _Semua slot worker sedang kosong_`);
    } else {
      let slot = 1;
      for (const [, w] of activeHeavyWorkers.entries()) {
        const elapsedSec = Math.floor((now - w.startTime) / 1000);
        const ownerBadge = w.isOwner ? " [Owner]" : "";
        const snippet = (w.task.deepWorkerTask || "").replace(/\n/g, " ").slice(0, 45);
        lines.push(`• Slot ${slot++}: *${w.senderName || w.senderJid}*${ownerBadge} (${elapsedSec}s) — _${snippet}_`);
      }
    }
    lines.push(``);
    lines.push(`*📋 Antrean Menunggu (${heavyTaskQueue.length})*`);
    if (heavyTaskQueue.length === 0) {
      lines.push(`• _Tidak ada antrean_`);
    } else {
      heavyTaskQueue.slice(0, 8).forEach((item, idx) => {
        const ownerBadge = item.msgData.isOwner ? " [Owner]" : "";
        const snippet = (item.deepWorkerTask || "").replace(/\n/g, " ").slice(0, 45);
        lines.push(`${idx + 1}. *${item.msgData.senderName || item.msgData.senderJid}*${ownerBadge} — _${snippet}_`);
      });
    }
    await sendWaAction("send_message", { to: remoteJid, text: lines.join("\n") }).catch(() => {});
    return;
  }

  // Built-in owner commands (instant execution, bypass Worker agy)
  if (isOwner && trimmed.startsWith("!")) {
    if (cmdLower === "!status") {
      const uptimeMin = Math.floor((Date.now() - startTime) / 60000);
      const warmStats = warmDispatcherPool.getStats();
      const trackedCount = getTrackedBotSessionCount();
      const reply = `*[Agentic WhatsApp Bot Status]*
• Socket: ${waStatus} (${config.botMode} mode)
• Dispatcher Model: ${config.dispatcherModel} (${config.dispatcherEffort})
• Worker Model: ${config.workerModel} (${config.workerEffort})
• Warm Pool: ${warmStats.readySessions}/${warmStats.activeSessions} ready (Standby: ${warmStats.standbyReady ? "🔥 Ready" : "idle"})
• Fast Lane Active: ${activeChatTurns.size}/${config.maxConcurrentFastTurns}
• Heavy Worker Pool: ${activeHeavyWorkers.size}/${config.maxConcurrentWorkers} active
• Heavy Task Queue: ${heavyTaskQueue.length} pending
• Active Chat Sessions: ${chatSessions.size}
• Agy History Mode: ${config.agyHistoryMode} (Tracked bot sessions: ${trackedCount})
• Uptime: ${uptimeMin}m`;
      await sendWaAction("send_message", { to: remoteJid, text: reply }).catch(() => {});
      return;
    }

    if (
      cmdLower === "!flush" ||
      cmdLower === "!flush-agy" ||
      cmdLower === "!flush-history" ||
      cmdLower === "!flush force" ||
      cmdLower === "!flush-agy force"
    ) {
      const isForce = cmdLower.endsWith(" force");
      const disposedWarm = warmDispatcherPool.disposeIdleSessions();

      // Clear idle chat session pointers so next message starts fresh
      for (const [jid, s] of chatSessions.entries()) {
        if (!activeChatTurns.has(jid)) {
          if (s.idleTimer) clearTimeout(s.idleTimer);
          chatSessions.delete(jid);
        }
      }

      // Brief wait for disposed child processes to release files before deleting
      await new Promise((r) => setTimeout(r, 400));

      const activeIds = warmDispatcherPool.getActiveSessionIds();
      const stats = flushBotAgySessions({ excludeSessionIds: activeIds });

      if (!isForce) {
        warmDispatcherPool.prewarmStandby();
      }

      const reply = `🧹 *Agy History Flush Selesai!*
• Mode: ${isForce ? "Force (standby tidak langsung dibuat ulang)" : "Standard"}
• Warm session idle ditutup: ${disposedWarm}
• Sesi agy bot dihapus: ${stats.flushedSessions} (${stats.removedArtifacts} file/folder dibersihkan)
• Sesi aktif dilewati: ${stats.skippedActive}
• Sisa sesi bot tercatat: ${stats.remainingTracked}
_Chat agy pribadimu tidak disentuh._`;
      await sendWaAction("send_message", { to: remoteJid, text: reply, quoteMessageId: msgData.id }).catch(() => {});
      return;
    }

    if (cmdLower === "!restart-wa") {
      await sendWaAction("send_message", { to: remoteJid, text: "[System] Restarting WhatsApp socket..." }).catch(() => {});
      isRestartingWa = true;
      try {
        waChild?.send({ type: "shutdown" });
      } catch {}
      setTimeout(forkWhatsAppProcess, 2000);
      return;
    }

    if (cmdLower === "!purge") {
      await sendWaAction("send_message", { to: remoteJid, text: "[System] Compaction & session purge scheduled." }).catch(() => {});
      pendingCompaction = true;
      if (activeHeavyWorkers.size === 0 && activeChatTurns.size === 0) {
        runCompactionAndPurge();
      }
      return;
    }

    if (cmdLower === "!abort") {
      let abortedWorkersCount = 0;
      for (const [, worker] of activeHeavyWorkers.entries()) {
        try {
          worker.abortController.abort();
          abortedWorkersCount++;
        } catch {}
      }
      activeHeavyWorkers.clear();
      const clearedQueue = heavyTaskQueue.length;
      heavyTaskQueue.length = 0;

      const currentFast = activeChatTurns.get(remoteJid);
      if (currentFast) {
        try {
          currentFast.abortController.abort();
        } catch {}
      }

      await sendWaAction("send_message", {
        to: remoteJid,
        text: `[System] Aborted ${abortedWorkersCount} active worker(s) and cleared ${clearedQueue} pending task(s).`
      }).catch(() => {});
      return;
    }
  }

  const senderLabel = msgData.senderName || msgData.senderJid;
  const chatLabel = msgData.isGroup ? `Group (${msgData.remoteJid})` : `DM (${msgData.remoteJid})`;

  // Anti-Spam & Concurrency Protections for Groups (non-owners)
  if (msgData.isGroup && !msgData.isOwner) {
    const now = Date.now();

    const userLast = userLastRequestTime.get(msgData.senderJid) || 0;
    if (now - userLast < config.userCooldownMs) {
      const waitSec = Math.ceil((config.userCooldownMs - (now - userLast)) / 1000);
      console.warn(
        `[WA:THROTTLE] ⏱️ Rapid spam throttle: User "${senderLabel}" in ${chatLabel} is on cooldown (${waitSec}s remaining)`
      );
      sendWaAction("send_reaction", {
        to: msgData.remoteJid,
        key: msgData.key,
        messageId: msgData.id,
        emoji: "⏱️"
      }).catch(() => {});
      return;
    }

    const q = getChatQueue(msgData.remoteJid);
    if (q.length >= config.maxQueueSize || getTotalPendingMessages() >= config.maxQueueSize * 3) {
      console.warn(`[WA:QUEUE] 🚫 Queue capacity reached. Dropping message from "${senderLabel}"`);
      sendWaAction("send_reaction", {
        to: msgData.remoteJid,
        key: msgData.key,
        messageId: msgData.id,
        emoji: "🚫"
      }).catch(() => {});
      return;
    }

    const existingIdx = q.findIndex((m) => m.senderJid === msgData.senderJid);
    if (existingIdx !== -1) {
      console.log(`[WA:QUEUE] 🔄 User "${senderLabel}" updated their queued command in ${chatLabel}`);
      q[existingIdx] = msgData;
      sendWaAction("send_reaction", {
        to: msgData.remoteJid,
        key: msgData.key,
        messageId: msgData.id,
        emoji: "⏳"
      }).catch(() => {});
      return;
    }

    userLastRequestTime.set(msgData.senderJid, now);
  }

  // Fast-Path Heavy Routing: bypass Tier 1 Dispatcher completely for obvious heavy sandbox jobs
  if (shouldRouteDirectlyToHeavyWorker(msgData)) {
    console.log(`[WA:FAST-PATH] 🚀 Direct Heavy Worker dispatch for "${senderLabel}" in ${chatLabel}`);
    sendWaAction("send_reaction", {
      to: msgData.remoteJid,
      key: msgData.key,
      messageId: msgData.id,
      emoji: "⏳"
    }).catch(() => {});

    dispatchHeavyTask({
      taskId: `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      msgData,
      deepWorkerTask: msgData.promptText || msgData.text,
      createdAt: Date.now()
    });
    return;
  }

  // Enqueue light / triage message into its chat queue
  const q = getChatQueue(msgData.remoteJid);
  q.push(msgData);
  console.log(
    `[WA:QUEUE] 📥 Enqueued message from "${senderLabel}" in ${chatLabel} | Chat queue size: ${q.length}`
  );
  drainChatQueue(msgData.remoteJid);
}

// -----------------------------------------------------------------------------
// Fast-Lane Dispatcher (Per-Chat FIFO, Parallel across chats with global cap)
// -----------------------------------------------------------------------------
function drainWaitingChats() {
  for (const [jid, q] of chatQueues.entries()) {
    if (q.length > 0 && !activeChatTurns.has(jid)) {
      if (activeChatTurns.size >= config.maxConcurrentFastTurns) break;
      setImmediate(() => drainChatQueue(jid));
    }
  }
}

async function drainChatQueue(chatJid) {
  if (botOperationalState === "STOPPED_LOGGED_OUT" || isCompacting) {
    return;
  }

  if (activeChatTurns.has(chatJid)) {
    return;
  }

  if (activeChatTurns.size >= config.maxConcurrentFastTurns) {
    return;
  }

  const q = chatQueues.get(chatJid);
  if (!q || q.length === 0) {
    return;
  }

  const msgData = q.shift();

  // Queue TTL Check
  const now = Date.now();
  if (msgData.timestamp && now - msgData.timestamp > config.queueTtlMs) {
    console.warn(
      `[WA:QUEUE] ⏱️ Stale message expired (${Math.round((now - msgData.timestamp) / 1000)}s old) from ${msgData.senderJid}`
    );
    sendWaAction("send_reaction", {
      to: msgData.remoteJid,
      key: msgData.key,
      messageId: msgData.id,
      emoji: "⏱️"
    }).catch(() => {});
    setImmediate(() => drainChatQueue(chatJid));
    return;
  }

  const turnId = `fast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const turnAbortController = new AbortController();
  const turnStartTime = Date.now();
  activeChatTurns.set(chatJid, {
    turnId,
    abortController: turnAbortController,
    startTime: turnStartTime,
    senderJid: msgData.senderJid
  });

  const senderLabel = msgData.senderName || msgData.senderJid;
  const chatLabel = msgData.isGroup ? `Group (${msgData.remoteJid})` : `DM (${msgData.remoteJid})`;
  const promptSnippet = (msgData.promptText || msgData.text || "").replace(/\n/g, " ").slice(0, 80);

  console.log(`\n----------------------------------------------------------------`);
  console.log(`[WA:FAST-LANE] ⚡ Starting Fast Dispatcher [${turnId}] for "${senderLabel}" in ${chatLabel}`);
  console.log(`[WA:FAST-LANE] 📝 Prompt: "${promptSnippet}"`);

  sendWaAction("send_reaction", {
    to: msgData.remoteJid,
    key: msgData.key,
    messageId: msgData.id,
    emoji: "⏳"
  }).catch(() => {});

  sendWaAction("set_presence", {
    to: msgData.remoteJid,
    presence: "composing",
    ttlMs: config.dispatcherTimeoutMs
  }).catch(() => {});

  let turnSucceeded = false;
  let isHandedOffToWorker = false;

  try {
    const session = getOrCreateSession(chatJid, msgData.isOwner);
    const dispatcherPrompt = buildDispatcherPrompt(msgData);

    // Non-Owner runs inside sandboxed directory; Owner runs in rootDir
    const dispatcherCwd = msgData.isOwner ? config.rootDir : config.sandboxDir;

    console.log(
      `[TIER-1:DISPATCHER] ⚡ Dispatcher started (Model: ${config.dispatcherModel}, Effort: ${config.dispatcherEffort}, Warm: ${config.useWarmDispatcher}, Turn ${session.turnCount + 1}/${config.maxSessionTurns})...`
    );

    const dispatcherRes = await runDispatcherAgy({
      prompt: dispatcherPrompt,
      chatKey: chatJid,
      isOwner: Boolean(msgData.isOwner),
      allowedChatJid: chatJid,
      turnId,
      continueSession: Boolean(session.sessionId),
      sessionId: session.sessionId,
      cwd: dispatcherCwd,
      project: "whatsapp-bot",
      signal: turnAbortController.signal
    });

    if (dispatcherRes?.sessionId) {
      session.sessionId = dispatcherRes.sessionId;
    }

    const elapsedSec = ((Date.now() - turnStartTime) / 1000).toFixed(2);
    const modelSec =
      typeof dispatcherRes?.metrics?.modelDurationSec === "number"
        ? `${dispatcherRes.metrics.modelDurationSec.toFixed(2)}s`
        : "n/a";
    console.log(
      `[TELEMETRY:FAST] ⏱️ ${turnId} | warm=${Boolean(dispatcherRes?.warm)} | total=${elapsedSec}s | model=${modelSec}`
    );

    // Check if Tier 1 delegated to Tier 2 Heavy Worker
    let deepWorkerTask = null;
    const taskMatch = (dispatcherRes?.stdout || "").match(
      /(?:<<<DEEP_WORKER_TASK>>>|\[DEEP_WORKER_TASK\])([\s\S]*?)(?:<<<END_DEEP_WORKER_TASK>>>|\[\/DEEP_WORKER_TASK\])/i
    );
    if (taskMatch) {
      deepWorkerTask = taskMatch[1].trim();
    }

    const dispatcherReplied =
      outboundByTurnId.has(turnId) ||
      (lastDispatcherOutboundPerChat.get(chatJid) || 0) >= turnStartTime;

    if (deepWorkerTask) {
      isHandedOffToWorker = true;
      console.log(
        `[TIER-1:DISPATCHER] 📋 Delegating task to Tier 2 Worker Pool: "${deepWorkerTask.replace(/\n/g, " ").slice(0, 80)}..."`
      );

      dispatchHeavyTask({
        taskId: `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        msgData,
        deepWorkerTask,
        createdAt: Date.now()
      });

      turnSucceeded = true;
    } else {
      turnSucceeded = Boolean(dispatcherRes?.ok);
      console.log(`[TIER-1:DISPATCHER] 💬 Resolved directly by Dispatcher (Status: ${turnSucceeded ? "OK" : "FAILED"}).`);

      if (dispatcherRes?.ok && !dispatcherReplied && dispatcherRes.stdout && dispatcherRes.stdout.trim().length > 0) {
        const cleanStdout = dispatcherRes.stdout
          .replace(/<<<DEEP_WORKER_TASK>>>[\s\S]*?<<<END_DEEP_WORKER_TASK>>>/gi, "")
          .replace(/\[DEEP_WORKER_TASK\][\s\S]*?\[\/DEEP_WORKER_TASK\]/gi, "")
          .trim()
          .slice(0, 3500);

        if (cleanStdout) {
          console.log(`[WA:OUTBOUND] 📤 Sending Dispatcher reply to ${msgData.remoteJid} (${cleanStdout.length} chars)...`);
          await sendWaAction("send_message", {
            to: msgData.remoteJid,
            text: cleanStdout,
            quoteMessageId: msgData.id
          }).catch((err) => {
            console.error(`[WA:OUTBOUND] ❌ Failed to send Dispatcher reply:`, err.message);
          });
        }
      }
    }

    session.turnCount++;
    session.lastActive = Date.now();
    if (msgData.isOwner) {
      session.sessionLog.push({
        turn: session.turnCount,
        sender: msgData.senderName || msgData.senderJid,
        prompt: msgData.promptText || msgData.text,
        replySnippet: (dispatcherRes?.stdout || "").slice(0, 300)
      });
    }
    resetSessionIdleTimer(chatJid);

    // Per-chat session purge when reaching max turns (does NOT wipe other active chats!)
    if (session.turnCount >= config.maxSessionTurns) {
      console.log(
        `[TIER-3:SUPERVISOR] 🔄 Chat session ${chatJid} reached max turns (${config.maxSessionTurns}). Recycling this chat session.`
      );
      if (session.isOwner) {
        pendingCompaction = true;
      } else {
        purgeSingleChatSession(chatJid);
      }
    }
  } catch (err) {
    console.error(`[WA:ERROR] ❌ Error in Fast Lane for ${chatJid}:`, err.message);
    turnSucceeded = false;
  } finally {
    activeChatTurns.delete(chatJid);
    outboundByTurnId.delete(turnId);

    if (!isHandedOffToWorker) {
      const reactionEmoji = turnSucceeded ? "✅" : "❌";
      console.log(`[WA:FEEDBACK] ${reactionEmoji} Reacted on message ${msgData.id}`);
      sendWaAction("send_reaction", {
        to: msgData.remoteJid,
        key: msgData.key,
        messageId: msgData.id,
        emoji: reactionEmoji
      }).catch(() => {});
    }

    if (msgData.isGroup) {
      groupLastResponseTime.set(msgData.remoteJid, Date.now());
    }

    console.log(`[WA:FAST-LANE] 🏁 Fast lane freed for ${chatJid}. Active fast turns: ${activeChatTurns.size}`);
    console.log(`----------------------------------------------------------------\n`);

    setImmediate(() => {
      drainChatQueue(chatJid);
      drainWaitingChats();
    });

    if (pendingCompaction && activeHeavyWorkers.size === 0 && activeChatTurns.size === 0) {
      runCompactionAndPurge();
    }
  }
}

// -----------------------------------------------------------------------------
// Heavy Worker Pool (3 Concurrent Slots + Owner Priority Queue + Live Status Bubble)
// -----------------------------------------------------------------------------
async function dispatchHeavyTask(task) {
  if (activeHeavyWorkers.size >= config.maxConcurrentWorkers) {
    const queuePos = enqueueHeavyTaskWithPriority(task);
    const priorityTag = task.msgData.isOwner ? " _(Prioritas Owner)_" : "";
    console.log(
      `[WORKER-POOL] ⏸️ Pool full (${activeHeavyWorkers.size}/${config.maxConcurrentWorkers}). Enqueued ${task.taskId} at position #${queuePos}`
    );

    sendWaAction("send_reaction", {
      to: task.msgData.remoteJid,
      key: task.msgData.key,
      messageId: task.msgData.id,
      emoji: "🕒"
    }).catch(() => {});

    if (config.enableLiveStatusBubble) {
      try {
        const sent = await sendWaAction("send_message", {
          to: task.msgData.remoteJid,
          text: `📋 *Antrean penuh (${activeHeavyWorkers.size}/${config.maxConcurrentWorkers} worker sibuk)*\nTugasmu berada di posisi antrean *#${queuePos}*${priorityTag}. Ketik \`!cancel\` untuk membatalkan.`,
          quoteMessageId: task.msgData.id
        });
        if (sent?.messageId) {
          task.statusMsgId = sent.messageId;
        }
      } catch {}
    }
    return;
  }

  executeHeavyTask(task);
}

async function executeHeavyTask(task) {
  const { taskId, msgData, deepWorkerTask } = task;
  const taskAbortController = new AbortController();
  const taskStartTime = Date.now();
  const taskSandboxDir = path.join(config.runsDir, taskId);

  const workerEntry = {
    taskId,
    task,
    abortController: taskAbortController,
    startTime: taskStartTime,
    targetJid: msgData.remoteJid,
    senderJid: msgData.senderJid,
    senderName: msgData.senderName,
    isOwner: Boolean(msgData.isOwner),
    statusMsgId: task.statusMsgId || null
  };
  activeHeavyWorkers.set(taskId, workerEntry);

  const slotLabel = `${activeHeavyWorkers.size}/${config.maxConcurrentWorkers}`;

  console.log(`\n================================================================`);
  console.log(
    `[TIER-2:WORKER-POOL] 🚀 Spawned Worker for ${taskId} (Slots: ${slotLabel}, Queued: ${heavyTaskQueue.length}, Owner: ${workerEntry.isOwner})`
  );
  console.log(`[TIER-2:WORKER-POOL] 📁 Sub-sandbox: ${taskSandboxDir}`);
  console.log(`[TIER-2:WORKER-POOL] 🎯 Target: ${msgData.remoteJid}`);
  console.log(`================================================================\n`);

  // Visual feedback: switch reaction to ⚙️ + start typing presence + create/update live status bubble
  sendWaAction("send_reaction", {
    to: msgData.remoteJid,
    key: msgData.key,
    messageId: msgData.id,
    emoji: "⚙️"
  }).catch(() => {});

  const effectiveTimeout = workerEntry.isOwner
    ? config.workerTimeoutMs
    : config.nonOwnerWorkerTimeoutMs;

  sendWaAction("set_presence", {
    to: msgData.remoteJid,
    presence: "composing",
    ttlMs: effectiveTimeout
  }).catch(() => {});

  let statusMsgId = workerEntry.statusMsgId;
  let lastStatusText = "";
  let lastStatusEditAt = 0;

  const updateLiveStatus = async (newText, force = false) => {
    if (!config.enableLiveStatusBubble || !newText) return;
    if (!force && newText === lastStatusText) return;
    const now = Date.now();
    if (!force && now - lastStatusEditAt < config.statusEditThrottleMs) return;

    lastStatusText = newText;
    lastStatusEditAt = now;

    try {
      if (!statusMsgId) {
        const sent = await sendWaAction("send_message", {
          to: msgData.remoteJid,
          text: newText,
          quoteMessageId: msgData.id
        });
        if (sent?.messageId) {
          statusMsgId = sent.messageId;
          workerEntry.statusMsgId = statusMsgId;
        }
      } else {
        await sendWaAction("edit_message", {
          to: msgData.remoteJid,
          messageId: statusMsgId,
          text: newText
        });
      }
    } catch {}
  };

  await updateLiveStatus(`🧠 *Sedang berpikir & menyiapkan sandbox...* _(slot ${slotLabel})_`, true);

  let workerSucceeded = false;
  let wasAborted = false;
  try {
    fs.mkdirSync(taskSandboxDir, { recursive: true });

    const workerPrompt = buildWorkerPrompt(msgData, deepWorkerTask, taskSandboxDir);
    const workerRes = await runWorkerAgy({
      prompt: workerPrompt,
      taskId,
      isOwner: workerEntry.isOwner,
      allowedChatJid: msgData.remoteJid,
      timeoutMs: effectiveTimeout,
      cwd: taskSandboxDir,
      signal: taskAbortController.signal,
      onProgress: (progress) => {
        if (progress?.label) {
          updateLiveStatus(`${progress.label} _(slot ${slotLabel})_`, false);
        }
      }
    });

    const elapsedSec = ((Date.now() - taskStartTime) / 1000).toFixed(1);
    workerSucceeded = Boolean(workerRes?.ok);
    wasAborted = Boolean(workerRes?.aborted);
    const modelSec =
      typeof workerRes?.metrics?.modelDurationSec === "number"
        ? `${workerRes.metrics.modelDurationSec.toFixed(1)}s`
        : "n/a";

    console.log(
      `[TIER-2:WORKER-POOL] 🏁 Task ${taskId} completed in ${elapsedSec}s (model=${modelSec}, Status: ${workerSucceeded ? "OK" : wasAborted ? "ABORTED" : "FAILED"})`
    );

    // Per-task outbound check (immune to parallel group race condition!)
    const repliedDuringWorker = outboundByTurnId.has(taskId);

    if (workerRes?.ok && !repliedDuringWorker && workerRes.stdout && workerRes.stdout.trim().length > 0) {
      const cleanStdout = workerRes.stdout
        .replace(/<<<DEEP_WORKER_TASK>>>[\s\S]*?<<<END_DEEP_WORKER_TASK>>>/gi, "")
        .replace(/\[DEEP_WORKER_TASK\][\s\S]*?\[\/DEEP_WORKER_TASK\]/gi, "")
        .trim()
        .slice(0, 3500);

      if (cleanStdout) {
        if (statusMsgId && cleanStdout.length <= 2800) {
          // Replace the thinking bubble directly with the final reply (zero chat clutter!)
          await updateLiveStatus(cleanStdout, true);
        } else {
          console.log(`[WA:OUTBOUND] 📤 Sending Worker reply to ${msgData.remoteJid} (${cleanStdout.length} chars)...`);
          await sendWaAction("send_message", {
            to: msgData.remoteJid,
            text: cleanStdout,
            quoteMessageId: msgData.id
          }).catch((err) => {
            console.error(`[WA:OUTBOUND] ❌ Failed to send Worker reply:`, err.message);
          });
          if (statusMsgId) {
            await updateLiveStatus(`✅ *Selesai!* _(${elapsedSec}s)_`, true);
          }
        }
      }
    } else if (statusMsgId) {
      if (wasAborted) {
        await updateLiveStatus(`🚫 *Tugas dibatalkan.*`, true);
      } else if (workerSucceeded) {
        await updateLiveStatus(`✅ *Selesai!* _(${elapsedSec}s)_`, true);
      } else if (workerRes?.timedOut) {
        await updateLiveStatus(`⏱️ *Timeout:* Tugas melebihi batas waktu (${Math.round(effectiveTimeout / 1000)}s).`, true);
      } else {
        await updateLiveStatus(`❌ *Gagal memproses tugas.* Silakan coba lagi atau periksa log.`, true);
      }
    }

    if (workerRes?.sessionId && config.cleanupAgyHistory && config.agyHistoryMode === "auto") {
      deleteAgySessionBrain(workerRes.sessionId);
    }
  } catch (err) {
    console.error(`[TIER-2:WORKER-POOL] ❌ Error executing heavy task ${taskId}:`, err.message);
    workerSucceeded = false;
    if (statusMsgId) {
      await updateLiveStatus(`❌ *Terjadi error saat memproses tugas.*`, true);
    }
  } finally {
    cleanupTaskRunDir(taskSandboxDir);
    outboundByTurnId.delete(taskId);

    const reactionEmoji = wasAborted ? "🚫" : workerSucceeded ? "✅" : "❌";
    console.log(`[WA:FEEDBACK] ${reactionEmoji} Final Worker reaction on message ${msgData.id}`);
    sendWaAction("send_reaction", {
      to: msgData.remoteJid,
      key: msgData.key,
      messageId: msgData.id,
      emoji: reactionEmoji
    }).catch(() => {});

    activeHeavyWorkers.delete(taskId);
    console.log(
      `[TIER-2:WORKER-POOL] 📉 Active workers: ${activeHeavyWorkers.size}/${config.maxConcurrentWorkers}, Queued: ${heavyTaskQueue.length}`
    );

    if (heavyTaskQueue.length > 0) {
      const nextTask = heavyTaskQueue.shift();
      console.log(`[TIER-2:WORKER-POOL] ⏩ Pulling next task ${nextTask.taskId} from heavy queue...`);
      setImmediate(() => executeHeavyTask(nextTask));
    }

    if (pendingCompaction && activeHeavyWorkers.size === 0 && activeChatTurns.size === 0) {
      runCompactionAndPurge();
    }
  }
}

// -----------------------------------------------------------------------------
// Supervisor Compaction & Owner Session Purge
// -----------------------------------------------------------------------------
async function runCompactionAndPurge() {
  if (isCompacting || botOperationalState === "STOPPED_LOGGED_OUT") {
    return;
  }

  if (activeHeavyWorkers.size > 0 || activeChatTurns.size > 0) {
    pendingCompaction = true;
    console.log(
      `[orchestrator] Postponing compaction: ${activeHeavyWorkers.size} worker(s) and ${activeChatTurns.size} fast turn(s) active.`
    );
    return;
  }

  isCompacting = true;
  botOperationalState = "COMPACTING";
  console.log("[orchestrator] Starting Supervisor compaction cycle (Owner sessions only)...");

  const ownerLogs = [];
  const ownerChatsToPurge = [];
  for (const [jid, s] of chatSessions.entries()) {
    if (s.isOwner) {
      if (s.sessionLog.length > 0) {
        ownerLogs.push({ chatJid: jid, turns: s.sessionLog });
      }
      ownerChatsToPurge.push(jid);
    }
  }

  const handoffFile = path.join(config.rootDir, `temp_handoff_${Date.now()}.json`);
  fs.writeFileSync(
    handoffFile,
    JSON.stringify({
      sessionLog: ownerLogs,
      timestamp: Date.now()
    }),
    "utf-8"
  );

  return new Promise((resolve) => {
    const compactorChild = fork(config.compactorPath, ["--input", handoffFile], {
      cwd: config.rootDir,
      stdio: "inherit"
    });

    compactorChild.on("close", (code) => {
      console.log(`[orchestrator] Compactor finished with code ${code}. Purging compacted Owner sessions.`);

      for (const jid of ownerChatsToPurge) {
        purgeSingleChatSession(jid);
      }
      pendingCompaction = false;
      isCompacting = false;

      if (config.cleanupAgyHistory && config.agyHistoryMode === "auto") {
        pruneAgyBrainHistory({
          maxAgeHours: config.historyRetentionHours,
          excludeSessionIds: warmDispatcherPool.getActiveSessionIds()
        });
      }

      if (botOperationalState !== "STOPPED_LOGGED_OUT") {
        botOperationalState = "RUNNING";
        warmDispatcherPool.prewarmStandby();
        drainWaitingChats();
      }
      resolve();
    });
  });
}

// -----------------------------------------------------------------------------
// Graceful Shutdown
// -----------------------------------------------------------------------------
function gracefulShutdown(signal) {
  console.log(`\n[orchestrator] Received ${signal}. Shutting down cleanly...`);

  for (const [, turn] of activeChatTurns.entries()) {
    try {
      turn.abortController.abort();
    } catch {}
  }
  activeChatTurns.clear();

  for (const [, worker] of activeHeavyWorkers.entries()) {
    try {
      worker.abortController.abort();
    } catch {}
  }
  activeHeavyWorkers.clear();
  heavyTaskQueue.length = 0;

  warmDispatcherPool.disposeAll();

  for (const [, s] of chatSessions.entries()) {
    if (s.idleTimer) clearTimeout(s.idleTimer);
  }
  chatSessions.clear();

  try {
    bridgeServer.close();
  } catch {}
  try {
    if (waChild?.connected) {
      waChild.send({ type: "shutdown" });
    }
  } catch {}
  setTimeout(() => process.exit(0), 1000);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

// Start WhatsApp child
forkWhatsAppProcess();
