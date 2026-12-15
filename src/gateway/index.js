#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2 - Process 1: WhatsApp Baileys v7 Gateway (PM2: wa-gateway)
 *
 * Pure WhatsApp transport daemon:
 * - Manages Baileys v7 socket, SQLite auth store, adaptive bot_mode detection,
 *   JID/LID mapping, lazy media downloads, async ffmpeg transcoding, and FTS5 message ingestion.
 * - Exposes authenticated Unix Domain Socket IPC to Process 2 (agent-daemon).
 * - On DisconnectReason.loggedOut (401): notifies agent-daemon (which pauses without restarting),
 *   writes logout sentinel, sends out-of-band alert, and exits cleanly with code 42.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import makeWASocket, {
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore
} from "@whiskeysockets/baileys";
import pino from "pino";

import config, { ensureDirectories, ensureIpcSecret } from "../shared/config.js";
import { createLogger } from "../shared/logger.js";
import { BotDatabase } from "../shared/db.js";
import { IpcServer } from "../shared/ipc-protocol.js";
import { importFromMultiFileAuth, useSqliteAuthState } from "./auth-store.js";
import { JidResolver, isLid, isPn, normalizeJid } from "./jid-resolver.js";
import {
  cleanupTempMedia,
  extractQuotedDetails,
  inspectMessageContent
} from "./media-store.js";
import { PresenceManager } from "./presence.js";
import { createGatewayActions, resolveRetryMessage } from "./actions.js";
import { extractNewsletterAdminInvite } from "./newsletter.js";
import {
  classifyDisconnect,
  clearLogoutSentinel,
  readLogoutSentinel,
  sendOutOfBandAlert,
  writeLogoutSentinel
} from "./logout-guard.js";

const CLI_ARGS = new Set(process.argv.slice(2));
const PAIR_ONLY = CLI_ARGS.has("--pair-only");
const IGNORE_SENTINEL = CLI_ARGS.has("--ignore-sentinel");

ensureDirectories(config);
const logger = createLogger("wa-gateway", { enableFile: !PAIR_ONLY });
const db = PAIR_ONLY ? null : new BotDatabase(config.botDbPath);

const resolver = new JidResolver({
  db,
  ownerJids: config.ownerJids,
  ownerLids: config.ownerLids,
  botJids: config.botJids,
  legacyCachePath: path.join(config.logsDir, "lid-cache.json")
});

// Bounded anti-self-loop, inbound dedupe & recent message cache
const sentMessageIds = new Set();
const sentMessageIdsQueue = [];
function recordSentMessageId(id) {
  if (!id || sentMessageIds.has(id)) return;
  sentMessageIds.add(id);
  sentMessageIdsQueue.push(id);
  if (sentMessageIdsQueue.length > 1500) {
    const oldest = sentMessageIdsQueue.shift();
    if (oldest) sentMessageIds.delete(oldest);
  }
}

const processedInboundIds = new Set();
const processedInboundIdsQueue = [];
function recordProcessedInboundId(id) {
  if (!id || processedInboundIds.has(id)) return;
  processedInboundIds.add(id);
  processedInboundIdsQueue.push(id);
  if (processedInboundIdsQueue.length > 2000) {
    const oldest = processedInboundIdsQueue.shift();
    if (oldest) processedInboundIds.delete(oldest);
  }
}

const messageStore = new Map();
const messageStoreQueue = [];
function recordMessage(id, msg) {
  if (!id || !msg) return;
  if (!messageStore.has(id)) {
    messageStoreQueue.push(id);
    if (messageStoreQueue.length > 1200) {
      const oldest = messageStoreQueue.shift();
      if (oldest) messageStore.delete(oldest);
    }
  }
  messageStore.set(id, msg);
}

let sock = null;
let ipcServer = null;
let authStoreHandle = null;
let gatewayState = "starting"; // starting | connecting | connected | disconnected | logged_out
let effectiveBotMode = config.botMode === "auto" ? "dedicated" : config.botMode;
let botJid = null;
let botLid = null;
let reconnectAttempts = 0;
let badSessionStreak = 0;
let isShuttingDown = false;
let pairingCodeRequested = false;
let offlineDrainTimer = null;
const startedAt = Date.now();

function clearOfflineDrainTimer() {
  if (offlineDrainTimer) {
    clearTimeout(offlineDrainTimer);
    offlineDrainTimer = null;
  }
}

const presenceManager = new PresenceManager((jid, presence) => {
  if (sock) return sock.sendPresenceUpdate(presence, jid);
});

function getGatewaySnapshot() {
  return {
    state: gatewayState,
    configuredBotMode: config.botMode,
    effectiveBotMode,
    botJid,
    botLid,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
  };
}

function broadcastState(extra = {}) {
  ipcServer?.broadcastEvent("gateway.state", { ...getGatewaySnapshot(), ...extra });
}

async function getPairingPhoneNumber() {
  let phone = (config.pairingPhoneNumber || "").replace(/\D/g, "");
  if (!phone && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(
        "\nMasukkan nomor WhatsApp dengan kode negara (contoh 6281234567890): "
      );
      phone = answer.replace(/\D/g, "");
    } finally {
      rl.close();
    }
  }
  return phone;
}

async function startIpcIfNeeded() {
  if (PAIR_ONLY || ipcServer) return;
  const secret = ensureIpcSecret(config);
  const handleRpc = createGatewayActions({
    getSock: () => sock,
    getState: getGatewaySnapshot,
    db,
    resolver,
    presenceManager,
    config,
    messageStore,
    recordSentMessageId,
    recordMessage,
    logger
  });

  ipcServer = new IpcServer({
    socketPath: config.ipcSocketPath,
    secret,
    onRpc: handleRpc,
    logger
  });

  ipcServer.on("client_connected", (client) => {
    logger.info("[wa-gateway] agent-daemon connected to IPC");
    ipcServer.sendToClient(client, "gateway.state", getGatewaySnapshot());
  });

  ipcServer.on("client_disconnected", () => {
    logger.warn("[wa-gateway] agent-daemon disconnected from IPC");
  });

  await ipcServer.start();
}

async function startSocket() {
  if (isShuttingDown) return;
  pairingCodeRequested = false;
  clearOfflineDrainTimer();

  // Startup logout sentinel check
  if (!PAIR_ONLY && !IGNORE_SENTINEL) {
    const sentinel = readLogoutSentinel(config.sentinelPath);
    if (sentinel) {
      gatewayState = "logged_out";
      broadcastState({ reason: sentinel.reason, statusCode: sentinel.statusCode });
      logger.error(
        { sentinel },
        "[wa-gateway] Startup blocked by logout sentinel. Run 'npm run relogin' to recover."
      );
      setTimeout(async () => {
        await shutdownCleanly(42);
      }, 250);
      return;
    }
  }

  // One-time automatic migration from legacy auth_info/ -> data/wa-auth.db (non-destructive)
  if (!PAIR_ONLY && fs.existsSync(path.join(config.legacyAuthDir, "creds.json"))) {
    try {
      const migrated = importFromMultiFileAuth(config.legacyAuthDir, config.authDbPath);
      if (migrated.imported) {
        logger.info(
          { keysImported: migrated.keysImported },
          "[wa-gateway] Migrated legacy auth_info/ into SQLite auth store (data/wa-auth.db)"
        );
      }
    } catch (err) {
      logger.warn({ err }, "[wa-gateway] Legacy auth_info migration skipped");
    }
  }

  gatewayState = "connecting";
  broadcastState();

  // Clean up previous socket instance and its event buffer before reconnecting
  if (sock) {
    const prevSock = sock;
    sock = null;
    try {
      prevSock.ev?.destroy?.();
    } catch {}
    try {
      prevSock.end?.();
    } catch {}
  }

  if (authStoreHandle) {
    authStoreHandle.close();
  }
  authStoreHandle = await useSqliteAuthState(config.authDbPath);
  const { state, saveCreds } = authStoreHandle;

  const waWebResult = await fetchLatestWaWebVersion().catch((err) => ({
    isLatest: false,
    error: err
  }));
  let version = waWebResult?.isLatest ? waWebResult.version : null;
  let versionSource = waWebResult?.isLatest ? "wa-web" : null;

  if (!version) {
    const baileysResult = await fetchLatestBaileysVersion().catch((err) => ({
      isLatest: false,
      error: err
    }));
    if (baileysResult?.version) {
      version = baileysResult.version;
      versionSource = baileysResult.isLatest ? "baileys-github" : "baileys-default";
    }
  }

  if (!version) {
    version = [2, 3000, 1056633114];
    versionSource = "hardcoded-fallback";
  }

  logger.info({ version, versionSource }, "[wa-gateway] Using WhatsApp Web version");

  const baileysLogger = logger.child({ module: "baileys" }, { level: "error" });
  const cachedAuth = {
    creds: state.creds,
    keys: makeCacheableSignalKeyStore(state.keys, baileysLogger)
  };

  sock = makeWASocket({
    version,
    auth: cachedAuth,
    logger: baileysLogger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: false,
    getMessage: async (key) => resolveRetryMessage({ key, messageStore, db })
  });

  resolver.attachSocketEvents(sock);
  sock.ev.on("creds.update", saveCreds);

  // Baileys 7 only sends a single offline_batch(100) on offline_preview.
  // When >100 offline stanzas accumulate after an outage, WhatsApp pauses delivery
  // (including new realtime messages) until remaining batches are requested and CB:ib,,offline arrives.
  // Pace batch requests conservatively with heap backpressure so large backlogs never OOM V8.
  const currentSock = sock;
  const OFFLINE_BATCH_SIZE = 50;
  const OFFLINE_BATCH_INTERVAL_MS = 2500;
  const OFFLINE_HEAP_PAUSE_BYTES = 650 * 1024 * 1024;
  let offlineDrainDone = false;

  currentSock.ws?.on("CB:ib,,offline", (node) => {
    offlineDrainDone = true;
    clearOfflineDrainTimer();
    const child = Array.isArray(node?.content)
      ? node.content.find((c) => c?.tag === "offline")
      : null;
    logger.info(
      { handledCount: Number(child?.attrs?.count) || 0 },
      "[wa-gateway] Offline queue drained (realtime stream active)"
    );
  });

  currentSock.ws?.on("CB:ib,,offline_preview", (node) => {
    const preview = Array.isArray(node?.content)
      ? node.content.find((c) => c?.tag === "offline_preview")
      : null;
    const totalCount = Number(preview?.attrs?.count) || 0;
    logger.info(
      {
        count: totalCount,
        message: Number(preview?.attrs?.message) || 0,
        receipt: Number(preview?.attrs?.receipt) || 0,
        notification: Number(preview?.attrs?.notification) || 0
      },
      "[wa-gateway] Offline preview received"
    );

    if (totalCount <= 100 || offlineDrainDone) return;

    clearOfflineDrainTimer();
    const maxExtraBatches = Math.min(Math.ceil(totalCount / OFFLINE_BATCH_SIZE) + 10, 1000);
    let sentBatches = 0;

    const scheduleNextBatch = (delayMs = OFFLINE_BATCH_INTERVAL_MS) => {
      if (
        offlineDrainDone ||
        isShuttingDown ||
        sock !== currentSock ||
        !currentSock.ws?.isOpen ||
        sentBatches >= maxExtraBatches
      ) {
        clearOfflineDrainTimer();
        return;
      }

      offlineDrainTimer = setTimeout(async () => {
        offlineDrainTimer = null;
        if (
          offlineDrainDone ||
          isShuttingDown ||
          sock !== currentSock ||
          !currentSock.ws?.isOpen ||
          sentBatches >= maxExtraBatches
        ) {
          return;
        }

        const heapUsed = process.memoryUsage().heapUsed;
        if (heapUsed > OFFLINE_HEAP_PAUSE_BYTES) {
          logger.warn(
            { heapUsedMb: Math.round(heapUsed / (1024 * 1024)), sentBatches },
            "[wa-gateway] Pausing offline batch drain due to high heap usage"
          );
          scheduleNextBatch(OFFLINE_BATCH_INTERVAL_MS * 2);
          return;
        }

        sentBatches++;
        try {
          await currentSock.sendNode({
            tag: "ib",
            attrs: {},
            content: [{ tag: "offline_batch", attrs: { count: String(OFFLINE_BATCH_SIZE) } }]
          });
          scheduleNextBatch(OFFLINE_BATCH_INTERVAL_MS);
        } catch (err) {
          logger.warn({ err, sentBatches }, "[wa-gateway] Offline batch request failed");
          clearOfflineDrainTimer();
        }
      }, delayMs);
    };

    scheduleNextBatch(OFFLINE_BATCH_INTERVAL_MS);
  });

  // Pairing code flow when unregistered
  if (!state.creds?.registered) {
    setTimeout(async () => {
      if (!pairingCodeRequested && sock && !state.creds?.registered && !isShuttingDown) {
        pairingCodeRequested = true;
        const phoneNumber = await getPairingPhoneNumber();
        if (!phoneNumber) {
          logger.error(
            "[wa-gateway] PAIRING_PHONE_NUMBER not configured in .env and no TTY available."
          );
          return;
        }
        try {
          console.log(`\nMeminta Pairing Code untuk +${phoneNumber}...`);
          const code = await sock.requestPairingCode(phoneNumber);
          const formatted = code?.match(/.{1,4}/g)?.join("-") || code;
          console.log("\n=======================================================");
          console.log(`  WhatsApp Pairing Code : ${formatted}`);
          console.log("  Buka WhatsApp -> Perangkat Tertaut -> Tautkan dgn nomor");
          console.log("=======================================================\n");
          ipcServer?.broadcastEvent("gateway.pairing_code", { code: formatted, phoneNumber });
        } catch (err) {
          logger.error({ err }, "[wa-gateway] Failed requesting pairing code");
        }
      }
    }, 2200);
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, receivedPendingNotifications } = update;
    if (receivedPendingNotifications === true) {
      offlineDrainDone = true;
      clearOfflineDrainTimer();
    }

    if (connection === "open") {
      reconnectAttempts = 0;
      badSessionStreak = 0;
      clearLogoutSentinel(config.sentinelPath);

      if (sock?.user) {
        resolver.registerBotUser(sock.user);
        botJid = sock.user.id || null;
        botLid = sock.user.lid || null;
      }

      effectiveBotMode = resolver.resolveAdaptiveBotMode(config.botMode, sock?.user);
      gatewayState = "connected";

      logger.info(
        {
          configuredMode: config.botMode,
          effectiveBotMode,
          botJid,
          botLid
        },
        "[wa-gateway] Connected to WhatsApp"
      );

      broadcastState();

      // Non-blocking background sync of participating groups into SQLite `chats` directory
      if (!PAIR_ONLY && db && typeof sock?.groupFetchAllParticipating === "function") {
        sock
          .groupFetchAllParticipating()
          .then((groups) => {
            const botIds = new Set(
              [normalizeJid(sock?.user?.id), normalizeJid(sock?.user?.lid)].filter(Boolean)
            );
            for (const meta of Object.values(groups || {})) {
              if (!meta?.id) continue;
              const participants = Array.isArray(meta.participants) ? meta.participants : [];
              const botIsAdmin = participants.some((p) => {
                const pIds = [p.id, p.phoneNumber, p.lid].map((x) => normalizeJid(x)).filter(Boolean);
                const isAdmin = p.admin === "admin" || p.admin === "superadmin";
                return isAdmin && pIds.some((id) => botIds.has(id));
              });
              db.upsertChat({
                chatJid: meta.id,
                isGroup: true,
                name: meta.subject || null,
                participantCount: participants.length,
                botIsAdmin
              });
            }
          })
          .catch(() => {});
      }

      if (PAIR_ONLY) {
        console.log("\n[wa-gateway] Pairing berhasil! Menyimpan kredensial ke SQLite...");
        isShuttingDown = true;
        await saveCreds();
        setTimeout(async () => {
          await shutdownCleanly(0);
        }, 2000);
      }
      return;
    }

    if (connection === "close") {
      clearOfflineDrainTimer();
      presenceManager.clearAll();
      if (isShuttingDown) return;

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      let classification = classifyDisconnect(statusCode);

      if (classification.badSession) {
        badSessionStreak++;
        if (badSessionStreak >= 3) {
          classification = {
            fatal: true,
            needsRelogin: true,
            restartRequired: false,
            badSession: true,
            reason: "bad_session_repeated",
            exitCode: 42,
            summary: "Repeated badSession (500) errors (3 consecutive). Run 'npm run relogin'."
          };
        }
      } else {
        badSessionStreak = 0;
      }

      logger.warn(
        { statusCode, reason: classification.reason, fatal: classification.fatal },
        "[wa-gateway] Connection closed"
      );

      if (classification.fatal) {
        gatewayState = "logged_out";
        const sentinelData = writeLogoutSentinel(
          {
            statusCode: statusCode || 401,
            reason: classification.reason,
            needsRelogin: classification.needsRelogin,
            botMode: effectiveBotMode,
            botJid,
            summary: classification.summary
          },
          config.sentinelPath
        );

        broadcastState({
          reason: classification.reason,
          statusCode: statusCode || 401,
          needsRelogin: classification.needsRelogin
        });

        try {
          await sendOutOfBandAlert(sentinelData || { statusCode, ...classification });
        } catch {}

        setTimeout(async () => {
          await shutdownCleanly(42);
        }, 250);
        return;
      }

      if (classification.restartRequired) {
        gatewayState = "connecting";
        broadcastState({ reason: "restart_required" });
        setImmediate(startSocket);
        return;
      }

      gatewayState = "disconnected";
      broadcastState({ reason: classification.reason, statusCode });

      reconnectAttempts++;
      const delayMs = Math.min(2000 * Math.pow(1.5, reconnectAttempts - 1), 30000);
      logger.info({ attempt: reconnectAttempts, delayMs }, "[wa-gateway] Scheduling reconnect");
      setTimeout(startSocket, delayMs);
    }
  });

  if (PAIR_ONLY) return;

  // Inbound message ingestion -> SQLite FTS5 + IPC broadcast (NO eager media download!)
  sock.ev.on("messages.upsert", async (m) => {
    if (!Array.isArray(m.messages)) return;
    if (m.type !== "notify" && m.type !== "append") return;

    for (const msg of m.messages) {
      try {
        if (!msg.message) continue;
        const msgId = msg.key?.id;
        const remoteJid = msg.key?.remoteJid;
        if (!remoteJid || remoteJid === "status@broadcast") continue;

        // Ignore replay older than 2 minutes
        const msgTime = Number(msg.messageTimestamp) * 1000 || 0;
        if (msgTime > 0 && Date.now() - msgTime > 120000) continue;

        // Anti-self-loop: drop bot's own outbound echoes
        if (msgId && sentMessageIds.has(msgId)) continue;

        resolver.learnFromMessage(msg);

        const isGroup = remoteJid.endsWith("@g.us");
        const fromMe = Boolean(msg.key?.fromMe);

        // In dedicated mode, drop echoes from the bot's own number
        if (effectiveBotMode === "dedicated" && fromMe) continue;

        // Check for WhatsApp Channel Admin Invite (`newsletterAdminInviteMessage`) before ignoring non-text stanzas
        const newsletterInvite = extractNewsletterAdminInvite(msg.message);
        if (newsletterInvite) {
          if (msgId) {
            if (processedInboundIds.has(msgId) || db?.getMessageById(msgId)) continue;
            recordProcessedInboundId(msgId);
            recordMessage(msgId, msg);
          }

          const senderRawInv = isGroup
            ? msg.key?.participant || remoteJid
            : remoteJid;
          const senderResolvedInv = await resolver.resolve(sock, senderRawInv);
          const chatResolvedInv = await resolver.resolve(sock, remoteJid);
          const inviteChatJid = chatResolvedInv.normalized || remoteJid;
          const inviteSenderJid = senderResolvedInv.pn || senderResolvedInv.normalized || senderRawInv;
          const inviteTimestamp = msgTime || Date.now();

          db?.insertMessage({
            id: msgId || `nlinv_${inviteTimestamp}`,
            chatJid: inviteChatJid,
            chatAlt: chatResolvedInv.lid || chatResolvedInv.pn,
            senderJid: inviteSenderJid,
            senderLid: senderResolvedInv.lid,
            senderName: msg.pushName || null,
            fromMe,
            isGroup,
            text: `[Channel Admin Invite] ${newsletterInvite.newsletterName} (${newsletterInvite.newsletterJid})`,
            rawKey: msg.key,
            rawMsg: msg.message,
            timestamp: inviteTimestamp
          });

          ipcServer?.broadcastEvent("newsletter.admin_invite", {
            messageId: msgId || null,
            chatJid: inviteChatJid,
            senderJid: inviteSenderJid,
            senderLid: senderResolvedInv.lid,
            senderName: msg.pushName || null,
            isOwner:
              effectiveBotMode === "self"
                ? fromMe || resolver.isOwner(senderResolvedInv)
                : !fromMe && resolver.isOwner(senderResolvedInv),
            newsletterJid: newsletterInvite.newsletterJid,
            newsletterName: newsletterInvite.newsletterName,
            caption: newsletterInvite.caption,
            inviteExpiration: newsletterInvite.inviteExpiration,
            timestamp: inviteTimestamp
          });
          continue;
        }

        // Inspect content BEFORE marking inbound dedup so ignored key-dist/protocol packets
        // never poison processedInboundIds if a real decrypted retry arrives with the same msgId
        const inspected = inspectMessageContent(msg.message);
        if (inspected.ignored) continue;

        const { text, contextInfo, media } = inspected;
        if (!text.trim() && !media) continue;

        // Inbound deduplication: prevent duplicate trigger on reconnect/retry/append replay
        if (msgId) {
          if (processedInboundIds.has(msgId) || db?.getMessageById(msgId)) continue;
          recordProcessedInboundId(msgId);
        }

        if (msgId) recordMessage(msgId, msg);

        const senderRaw = isGroup
          ? fromMe
            ? sock?.user?.id || msg.key?.participant || remoteJid
            : msg.key?.participant || remoteJid
          : fromMe
          ? sock?.user?.id || remoteJid
          : remoteJid;

        const senderResolved = await resolver.resolve(sock, senderRaw);
        const chatResolved = await resolver.resolve(sock, remoteJid);

        const isOwner =
          effectiveBotMode === "self"
            ? fromMe || resolver.isOwner(senderResolved)
            : !fromMe && resolver.isOwner(senderResolved);

        const mentionedJids = contextInfo?.mentionedJid || [];
        const isBotMentioned =
          mentionedJids.length > 0
            ? await resolver.isBotDirectlyMentioned(sock, mentionedJids, effectiveBotMode)
            : false;

        const quoted = extractQuotedDetails(contextInfo);
        const chatJid = chatResolved.normalized || remoteJid;
        const senderJid = senderResolved.pn || senderResolved.normalized || senderRaw;
        const timestamp = msgTime || Date.now();

        // Store in SQLite (indexed by FTS5 immediately)
        db?.insertMessage({
          id: msgId,
          chatJid,
          chatAlt: chatResolved.lid || chatResolved.pn,
          senderJid,
          senderLid: senderResolved.lid,
          senderName: msg.pushName || null,
          fromMe,
          isGroup,
          text,
          quotedId: quoted?.id || null,
          quotedSender: quoted?.senderJid || null,
          quotedText: quoted?.text || null,
          mediaType: media?.mediaType || null,
          mediaMimetype: media?.mimetype || null,
          mediaPath: null,
          mediaFilename: media?.fileName || null,
          mediaSize: media?.sizeBytes || null,
          rawKey: msg.key,
          rawMsg: msg.message,
          timestamp
        });

        // Update chat directory metadata for wa_list_chats / wa_list_groups discovery
        db?.upsertChat({
          chatJid,
          chatAlt: chatResolved.lid || chatResolved.pn,
          isGroup,
          name: !isGroup && !fromMe ? msg.pushName || null : null,
          lastMessageAt: timestamp,
          lastSenderName: msg.pushName || null
        });

        // Also cache synthetic quoted message if it carried media not in DB yet
        if (quoted?.id && quoted.hasMedia && contextInfo?.quotedMessage && !messageStore.has(quoted.id)) {
          recordMessage(quoted.id, {
            key: {
              remoteJid,
              id: quoted.id,
              participant: contextInfo.participant || undefined,
              fromMe: false
            },
            message: contextInfo.quotedMessage
          });
        }

        ipcServer?.broadcastEvent("message.received", {
          id: msgId,
          key: msg.key,
          chatJid,
          chatAlt: chatResolved.lid || chatResolved.pn,
          senderJid,
          senderLid: senderResolved.lid,
          senderName: msg.pushName || null,
          fromMe,
          isOwner,
          isGroup,
          isBotMentioned,
          mentionedJids,
          effectiveBotMode,
          text,
          quoted,
          media,
          timestamp
        });
      } catch (err) {
        logger.error({ err }, "[wa-gateway] Error processing incoming message");
      }
    }
  });

  // Group subject / metadata updates -> keep `chats` directory fresh
  const upsertGroupMetaList = (groups) => {
    if (!db || !Array.isArray(groups)) return;
    for (const g of groups) {
      if (!g?.id) continue;
      db.upsertChat({
        chatJid: g.id,
        isGroup: true,
        name: g.subject || null,
        participantCount: Array.isArray(g.participants) ? g.participants.length : null
      });
    }
  };
  sock.ev.on("groups.upsert", upsertGroupMetaList);
  sock.ev.on("groups.update", upsertGroupMetaList);

  // Group participant join/leave/promote/demote events -> IPC broadcast
  sock.ev.on("group-participants.update", async (event) => {
    try {
      const groupJid = event?.id;
      const action = event?.action;
      if (!groupJid || !action || !Array.isArray(event?.participants) || event.participants.length === 0) {
        return;
      }

      if (event.author && event.authorPn) {
        resolver.learnPair(event.author, event.authorPn);
      }

      const participants = [];
      for (const rawParticipant of event.participants) {
        const isObj = rawParticipant && typeof rawParticipant === "object";
        const pId = isObj ? rawParticipant.id || rawParticipant.jid || "" : String(rawParticipant || "");
        const pPhone = isObj ? rawParticipant.phoneNumber || "" : "";
        const pLid = isObj ? rawParticipant.lid || "" : "";

        if (pId && pPhone) resolver.learnPair(pId, pPhone);
        if (pId && pLid) resolver.learnPair(pId, pLid);
        if (pPhone && pLid) resolver.learnPair(pPhone, pLid);

        const primaryRaw = pPhone || pId || pLid;
        if (!primaryRaw) continue;

        const resolved = await resolver.resolve(sock, primaryRaw).catch(() => null);
        const normPn =
          resolved?.pn || (isPn(pPhone) ? normalizeJid(pPhone) : isPn(pId) ? normalizeJid(pId) : null);
        const normLid =
          resolved?.lid || (isLid(pLid) ? normalizeJid(pLid) : isLid(pId) ? normalizeJid(pId) : null);

        // Use PN when the group event explicitly exposes it (or is PN-addressed);
        // keep LID in LID-only privacy/community events so hidden PNs are never leaked.
        const eventExposedPn = isPn(pPhone) || isPn(pId);
        const preferredJid = eventExposedPn
          ? normPn || normalizeJid(primaryRaw) || primaryRaw
          : normLid || normPn || normalizeJid(primaryRaw) || primaryRaw;

        participants.push({
          jid: preferredJid,
          pn: normPn,
          lid: normLid
        });
      }

      if (participants.length === 0) return;

      const authorRaw = event.authorPn || event.author || null;
      const authorResolved = authorRaw
        ? await resolver.resolve(sock, authorRaw).catch(() => null)
        : null;

      ipcServer?.broadcastEvent("group.participants_update", {
        groupJid,
        action,
        author:
          authorResolved?.pn || authorResolved?.normalized || normalizeJid(authorRaw) || authorRaw,
        participants,
        timestamp: Date.now()
      });
    } catch (err) {
      logger.error({ err }, "[wa-gateway] Error processing group-participants.update");
    }
  });
}

async function shutdownCleanly(exitCode = 0) {
  if (isShuttingDown && exitCode === 0) return;
  isShuttingDown = true;
  clearOfflineDrainTimer();
  presenceManager.clearAll();
  try {
    sock?.end();
  } catch {}
  try {
    await ipcServer?.close();
  } catch {}
  try {
    authStoreHandle?.close();
  } catch {}
  try {
    db?.close();
  } catch {}
  process.exit(exitCode);
}

process.on("SIGINT", () => shutdownCleanly(0));
process.on("SIGTERM", () => shutdownCleanly(0));

if (!PAIR_ONLY) {
  cleanupTempMedia({
    tempMediaDir: config.tempMediaDir,
    ttlHours: config.tempMediaTtlHours,
    maxMb: config.tempMediaMaxMb
  });
  const gcTimer = setInterval(() => {
    cleanupTempMedia({
      tempMediaDir: config.tempMediaDir,
      ttlHours: config.tempMediaTtlHours,
      maxMb: config.tempMediaMaxMb
    });
  }, 60 * 60 * 1000);
  if (gcTimer.unref) gcTimer.unref();
}

(async () => {
  await startIpcIfNeeded();
  await startSocket();
})().catch((err) => {
  logger.fatal({ err }, "[wa-gateway] Fatal startup error");
  process.exit(1);
});
