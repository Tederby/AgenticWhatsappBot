#!/usr/bin/env node
/**
 * AgenticWhatsappBot - WhatsApp Baileys v7 Dedicated Child Process
 *
 * Runs standalone or forked via child_process.fork() by core/orchestrator.js.
 * Authenticates via Baileys v7 Pairing Code (no QR terminal).
 * Communicates with parent orchestrator via Node.js IPC.
 */

import "dotenv/config";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from "@whiskeysockets/baileys";
import pino from "pino";

import { JidResolver } from "./jid-resolver.js";
import {
  appendChatLog,
  saveIncomingMedia,
  saveQuotedMedia,
  extractQuotedDetails,
  unwrapMessageContent,
  resolveMimeType,
  cleanupTempMedia
} from "./media-and-logs.js";
import {
  classifyDisconnect,
  writeLogoutSentinel,
  readLogoutSentinel,
  clearLogoutSentinel,
  sendOutOfBandAlert
} from "./logout-guard.js";

const CLI_ARGS = new Set(process.argv.slice(2));
const PAIR_ONLY = CLI_ARGS.has("--pair-only");
const IGNORE_SENTINEL = CLI_ARGS.has("--ignore-sentinel");

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUTH_DIR = path.resolve(ROOT_DIR, "auth_info");

const BOT_MODE = (process.env.BOT_MODE || "self").toLowerCase();
const TRIGGER_PREFIX = process.env.TRIGGER_PREFIX || "!agent";
const TRIGGER_PREFIXES = Array.from(new Set([
  TRIGGER_PREFIX.toLowerCase(),
  ...((process.env.TRIGGER_PREFIXES || "!agent,!ai").split(",").map(p => p.trim().toLowerCase()).filter(Boolean)),
  "!ai",
  "!agent"
]));
const ALLOW_MENTION_TRIGGER = process.env.ALLOW_MENTION_TRIGGER !== "false";
const ALLOW_OWNER_DM_DIRECT = process.env.ALLOW_OWNER_DM_DIRECT !== "false";
const ANALYZE_NON_OWNER = process.env.ANALYZE_NON_OWNER === "true";

// Helper to safely dispatch IPC messages to parent orchestrator
function sendIpc(type, payload = {}) {
  if (typeof process.send === "function") {
    try {
      process.send({ type, payload });
    } catch (err) {
      console.error("[whatsapp/index] IPC send failed:", err.message);
    }
  }
}

// Bounded anti-self-loop tracking for bot-sent message IDs (max 1,000)
const sentMessageIds = new Set();
const sentMessageIdsQueue = [];
function recordSentMessageId(id) {
  if (!id) return;
  if (!sentMessageIds.has(id)) {
    sentMessageIds.add(id);
    sentMessageIdsQueue.push(id);
    if (sentMessageIdsQueue.length > 1000) {
      const oldest = sentMessageIdsQueue.shift();
      if (oldest) sentMessageIds.delete(oldest);
    }
  }
}

// Bounded in-memory store for recent messages to support quoted replies, edits, and revokes (max 500)
const messageStore = new Map();
const messageStoreQueue = [];
function recordMessage(id, msg) {
  if (!id || !msg) return;
  if (!messageStore.has(id)) {
    messageStore.set(id, msg);
    messageStoreQueue.push(id);
    if (messageStoreQueue.length > 500) {
      const oldest = messageStoreQueue.shift();
      if (oldest) messageStore.delete(oldest);
    }
  }
}

// Per-chat live presence ("composing" / "recording") heartbeat manager with ref-counting
const PRESENCE_HEARTBEAT_MS = 10000;
const PRESENCE_DEFAULT_TTL_MS = 60000;
const activePresences = new Map(); // chatJid -> { presence, refCount, heartbeat, expiryTimer }

function sendPresenceSafe(jid, presence) {
  if (!sock || !jid) return;
  sock.sendPresenceUpdate(presence, jid).catch(() => {});
}

function startPresence(jid, presence = "composing", ttlMs = PRESENCE_DEFAULT_TTL_MS) {
  if (!jid || !sock) return;
  const safePresence = presence === "recording" ? "recording" : "composing";
  const safeTtl = Math.max(5000, Math.min(Number(ttlMs) || PRESENCE_DEFAULT_TTL_MS, 300000));

  let entry = activePresences.get(jid);
  if (entry) {
    entry.refCount++;
    entry.presence = safePresence;
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
  } else {
    entry = {
      presence: safePresence,
      refCount: 1,
      heartbeat: null,
      expiryTimer: null
    };
    entry.heartbeat = setInterval(() => {
      const current = activePresences.get(jid);
      if (current && sock) {
        sendPresenceSafe(jid, current.presence);
      }
    }, PRESENCE_HEARTBEAT_MS);
    if (entry.heartbeat.unref) entry.heartbeat.unref();
    activePresences.set(jid, entry);
  }

  entry.expiryTimer = setTimeout(() => {
    stopPresence(jid, true);
  }, safeTtl);
  if (entry.expiryTimer.unref) entry.expiryTimer.unref();

  sendPresenceSafe(jid, safePresence);
}

function stopPresence(jid, force = false) {
  if (!jid) return;
  const entry = activePresences.get(jid);
  if (!entry) {
    if (force) sendPresenceSafe(jid, "paused");
    return;
  }

  entry.refCount = force ? 0 : Math.max(0, entry.refCount - 1);
  if (entry.refCount === 0) {
    if (entry.heartbeat) clearInterval(entry.heartbeat);
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
    activePresences.delete(jid);
    sendPresenceSafe(jid, "paused");
  }
}

function clearAllPresences() {
  for (const [, entry] of activePresences.entries()) {
    if (entry.heartbeat) clearInterval(entry.heartbeat);
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
  }
  activePresences.clear();
}

/**
 * Resolves @phone / @lid mentions from message text and an explicit mentions array.
 */
function resolveMentionsList(text = "", mentions = []) {
  const extractedMentions = [];
  const tagRegex = /@(\d{7,16})/g;
  let match;
  while ((match = tagRegex.exec(text)) !== null) {
    const idNumber = match[1];
    if (idNumber.length >= 14) {
      extractedMentions.push(`${idNumber}@lid`);
    } else {
      extractedMentions.push(`${idNumber}@s.whatsapp.net`);
    }
  }

  const rawMentions = [...(Array.isArray(mentions) ? mentions : []), ...extractedMentions];
  const resolvedMentions = [];

  for (const m of rawMentions) {
    if (!m || typeof m !== "string") continue;
    let clean = m.trim().replace(/^@/, "");
    if (!clean.includes("@")) {
      const digits = clean.replace(/\D/g, "");
      if (digits.length >= 14) {
        clean = `${digits}@lid`;
      } else if (digits.length > 0) {
        clean = `${digits}@s.whatsapp.net`;
      }
    }
    if (clean.includes("@")) {
      resolvedMentions.push(clean);
    }
  }

  return [...new Set(resolvedMentions)];
}

// Instantiate JID / LID Resolver
const resolver = new JidResolver();

let sock = null;
let reconnectAttempts = 0;
let badSessionStreak = 0;
let isShuttingDown = false;
let pairingCodeRequested = false;

/**
 * Obtains the clean phone number for pairing code authentication.
 */
async function getPairingPhoneNumber() {
  let phone = (process.env.PAIRING_PHONE_NUMBER || "").replace(/\D/g, "");
  if (!phone && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(
        "\nEnter WhatsApp phone number with country code (e.g. 6281234567890): "
      );
      phone = answer.replace(/\D/g, "");
    } finally {
      rl.close();
    }
  }
  return phone;
}

async function startSocket() {
  if (isShuttingDown) return;
  pairingCodeRequested = false;

  // Startup Logout Sentinel Guard: refuse to reconnect if a previous fatal logout/conflict lock exists
  if (!PAIR_ONLY && !IGNORE_SENTINEL) {
    const sentinel = readLogoutSentinel();
    if (sentinel) {
      console.error("\n=======================================================");
      console.error(`[whatsapp/index] STARTUP BLOCKED BY LOGOUT SENTINEL (${sentinel.reason})`);
      console.error(`Recorded At : ${sentinel.loggedOutAt}`);
      console.error(`Summary     : ${sentinel.summary}`);
      console.error(`Recovery Cmd: ${sentinel.recoveryCommand || "node whatsapp/repair.js"}`);
      console.error("=======================================================\n");
      sendIpc("status", {
        status: "logged_out",
        reason: sentinel.reason || "logged_out",
        statusCode: sentinel.statusCode || 401
      });
      setTimeout(() => process.exit(42), 150);
      return;
    }
  }

  sendIpc("status", { status: "connecting", botMode: BOT_MODE });

  if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    markOnlineOnConnect: false
  });

  resolver.attachSocketEvents(sock);
  sock.ev.on("creds.update", saveCreds);

  // Pairing code request (if not yet registered)
  if (!state.creds?.registered) {
    setTimeout(async () => {
      if (!pairingCodeRequested && sock && !state.creds?.registered && !isShuttingDown) {
        pairingCodeRequested = true;
        const phoneNumber = await getPairingPhoneNumber();
        if (!phoneNumber) {
          console.error(
            "\n[whatsapp/index] WARNING: PAIRING_PHONE_NUMBER is not configured in .env and no TTY input available."
          );
          console.error("Set PAIRING_PHONE_NUMBER=<country_code_number> in .env to receive a pairing code.\n");
          return;
        }

        try {
          console.error(`[whatsapp/index] Requesting pairing code for +${phoneNumber}...`);
          const code = await sock.requestPairingCode(phoneNumber);
          const formattedCode = code?.match(/.{1,4}/g)?.join("-") || code;

          console.log("\n=======================================================");
          console.log(`WhatsApp Pairing Code: ${formattedCode}`);
          console.log("Instructions: Open WhatsApp -> Linked Devices -> Link with phone number");
          console.log("=======================================================\n");

          sendIpc("pairing_code", { code: formattedCode, phoneNumber });
        } catch (err) {
          console.error("[whatsapp/index] Failed to request pairing code:", err.message);
        }
      }
    }, 2500);
  }

  // Handle socket connection updates
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      reconnectAttempts = 0;
      badSessionStreak = 0;
      clearLogoutSentinel();
      if (sock?.user) {
        resolver.registerBotUser(sock.user);
      }

      console.error(
        `[whatsapp/index] Socket connected successfully. Bot Mode: ${BOT_MODE}, User: ${sock?.user?.id || "unknown"}`
      );

      sendIpc("status", {
        status: "connected",
        botMode: BOT_MODE,
        botJid: sock?.user?.id || null,
        botLid: sock?.user?.lid || null
      });

      if (PAIR_ONLY) {
        console.log("\n[whatsapp/index] Pairing successful! Flushing credentials to auth_info/...");
        isShuttingDown = true;
        setTimeout(() => {
          try {
            sock?.end();
          } catch {}
          process.exit(0);
        }, 2500);
        return;
      }
    }

    if (connection === "close") {
      clearAllPresences();
      if (isShuttingDown) return;

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      let classification = classifyDisconnect(statusCode);

      if (classification.badSession) {
        badSessionStreak++;
        if (badSessionStreak >= 3) {
          classification = {
            fatal: true,
            needsRepair: true,
            restartRequired: false,
            badSession: true,
            reason: "bad_session_repeated",
            exitCode: 42,
            summary: "Repeated badSession (500) errors (3 consecutive). Session appears corrupted; manual re-pairing required."
          };
        }
      } else {
        badSessionStreak = 0;
      }

      console.error(
        `[whatsapp/index] Socket closed. Status code: ${statusCode || "unknown"}, Reason: ${classification.reason}, Fatal: ${classification.fatal}`
      );

      if (classification.fatal) {
        // Exit Code 42 Protocol: Write persistent sentinel, send out-of-band alert, and hard stop
        const sentinelData = writeLogoutSentinel({
          statusCode: statusCode || 401,
          reason: classification.reason,
          needsRepair: classification.needsRepair,
          botMode: BOT_MODE,
          botJid: sock?.user?.id || null,
          summary: classification.summary
        });

        sendIpc("status", {
          status: "logged_out",
          reason: classification.reason,
          statusCode: statusCode || 401,
          needsRepair: classification.needsRepair
        });

        console.error("\n=======================================================");
        console.error(`[whatsapp/index] FATAL: ${classification.summary}`);
        console.error(`Recovery command: ${sentinelData?.recoveryCommand || "node whatsapp/repair.js"}`);
        console.error("=======================================================\n");

        try {
          await sendOutOfBandAlert(sentinelData || { statusCode, ...classification });
        } catch {}

        setTimeout(() => process.exit(42), 150);
        return;
      }

      if (classification.restartRequired) {
        // Standard Baileys restart required (status 515, normal right after pairing code link)
        console.error("[whatsapp/index] DisconnectReason.restartRequired (515) - Reconnecting immediately...");
        sendIpc("status", { status: "connecting", reason: "restart_required" });
        if (!isShuttingDown) {
          setImmediate(startSocket);
        }
        return;
      }

      // Transient disconnection: schedule reconnect with exponential backoff
      sendIpc("status", {
        status: "disconnected",
        reason: classification.reason,
        statusCode
      });

      if (!isShuttingDown) {
        reconnectAttempts++;
        const delayMs = Math.min(2000 * Math.pow(1.5, reconnectAttempts - 1), 30000);
        console.error(
          `[whatsapp/index] Scheduling reconnect attempt #${reconnectAttempts} in ${delayMs}ms...`
        );
        setTimeout(startSocket, delayMs);
      }
    }
  });

  // Handle inbound messages
  sock.ev.on("messages.upsert", async (m) => {
    if (!Array.isArray(m.messages)) {
      return;
    }
    // Accept 'notify' (live incoming messages) and 'append' (multi-device messages synced from owner's phone)
    if (m.type !== "notify" && m.type !== "append") {
      return;
    }

    for (const msg of m.messages) {
      try {
        if (!msg.message) continue;
        const msgId = msg.key?.id;
        const remoteJid = msg.key?.remoteJid;

        // Skip broadcast messages
        if (remoteJid === "status@broadcast") continue;

        // Drop old historical messages older than 2 minutes to prevent replay on connect/sync
        const msgTime = Number(msg.messageTimestamp) * 1000 || 0;
        if (msgTime > 0 && Date.now() - msgTime > 120000) {
          continue;
        }

        // Anti-self-loop filter: drop echoes of bot-sent messages
        if (msgId && sentMessageIds.has(msgId)) {
          continue;
        }

        // Cache message for quoted replies
        if (msgId) {
          recordMessage(msgId, msg);
        }

        // Learn JID/LID pairs from message stanzas
        resolver.learnFromMessage(msg);

        const isGroup = Boolean(remoteJid?.endsWith("@g.us"));
        const fromMe = Boolean(msg.key?.fromMe);

        // Determine sender identifier (handles Baileys self-group participant fallback)
        const senderRaw = isGroup
          ? (fromMe ? (sock?.user?.id || msg.key?.participant || remoteJid) : (msg.key?.participant || remoteJid))
          : fromMe
          ? (sock?.user?.id || remoteJid)
          : remoteJid;

        const senderResolved = await resolver.resolve(sock, senderRaw);
        const chatResolved = await resolver.resolve(sock, remoteJid);

        // Determine ownership
        let isOwner = false;
        if (BOT_MODE === "self") {
          isOwner = fromMe || resolver.isOwner(senderResolved);
        } else {
          // Dedicated mode: only non-bot owner messages count as owner
          isOwner = !fromMe && resolver.isOwner(senderResolved);
          if (fromMe) {
            // Drop bot echoes in dedicated mode
            continue;
          }
        }

        // Unwrap ephemeral / viewOnce / edited wrappers
        const messageContent = unwrapMessageContent(msg.message);

        // Ignore pure protocol, reaction, and key distribution stanzas
        if (
          !messageContent ||
          messageContent.protocolMessage ||
          messageContent.reactionMessage ||
          messageContent.senderKeyDistributionMessage
        ) {
          continue;
        }

        // Extract text content & contextInfo
        let text = "";
        let contextInfo = null;

        if (messageContent.conversation) {
          text = messageContent.conversation;
        } else if (messageContent.extendedTextMessage) {
          text = messageContent.extendedTextMessage.text || "";
          contextInfo = messageContent.extendedTextMessage.contextInfo;
        } else if (messageContent.imageMessage) {
          text = messageContent.imageMessage.caption || "";
          contextInfo = messageContent.imageMessage.contextInfo;
        } else if (messageContent.videoMessage) {
          text = messageContent.videoMessage.caption || "";
          contextInfo = messageContent.videoMessage.contextInfo;
        } else if (messageContent.documentMessage) {
          text = messageContent.documentMessage.caption || "";
          contextInfo = messageContent.documentMessage.contextInfo;
        } else if (messageContent.audioMessage) {
          contextInfo = messageContent.audioMessage.contextInfo;
        } else if (messageContent.stickerMessage) {
          contextInfo = messageContent.stickerMessage.contextInfo;
        }

        const mentionedJids = contextInfo?.mentionedJid || [];
        const quoted = extractQuotedDetails(contextInfo);

        // Save incoming media if present
        let mediaInfo = null;
        try {
          mediaInfo = await saveIncomingMedia(sock, msg);
        } catch (mediaErr) {
          console.error("[whatsapp/index] Media download failed:", mediaErr.message);
        }

        // Ignore empty messages that contain neither text nor media
        if (!text.trim() && !mediaInfo) {
          continue;
        }

        // Append to chat log
        appendChatLog({
          timestamp: Number(msg.messageTimestamp) * 1000 || Date.now(),
          id: msgId,
          chatJid: chatResolved.normalized,
          chatAlt: chatResolved.lid || chatResolved.pn,
          senderJid: senderResolved.pn || senderResolved.normalized,
          senderLid: senderResolved.lid,
          senderName: msg.pushName || null,
          fromMe,
          isGroup,
          text,
          quoted,
          mediaId: mediaInfo?.mediaId || null,
          mediaType: mediaInfo?.mediaType || null
        });

        // Trigger evaluations
        let prefixMatched = false;
        let promptText = text.trim();

        const lowerText = text.toLowerCase();
        for (const pfx of TRIGGER_PREFIXES) {
          if (lowerText.startsWith(pfx)) {
            prefixMatched = true;
            promptText = text.slice(pfx.length).trim();
            break;
          }
        }

        let mentionMatched = false;
        if (ALLOW_MENTION_TRIGGER && mentionedJids.length > 0) {
          mentionMatched = await resolver.isBotDirectlyMentioned(sock, mentionedJids, BOT_MODE);
        }

        let ownerDmMatched = false;
        // In self mode: NEVER auto-trigger on DM self-chat without prefix!
        // User explicitly wants !agent required even in self-chat.
        if (ALLOW_OWNER_DM_DIRECT && !isGroup && isOwner && BOT_MODE !== "self") {
          ownerDmMatched = true;
        }

        const triggerMatched = prefixMatched || mentionMatched || ownerDmMatched;
        const triggerType = prefixMatched
          ? "prefix"
          : mentionMatched
          ? "mention"
          : ownerDmMatched
          ? "owner_dm"
          : "none";

        const senderLabel = msg.pushName || senderResolved.pn || senderResolved.normalized;
        const chatLabel = isGroup ? `Group (${remoteJid})` : `DM (${chatResolved.normalized})`;
        const textSnippet = text ? (text.length > 70 ? `${text.slice(0, 70)}...` : text) : (mediaInfo ? `[Media: ${mediaInfo.mediaType}]` : "");

        if (triggerMatched) {
          console.log(`[WA:TRIGGER] 🎯 Trigger (${triggerType}) from "${senderLabel}" in ${chatLabel} | Text: "${textSnippet}"`);
        } else if (textSnippet.startsWith("!")) {
          // Log other ! commands so owner can see why they were skipped
          console.log(`[WA:INBOUND] ⏭️ Non-agent command "${textSnippet}" from "${senderLabel}" in ${chatLabel} -> skipped`);
        }

        // Dispatch incoming message event to parent orchestrator
        if (triggerMatched || (!isOwner && ANALYZE_NON_OWNER)) {
          // If the user replied to a media message (e.g. "!ai jadikan stiker"), download the quoted media
          let effectiveMediaInfo = mediaInfo;
          if (quoted?.hasMedia) {
            try {
              const quotedMedia = await saveQuotedMedia(sock, msg, contextInfo);
              if (quotedMedia) {
                quoted.mediaInfo = quotedMedia;
                const mediaNote = `[Quoted ${quotedMedia.mediaType}: ${quotedMedia.filePath}]`;
                quoted.text = quoted.text ? `${quoted.text} ${mediaNote}` : mediaNote;
                if (!effectiveMediaInfo) {
                  effectiveMediaInfo = { ...quotedMedia, isFromQuoted: true };
                }
              }
            } catch (quotedMediaErr) {
              console.error("[whatsapp/index] Quoted media download failed:", quotedMediaErr.message);
            }
          }

          // Immediate "AI is thinking" visual feedback via WhatsApp typing indicator
          if (triggerMatched) {
            startPresence(chatResolved.normalized || remoteJid, "composing", PRESENCE_DEFAULT_TTL_MS);
          }

          sendIpc("incoming_message", {
            id: msgId,
            key: msg.key,
            remoteJid: chatResolved.normalized,
            remoteJidAlt: chatResolved.lid || chatResolved.pn,
            chatResolved,
            senderJid: senderResolved.pn || senderResolved.normalized,
            senderLid: senderResolved.lid,
            senderName: msg.pushName || null,
            isOwner,
            isGroup,
            isMentioned: mentionMatched,
            triggerMatched,
            triggerType,
            text,
            promptText: promptText || text,
            quoted,
            mediaInfo: effectiveMediaInfo,
            timestamp: Date.now()
          });
        }
      } catch (msgErr) {
        console.error("[whatsapp/index] Error processing message stanza:", msgErr);
      }
    }
  });
}

// Listen to parent orchestrator commands via Node.js IPC
process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  const { type, payload } = msg;

  if (type === "send_message") {
    const { requestId, to, text, quoteMessageId, mentions = [] } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      const options = {};
      if (quoteMessageId && messageStore.has(quoteMessageId)) {
        options.quoted = messageStore.get(quoteMessageId);
      }

      const uniqueMentions = resolveMentionsList(text, mentions);
      const messageContent = { text };
      if (uniqueMentions.length > 0) {
        messageContent.mentions = uniqueMentions;
      }

      const sent = await sock.sendMessage(to, messageContent, options);
      if (sent?.key?.id) {
        recordSentMessageId(sent.key.id);
        recordMessage(sent.key.id, sent);
      }
      stopPresence(to);
      sendIpc("action_result", {
        requestId,
        ok: true,
        messageId: sent?.key?.id
      });
    } catch (err) {
      console.error("[whatsapp/index] send_message error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "send_media") {
    const {
      requestId,
      to,
      filePath,
      caption,
      mimetype: explicitMimetype,
      fileName: explicitFileName,
      asDocument = false,
      ptt = false,
      quoteMessageId
    } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      const fullPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(ROOT_DIR, filePath);

      if (!fs.existsSync(fullPath)) {
        throw new Error(`File not found: ${fullPath}`);
      }

      const options = {};
      if (quoteMessageId && messageStore.has(quoteMessageId)) {
        options.quoted = messageStore.get(quoteMessageId);
      }

      const buffer = fs.readFileSync(fullPath);
      const ext = path.extname(fullPath).toLowerCase();
      const resolvedMime = resolveMimeType(fullPath, explicitMimetype);
      const fileName = explicitFileName || path.basename(fullPath);
      let mediaPayload = null;

      if (asDocument) {
        mediaPayload = {
          document: buffer,
          fileName,
          caption,
          mimetype: resolvedMime
        };
      } else if (ext === ".webp") {
        // WebP in WhatsApp must be dispatched strictly as sticker
        mediaPayload = { sticker: buffer };
      } else if ([".jpg", ".jpeg", ".png"].includes(ext)) {
        mediaPayload = { image: buffer, caption, mimetype: resolvedMime };
      } else if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) {
        mediaPayload = { video: buffer, caption, mimetype: resolvedMime };
      } else if ([".mp3", ".ogg", ".opus", ".m4a", ".wav", ".aac", ".flac"].includes(ext)) {
        mediaPayload = {
          audio: buffer,
          mimetype: ptt ? "audio/ogg; codecs=opus" : resolvedMime,
          ptt: Boolean(ptt)
        };
      } else {
        mediaPayload = {
          document: buffer,
          fileName,
          caption,
          mimetype: resolvedMime
        };
      }

      const sent = await sock.sendMessage(to, mediaPayload, options);
      if (sent?.key?.id) {
        recordSentMessageId(sent.key.id);
        recordMessage(sent.key.id, sent);
      }
      stopPresence(to);
      sendIpc("action_result", {
        requestId,
        ok: true,
        messageId: sent?.key?.id,
        mimetype: resolvedMime
      });
    } catch (err) {
      console.error("[whatsapp/index] send_media error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "send_sticker") {
    const { requestId, to, filePath, quoteMessageId } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      const fullPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(ROOT_DIR, filePath);

      if (!fs.existsSync(fullPath)) {
        throw new Error(`File not found: ${fullPath}`);
      }

      const options = {};
      if (quoteMessageId && messageStore.has(quoteMessageId)) {
        options.quoted = messageStore.get(quoteMessageId);
      }

      const ext = path.extname(fullPath).toLowerCase();
      let stickerBuffer = null;

      if (ext === ".webp") {
        stickerBuffer = fs.readFileSync(fullPath);
      } else {
        // Convert image/video to 512x512 WebP sticker using ffmpeg (argument array prevents shell injection)
        const tmpSticker = path.join(ROOT_DIR, "sandbox", `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.webp`);
        try {
          execFileSync(
            "ffmpeg",
            [
              "-y",
              "-i",
              fullPath,
              "-vf",
              "scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
              "-vcodec",
              "libwebp",
              "-lossless",
              "0",
              "-compression_level",
              "4",
              "-q:v",
              "70",
              "-loop",
              "0",
              "-an",
              "-vsync",
              "0",
              tmpSticker
            ],
            { stdio: "ignore", timeout: 20000 }
          );
          if (fs.existsSync(tmpSticker)) {
            stickerBuffer = fs.readFileSync(tmpSticker);
            try {
              fs.unlinkSync(tmpSticker);
            } catch {}
          }
        } catch (convErr) {
          console.error("[whatsapp/index] ffmpeg sticker conversion failed:", convErr.message);
        }

        if (!stickerBuffer) {
          throw new Error("Failed to convert media to WhatsApp sticker via ffmpeg");
        }
      }

      const sent = await sock.sendMessage(to, { sticker: stickerBuffer }, options);
      if (sent?.key?.id) {
        recordSentMessageId(sent.key.id);
        recordMessage(sent.key.id, sent);
      }
      stopPresence(to);
      sendIpc("action_result", {
        requestId,
        ok: true,
        messageId: sent?.key?.id
      });
    } catch (err) {
      console.error("[whatsapp/index] send_sticker error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "group_info") {
    const { requestId, groupJid } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      const metadata = await sock.groupMetadata(groupJid);
      const participants = (metadata.participants || []).map((p) => {
        return {
          id: p.id,
          admin: p.admin || null
        };
      });
      sendIpc("action_result", {
        requestId,
        ok: true,
        data: {
          id: metadata.id,
          subject: metadata.subject,
          owner: metadata.owner,
          desc: metadata.desc,
          size: participants.length,
          participants
        }
      });
    } catch (err) {
      console.error("[whatsapp/index] group_info error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "send_reaction") {
    const { requestId, to, key, messageId, emoji } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      let targetKey = key;
      if (!targetKey && messageId && messageStore.has(messageId)) {
        targetKey = messageStore.get(messageId).key;
      }
      if (!targetKey) {
        targetKey = {
          remoteJid: to,
          id: messageId
        };
      }
      await sock.sendMessage(to || targetKey.remoteJid, {
        react: {
          text: emoji || "",
          key: targetKey
        }
      });
      if (["✅", "❌", "🚫", "⏱️"].includes(emoji)) {
        stopPresence(to || targetKey.remoteJid);
      }
      sendIpc("action_result", {
        requestId,
        ok: true
      });
    } catch (err) {
      console.error("[whatsapp/index] send_reaction error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "edit_message") {
    const { requestId, to, messageId, text, mentions = [], key } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      if (!text || typeof text !== "string") {
        throw new Error("Missing required field: text");
      }
      let targetKey = key;
      if (!targetKey && messageId && messageStore.has(messageId)) {
        targetKey = messageStore.get(messageId).key;
      }
      if (!targetKey && to && messageId) {
        targetKey = { remoteJid: to, id: messageId, fromMe: true };
      }
      if (!targetKey) {
        throw new Error("Cannot resolve target message key to edit");
      }

      const uniqueMentions = resolveMentionsList(text, mentions);
      const editPayload = { text, edit: targetKey };
      if (uniqueMentions.length > 0) {
        editPayload.mentions = uniqueMentions;
      }

      const edited = await sock.sendMessage(to || targetKey.remoteJid, editPayload);
      if (edited?.key?.id) {
        recordSentMessageId(edited.key.id);
      }
      sendIpc("action_result", {
        requestId,
        ok: true,
        messageId: targetKey.id
      });
    } catch (err) {
      console.error("[whatsapp/index] edit_message error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "delete_message") {
    const { requestId, to, messageId, key } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      let targetKey = key;
      if (!targetKey && messageId && messageStore.has(messageId)) {
        targetKey = messageStore.get(messageId).key;
      }
      if (!targetKey && to && messageId) {
        targetKey = { remoteJid: to, id: messageId, fromMe: true };
      }
      if (!targetKey) {
        throw new Error("Cannot resolve target message key to delete");
      }

      await sock.sendMessage(to || targetKey.remoteJid, { delete: targetKey });
      sendIpc("action_result", {
        requestId,
        ok: true,
        messageId: targetKey.id
      });
    } catch (err) {
      console.error("[whatsapp/index] delete_message error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "send_poll") {
    const { requestId, to, name, values, selectableCount = 1 } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      if (!to || !name || !Array.isArray(values) || values.length < 2) {
        throw new Error("send_poll requires 'to', 'name', and at least 2 'values'");
      }
      const cleanValues = values.map((v) => String(v).trim()).filter(Boolean).slice(0, 12);
      const safeSelectable = Math.max(1, Math.min(Number(selectableCount) || 1, cleanValues.length));

      const sent = await sock.sendMessage(to, {
        poll: {
          name: String(name).trim(),
          values: cleanValues,
          selectableCount: safeSelectable
        }
      });
      if (sent?.key?.id) {
        recordSentMessageId(sent.key.id);
        recordMessage(sent.key.id, sent);
      }
      stopPresence(to);
      sendIpc("action_result", {
        requestId,
        ok: true,
        messageId: sent?.key?.id
      });
    } catch (err) {
      console.error("[whatsapp/index] send_poll error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "set_presence") {
    const { requestId, to, presence = "composing", ttlMs = PRESENCE_DEFAULT_TTL_MS } = payload || {};
    try {
      if (!sock) {
        throw new Error("Socket not initialized");
      }
      if (!to) {
        throw new Error("Missing required field: to");
      }
      if (presence === "paused" || presence === "available" || presence === "unavailable") {
        stopPresence(to, true);
        if (presence !== "paused") {
          sendPresenceSafe(to, presence);
        }
      } else {
        startPresence(to, presence, ttlMs);
      }
      sendIpc("action_result", {
        requestId,
        ok: true,
        presence
      });
    } catch (err) {
      console.error("[whatsapp/index] set_presence error:", err.message);
      sendIpc("action_result", {
        requestId,
        ok: false,
        error: err.message
      });
    }
  }

  if (type === "shutdown") {
    console.error("[whatsapp/index] Shutdown instruction received.");
    isShuttingDown = true;
    clearAllPresences();
    try {
      if (sock) sock.end();
    } catch {
      // Ignore closing errors
    }
    process.exit(0);
  }
});

// Periodic temporary media garbage collection (every 60 minutes)
cleanupTempMedia();
const cleanupInterval = setInterval(() => {
  cleanupTempMedia();
}, 60 * 60 * 1000);
cleanupInterval.unref();

// Process error traps
process.on("uncaughtException", (err) => {
  console.error("[whatsapp/index] Uncaught Exception:", err);
  sendIpc("error", { message: err.message, stack: err.stack });
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("[whatsapp/index] Unhandled Rejection:", reason);
  sendIpc("error", {
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined
  });
  process.exit(1);
});

// Launch socket
startSocket().catch((err) => {
  console.error("[whatsapp/index] Failed to start socket:", err);
  process.exit(1);
});
