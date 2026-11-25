#!/usr/bin/env node
/**
 * AgenticWhatsappBot - Master Orchestrator Process
 *
 * Coordinates the Baileys child socket process, Dual-Lane Concurrent Worker Pool,
 * internal HTTP bridge, anti-race state locks, and Supervisor compaction.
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
  pruneAgyBrainHistory,
  deleteAgySessionBrain,
  cleanupTaskRunDir
} from "./agy-runner.js";

// -----------------------------------------------------------------------------
// Workspace Initialization & Hygiene
// -----------------------------------------------------------------------------
function bootstrapWorkspace() {
  const dirs = [
    config.authDir,
    config.sandboxDir,
    config.runsDir,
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

function getOrCreateSession(chatJid) {
  let session = chatSessions.get(chatJid);
  if (!session) {
    session = {
      chatJid,
      sessionId: null,
      turnCount: 0,
      lastActive: Date.now(),
      sessionLog: [],
      idleTimer: null
    };
    chatSessions.set(chatJid, session);
  }
  return session;
}

function resetSessionIdleTimer(chatJid) {
  const session = chatSessions.get(chatJid);
  if (!session) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    console.log(`[orchestrator] Idle session expired for ${chatJid} (${config.idlePurgeMs}ms). Purging session.`);
    session.sessionId = null;
    session.turnCount = 0;
    session.sessionLog = [];
    chatSessions.delete(chatJid);
  }, config.idlePurgeMs);
  if (session.idleTimer.unref) session.idleTimer.unref();
}

// -----------------------------------------------------------------------------
// Dual-Lane Concurrency Architecture
// -----------------------------------------------------------------------------
// 1. Fast Lane (Tier 1 Dispatcher): Serialized per chat, parallel across chats
const chatQueues = new Map();         // chatJid -> Array<msgData>
const activeChatTurns = new Map();    // chatJid -> { abortController, startTime }

// 2. Heavy Worker Pool (Tier 2 Worker): Ephemeral sub-sandboxes, pool capacity limit
const activeHeavyWorkers = new Map(); // taskId -> { taskId, task, abortController, startTime, targetJid }
const heavyTaskQueue = [];            // FIFO queue of heavy tasks waiting for worker capacity

// 3. Outbound Message Tracking: Records timestamp of messages sent to each chat
const lastOutboundTimePerChat = new Map(); // chatJid -> timestamp

// 4. Anti-spam & Cooldown tracking
const groupLastResponseTime = new Map(); // remoteJid -> timestamp
const userLastRequestTime = new Map();   // senderJid -> timestamp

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
function sendWaAction(type, payload, timeoutMs = 15000) {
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
    // Strict loopback check
    if (remoteIp !== "127.0.0.1" && remoteIp !== "::1" && remoteIp !== "::ffff:127.0.0.1") {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Access Denied: Localhost only" }));
    }

    const { method, url } = req;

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
          activeFastTurnsCount: activeChatTurns.size,
          activeHeavyWorkersCount: activeHeavyWorkers.size,
          maxConcurrentWorkers: config.maxConcurrentWorkers,
          heavyQueueLength: heavyTaskQueue.length,
          activeSessionsCount: chatSessions.size,
          totalQueuedMessages: getTotalPendingMessages()
        })
      );
    }

    if (method === "POST" && (url === "/send-message" || url === "/send-media" || url === "/send-sticker" || url === "/send-reaction" || url === "/group-info")) {
      // Compaction cycle lock: Strictly forbid outbound WhatsApp messages during compaction
      if (isCompacting && url !== "/group-info") {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            error: "Access Denied: Compactor instance / compaction cycle is active. WhatsApp messaging is strictly forbidden."
          })
        );
      }

      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const parsed = JSON.parse(body);

          if (url === "/send-message") {
            const { to, text, quoteMessageId, mentions } = parsed;
            if (!to || !text) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, text" }));
            }

            lastOutboundTimePerChat.set(to, Date.now());
            const result = await sendWaAction("send_message", { to, text, quoteMessageId, mentions });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/send-media") {
            const { to, filePath, caption } = parsed;
            if (!to || !filePath) {
              res.writeHead(400, { "Content-Type": "application/json" });
              return res.end(JSON.stringify({ error: "Missing required fields: to, filePath" }));
            }

            // Path security check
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

            lastOutboundTimePerChat.set(to, Date.now());
            const result = await sendWaAction("send_media", { to, filePath: resolvedPath, caption });
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result));
          }

          if (url === "/send-sticker") {
            const { to, filePath } = parsed;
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

            lastOutboundTimePerChat.set(to, Date.now());
            const result = await sendWaAction("send_sticker", { to, filePath: resolvedPath });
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
      }

      if (waStatus === "logged_out") {
        handleLoggedOutHardStop();
      }
    }

    if (type === "action_result") {
      const { requestId, ok, messageId, error } = payload || {};
      const pending = pendingActions.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingActions.delete(requestId);
        if (ok) pending.resolve({ ok: true, messageId });
        else pending.reject(new Error(error || "Unknown action failure"));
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

    // Unexpected crash watchdog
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

  const { isOwner, text, remoteJid } = msgData;
  const trimmed = (text || "").trim();

  // Built-in owner commands (instant execution, bypass Worker agy)
  if (isOwner && trimmed.startsWith("!")) {
    const cmd = trimmed.toLowerCase();

    if (cmd === "!status") {
      const uptimeMin = Math.floor((Date.now() - startTime) / 60000);
      const reply = `[Agentic WhatsApp Bot Status]
- Socket: ${waStatus} (${config.botMode} mode)
- Fast Lane Active: ${activeChatTurns.size} chat(s)
- Heavy Worker Pool: ${activeHeavyWorkers.size}/${config.maxConcurrentWorkers} active
- Heavy Task Queue: ${heavyTaskQueue.length} pending
- Active Chat Sessions: ${chatSessions.size}
- Uptime: ${uptimeMin}m`;
      await sendWaAction("send_message", { to: remoteJid, text: reply }).catch(() => {});
      return;
    }

    if (cmd === "!restart-wa") {
      await sendWaAction("send_message", { to: remoteJid, text: "[System] Restarting WhatsApp socket..." }).catch(() => {});
      isRestartingWa = true;
      try {
        waChild?.send({ type: "shutdown" });
      } catch {}
      setTimeout(forkWhatsAppProcess, 2000);
      return;
    }

    if (cmd === "!purge") {
      await sendWaAction("send_message", { to: remoteJid, text: "[System] Compaction & session purge scheduled." }).catch(() => {});
      pendingCompaction = true;
      if (activeHeavyWorkers.size === 0 && activeChatTurns.size === 0) {
        runCompactionAndPurge();
      }
      return;
    }

    if (cmd === "!abort") {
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

    // 1. Per-User rapid spam throttle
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

    // 2. Chat queue capacity check
    const q = getChatQueue(msgData.remoteJid);
    if (q.length >= config.maxQueueSize || getTotalPendingMessages() >= config.maxQueueSize * 3) {
      console.warn(
        `[WA:QUEUE] 🚫 Queue capacity reached. Dropping message from "${senderLabel}"`
      );
      sendWaAction("send_reaction", {
        to: msgData.remoteJid,
        key: msgData.key,
        messageId: msgData.id,
        emoji: "🚫"
      }).catch(() => {});
      return;
    }

    // 3. User message deduplication in queue (replace with latest)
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

  // Enqueue message into its chat queue
  const q = getChatQueue(msgData.remoteJid);
  q.push(msgData);
  console.log(
    `[WA:QUEUE] 📥 Enqueued message from "${senderLabel}" in ${chatLabel} | Chat queue size: ${q.length}`
  );
  drainChatQueue(msgData.remoteJid);
}

// -----------------------------------------------------------------------------
// Fast-Lane Dispatcher (Per-Chat FIFO, Parallel across chats)
// -----------------------------------------------------------------------------
async function drainChatQueue(chatJid) {
  if (botOperationalState === "STOPPED_LOGGED_OUT" || isCompacting) {
    return;
  }

  // Per-chat serializer: If this chat already has an active fast dispatcher turn, wait
  if (activeChatTurns.has(chatJid)) {
    return;
  }

  const q = chatQueues.get(chatJid);
  if (!q || q.length === 0) {
    return;
  }

  const msgData = q.shift();

  // Queue TTL Check: Drop stale messages waiting too long in queue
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

  const turnAbortController = new AbortController();
  const turnStartTime = Date.now();
  activeChatTurns.set(chatJid, { abortController: turnAbortController, startTime: turnStartTime });

  const senderLabel = msgData.senderName || msgData.senderJid;
  const chatLabel = msgData.isGroup ? `Group (${msgData.remoteJid})` : `DM (${msgData.remoteJid})`;
  const promptSnippet = (msgData.promptText || msgData.text || "").replace(/\n/g, " ").slice(0, 80);

  console.log(`\n----------------------------------------------------------------`);
  console.log(`[WA:FAST-LANE] ⚡ Starting Fast Dispatcher for "${senderLabel}" in ${chatLabel}`);
  console.log(`[WA:FAST-LANE] 📝 Prompt: "${promptSnippet}"`);

  // Instant Feedback: React with hourglass ⏳ to confirm AI received the prompt
  sendWaAction("send_reaction", {
    to: msgData.remoteJid,
    key: msgData.key,
    messageId: msgData.id,
    emoji: "⏳"
  }).catch(() => {});

  let turnSucceeded = false;
  let isHandedOffToWorker = false;

  try {
    const session = getOrCreateSession(chatJid);
    const dispatcherPrompt = buildDispatcherPrompt(msgData);

    console.log(
      `[TIER-1:DISPATCHER] ⚡ Dispatcher started (Model: ${config.dispatcherModel}, Effort: ${config.dispatcherEffort}, Turn ${session.turnCount + 1}/${config.maxSessionTurns})...`
    );

    // Run Tier 1 Fast Dispatcher
    const dispatcherRes = await runDispatcherAgy({
      prompt: dispatcherPrompt,
      continueSession: Boolean(session.sessionId),
      sessionId: session.sessionId,
      project: "whatsapp-bot",
      signal: turnAbortController.signal
    });

    if (dispatcherRes?.sessionId) {
      session.sessionId = dispatcherRes.sessionId;
    }

    // Check if Tier 1 identified a task requiring Tier 2 Deep Sandbox Worker
    let deepWorkerTask = null;
    const taskMatch = (dispatcherRes?.stdout || "").match(
      /(?:<<<DEEP_WORKER_TASK>>>|\[DEEP_WORKER_TASK\])([\s\S]*?)(?:<<<END_DEEP_WORKER_TASK>>>|\[\/DEEP_WORKER_TASK\])/i
    );
    if (taskMatch) {
      deepWorkerTask = taskMatch[1].trim();
    }

    // Heuristic fallback for research, downloads, or media queries
    const promptText = (msgData.promptText || msgData.text || "").toLowerCase();
    const hasOutbound = (lastOutboundTimePerChat.get(chatJid) || 0) >= turnStartTime;
    const needsDeepWorkerHeuristic =
      !deepWorkerTask &&
      !hasOutbound &&
      (promptText.includes("http://") ||
        promptText.includes("https://") ||
        promptText.includes("anilist") ||
        promptText.includes("download") ||
        promptText.includes("unduh") ||
        promptText.includes("rekomendasikan") ||
        promptText.includes("cari"));

    if (needsDeepWorkerHeuristic) {
      deepWorkerTask = msgData.promptText || msgData.text;
    }

    if (deepWorkerTask) {
      isHandedOffToWorker = true;
      console.log(
        `[TIER-1:DISPATCHER] 📋 Delegating task to Tier 2 Worker Pool: "${deepWorkerTask.replace(/\n/g, " ").slice(0, 80)}..."`
      );

      // If Dispatcher hasn't sent an acknowledgment to user yet, send one now
      if (!hasOutbound) {
        await sendWaAction("send_message", {
          to: msgData.remoteJid,
          text: "⏳ Tunggu sebentar, permintaanmu sedang diproses di background..."
        }).catch(() => {});
      }

      // Hand off to Worker Pool (async, non-blocking!)
      dispatchHeavyTask({
        taskId: `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        msgData,
        deepWorkerTask,
        createdAt: Date.now()
      });

      turnSucceeded = true;
    } else {
      // Tier 1 resolved directly!
      turnSucceeded = Boolean(dispatcherRes?.ok);
      console.log(`[TIER-1:DISPATCHER] 💬 Resolved directly by Dispatcher (Status: ${turnSucceeded ? "OK" : "FAILED"}).`);

      const repliedDuringTurn = (lastOutboundTimePerChat.get(chatJid) || 0) >= turnStartTime;
      if (dispatcherRes?.ok && !repliedDuringTurn && dispatcherRes.stdout && dispatcherRes.stdout.trim().length > 0) {
        const cleanStdout = dispatcherRes.stdout
          .replace(/<<<DEEP_WORKER_TASK>>>[\s\S]*?<<<END_DEEP_WORKER_TASK>>>/gi, "")
          .trim()
          .slice(0, 1500);

        if (cleanStdout) {
          console.log(`[WA:OUTBOUND] 📤 Sending Dispatcher reply to ${msgData.remoteJid} (${cleanStdout.length} chars)...`);
          await sendWaAction("send_message", { to: msgData.remoteJid, text: cleanStdout }).catch((err) => {
            console.error(`[WA:OUTBOUND] ❌ Failed to send Dispatcher reply:`, err.message);
          });
        }
      }
    }

    session.turnCount++;
    session.lastActive = Date.now();
    session.sessionLog.push({
      turn: session.turnCount,
      sender: msgData.senderName || msgData.senderJid,
      prompt: msgData.promptText || msgData.text,
      replySnippet: (dispatcherRes?.stdout || "").slice(0, 300)
    });
    resetSessionIdleTimer(chatJid);

    // Max turns check for this chat (Hard limit turns)
    if (session.turnCount >= config.maxSessionTurns) {
      console.log(
        `[TIER-3:SUPERVISOR] 🔄 Chat session ${chatJid} reached max turns (${config.maxSessionTurns}). Scheduling compaction.`
      );
      if (session.sessionId && config.cleanupAgyHistory) {
        deleteAgySessionBrain(session.sessionId);
      }
      session.sessionId = null;
      session.turnCount = 0;
      pendingCompaction = true;
    }
  } catch (err) {
    console.error(`[WA:ERROR] ❌ Error in Fast Lane for ${chatJid}:`, err.message);
    turnSucceeded = false;
  } finally {
    activeChatTurns.delete(chatJid);

    // If NOT handed off to heavy worker, react immediately with result of fast turn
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

    // Process next queued message in this chat
    setImmediate(() => drainChatQueue(chatJid));

    // Check if compaction should trigger now
    if (pendingCompaction && activeHeavyWorkers.size === 0 && activeChatTurns.size === 0) {
      runCompactionAndPurge();
    }
  }
}

// -----------------------------------------------------------------------------
// Heavy Worker Pool (Concurrent, Bounded, Ephemeral Sub-sandboxes)
// -----------------------------------------------------------------------------
function dispatchHeavyTask(task) {
  if (activeHeavyWorkers.size >= config.maxConcurrentWorkers) {
    heavyTaskQueue.push(task);
    console.log(
      `[WORKER-POOL] ⏸️ Worker pool at capacity (${activeHeavyWorkers.size}/${config.maxConcurrentWorkers}). Enqueued task ${task.taskId} (Queue length: ${heavyTaskQueue.length})`
    );
    return;
  }

  executeHeavyTask(task);
}

async function executeHeavyTask(task) {
  const { taskId, msgData, deepWorkerTask } = task;
  const taskAbortController = new AbortController();
  const taskStartTime = Date.now();
  const taskSandboxDir = path.join(config.runsDir, taskId);

  activeHeavyWorkers.set(taskId, {
    taskId,
    task,
    abortController: taskAbortController,
    startTime: taskStartTime,
    targetJid: msgData.remoteJid
  });

  console.log(`\n================================================================`);
  console.log(
    `[TIER-2:WORKER-POOL] 🚀 Spawned Worker for ${taskId} (Active: ${activeHeavyWorkers.size}/${config.maxConcurrentWorkers}, Queued: ${heavyTaskQueue.length})`
  );
  console.log(`[TIER-2:WORKER-POOL] 📁 Sub-sandbox: ${taskSandboxDir}`);
  console.log(`[TIER-2:WORKER-POOL] 🎯 Target: ${msgData.remoteJid}`);
  console.log(`================================================================\n`);

  let workerSucceeded = false;
  try {
    fs.mkdirSync(taskSandboxDir, { recursive: true });

    const workerPrompt = buildWorkerPrompt(msgData, deepWorkerTask, taskSandboxDir);
    const workerRes = await runWorkerAgy({
      prompt: workerPrompt,
      cwd: taskSandboxDir,
      signal: taskAbortController.signal
    });

    const elapsed = ((Date.now() - taskStartTime) / 1000).toFixed(1);
    workerSucceeded = Boolean(workerRes?.ok);
    console.log(
      `[TIER-2:WORKER-POOL] 🏁 Task ${taskId} completed in ${elapsed}s (Status: ${workerSucceeded ? "OK" : "FAILED"})`
    );

    // Check if worker sent any outbound message during this heavy task
    const repliedDuringWorker = (lastOutboundTimePerChat.get(msgData.remoteJid) || 0) >= taskStartTime;

    // Fallback: If Worker didn't call wa_send_message or wa_send_media, dispatch clean stdout
    if (workerRes?.ok && !repliedDuringWorker && workerRes.stdout && workerRes.stdout.trim().length > 0) {
      const cleanStdout = workerRes.stdout
        .replace(/<<<DEEP_WORKER_TASK>>>[\s\S]*?<<<END_DEEP_WORKER_TASK>>>/gi, "")
        .replace(/\[DEEP_WORKER_TASK\][\s\S]*?\[\/DEEP_WORKER_TASK\]/gi, "")
        .trim()
        .slice(0, 3000);

      if (cleanStdout) {
        console.log(`[WA:OUTBOUND] 📤 Sending Worker reply to ${msgData.remoteJid} (${cleanStdout.length} chars)...`);
        await sendWaAction("send_message", { to: msgData.remoteJid, text: cleanStdout }).catch((err) => {
          console.error(`[WA:OUTBOUND] ❌ Failed to send Worker reply:`, err.message);
        });
      }
    }

    // Ephemeral brain cleanup
    if (workerRes?.sessionId && config.cleanupAgyHistory) {
      deleteAgySessionBrain(workerRes.sessionId);
    }
  } catch (err) {
    console.error(`[TIER-2:WORKER-POOL] ❌ Error executing heavy task ${taskId}:`, err.message);
    workerSucceeded = false;
  } finally {
    // 1. Safe Ephemeral Sandbox Cleanup: delete sandbox/runs/<taskId>
    cleanupTaskRunDir(taskSandboxDir);

    // 2. React with final completion status emoji
    const reactionEmoji = workerSucceeded ? "✅" : "❌";
    console.log(`[WA:FEEDBACK] ${reactionEmoji} Final Worker reaction on message ${msgData.id}`);
    sendWaAction("send_reaction", {
      to: msgData.remoteJid,
      key: msgData.key,
      messageId: msgData.id,
      emoji: reactionEmoji
    }).catch(() => {});

    // 3. Remove worker from active pool
    activeHeavyWorkers.delete(taskId);
    console.log(
      `[TIER-2:WORKER-POOL] 📉 Active workers: ${activeHeavyWorkers.size}/${config.maxConcurrentWorkers}, Queued: ${heavyTaskQueue.length}`
    );

    // 4. Drain next queued heavy task if available
    if (heavyTaskQueue.length > 0) {
      const nextTask = heavyTaskQueue.shift();
      console.log(`[TIER-2:WORKER-POOL] ⏩ Pulling next task ${nextTask.taskId} from heavy queue...`);
      setImmediate(() => executeHeavyTask(nextTask));
    }

    // 5. Check if compaction is waiting
    if (pendingCompaction && activeHeavyWorkers.size === 0 && activeChatTurns.size === 0) {
      runCompactionAndPurge();
    }
  }
}

// -----------------------------------------------------------------------------
// Supervisor Compaction & Session Purge
// -----------------------------------------------------------------------------
async function runCompactionAndPurge() {
  if (isCompacting || botOperationalState === "STOPPED_LOGGED_OUT") {
    return;
  }

  // If any heavy workers or fast turns are running, postpone compaction
  if (activeHeavyWorkers.size > 0 || activeChatTurns.size > 0) {
    pendingCompaction = true;
    console.log(
      `[orchestrator] Postponing compaction: ${activeHeavyWorkers.size} worker(s) and ${activeChatTurns.size} fast turn(s) active.`
    );
    return;
  }

  isCompacting = true;
  botOperationalState = "COMPACTING";
  console.log("[orchestrator] Starting Supervisor compaction cycle...");

  const allLogs = [];
  for (const [jid, s] of chatSessions.entries()) {
    if (s.sessionLog.length > 0) {
      allLogs.push({ chatJid: jid, turns: s.sessionLog });
    }
  }

  const handoffFile = path.join(config.rootDir, `temp_handoff_${Date.now()}.json`);
  fs.writeFileSync(
    handoffFile,
    JSON.stringify({
      sessionLog: allLogs,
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
      console.log(`[orchestrator] Compactor finished with code ${code}. Purging active chat sessions.`);

      // Purge all chat sessions and cleanup brain history
      for (const [jid, s] of chatSessions.entries()) {
        if (s.idleTimer) clearTimeout(s.idleTimer);
        if (s.sessionId && config.cleanupAgyHistory) {
          deleteAgySessionBrain(s.sessionId);
        }
        s.sessionId = null;
        s.turnCount = 0;
        s.sessionLog = [];
      }
      chatSessions.clear();
      pendingCompaction = false;
      isCompacting = false;

      // Routine brain history garbage collection
      if (config.cleanupAgyHistory) {
        pruneAgyBrainHistory({ maxAgeHours: config.historyRetentionHours });
      }

      if (botOperationalState !== "STOPPED_LOGGED_OUT") {
        botOperationalState = "RUNNING";
        // Drain any pending messages across all chat queues
        for (const chatJid of chatQueues.keys()) {
          setImmediate(() => drainChatQueue(chatJid));
        }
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

  // Abort fast turns
  for (const [, turn] of activeChatTurns.entries()) {
    try {
      turn.abortController.abort();
    } catch {}
  }
  activeChatTurns.clear();

  // Abort heavy workers
  for (const [, worker] of activeHeavyWorkers.entries()) {
    try {
      worker.abortController.abort();
    } catch {}
  }
  activeHeavyWorkers.clear();
  heavyTaskQueue.length = 0;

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
