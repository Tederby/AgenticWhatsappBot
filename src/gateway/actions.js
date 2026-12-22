import fs from "node:fs";
import path from "node:path";
import {
  generateMessageIDV2,
  generateWAMessageContent,
  generateWAMessageFromContent
} from "@whiskeysockets/baileys";
import { extractDigits, normalizeJid } from "./jid-resolver.js";
import {
  convertToGifMp4Async,
  convertToStickerWebpAsync,
  convertToVoiceNoteOpusAsync,
  downloadMessageMedia,
  injectWebpStickerExif,
  resolveMimeType
} from "./media-store.js";
import {
  fetchNewsletterInfo,
  listSubscribedNewsletters,
  sendNewsletterMedia,
  tryAcceptNewsletterAdminInvite
} from "./newsletter.js";

const MAX_GROUP_STATUS_MEDIA_BYTES = 16 * 1024 * 1024; // 16 MB practical WhatsApp status media cap
const MAX_MEDIA_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MB practical WhatsApp media preview cap
const MAX_DOCUMENT_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB WhatsApp document upload cap
const MAX_STICKER_INPUT_BYTES = 32 * 1024 * 1024; // 32 MB safety limit before ffmpeg transcode
const MAX_ALBUM_ITEMS = 30; // WhatsApp album item count safety cap
const MAX_ALBUM_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MB total album payload cap

/**
 * Pure RBAC evaluator comparing sender & bot identities against WhatsApp groupMetadata.
 * Strict Separation of Duties:
 * - Only actual WhatsApp Group Admins (`admin` | `superadmin`) get `senderIsGroupAdmin: true`.
 * - Bot Owner who is NOT a group admin in a dedicated-number setup receives `senderIsGroupAdmin: false`.
 */
export function evaluateGroupRoles(metadata, { senderIds = [], botIds = [] } = {}) {
  const normSet = (arr) =>
    new Set((arr || []).map((id) => normalizeJid(id)).filter(Boolean));

  const senderSet = normSet(senderIds);
  const botSet = normSet(botIds);

  let senderRole = "member";
  let senderIsMember = false;
  let botRole = "member";
  const superadminIds = [];

  for (const p of metadata?.participants || []) {
    const pIds = [p.id, p.phoneNumber, p.lid]
      .map((id) => normalizeJid(id))
      .filter(Boolean);
    const role = p.admin === "superadmin" ? "superadmin" : p.admin === "admin" ? "admin" : "member";

    if (role === "superadmin") {
      for (const id of pIds) superadminIds.push(id);
    }

    if (pIds.some((id) => senderSet.has(id))) {
      senderRole = role;
      senderIsMember = true;
    }
    if (pIds.some((id) => botSet.has(id))) {
      botRole = role;
    }
  }

  return {
    groupJid: metadata?.id || null,
    subject: metadata?.subject || null,
    senderRole,
    senderIsMember,
    senderIsGroupAdmin: senderRole === "admin" || senderRole === "superadmin",
    botRole,
    botIsGroupAdmin: botRole === "admin" || botRole === "superadmin",
    isAnnouncementOnly: Boolean(metadata?.announce),
    isCommunity: Boolean(metadata?.isCommunity),
    isCommunityAnnounce: Boolean(metadata?.isCommunityAnnounce),
    linkedParent: metadata?.linkedParent || null,
    superadminIds: [...new Set(superadminIds)]
  };
}

function resolveBareIdentifier(digits, resolver = null) {
  if (!digits) return null;
  const pnCandidate = `${digits}@s.whatsapp.net`;
  const lidCandidate = `${digits}@lid`;

  if (resolver) {
    const isKnownLid =
      resolver.lidToPn?.has(lidCandidate) ||
      resolver.ownerLids?.has(lidCandidate) ||
      resolver.botLids?.has(lidCandidate);
    if (isKnownLid) return lidCandidate;

    const isKnownPn =
      resolver.pnToLid?.has(pnCandidate) ||
      resolver.ownerPns?.has(pnCandidate) ||
      resolver.botPns?.has(pnCandidate);
    if (isKnownPn) return pnCandidate;
  }

  // Fallback when unknown to resolver:
  // Indonesian 14-digit mobile numbers (628 + 11 digits) are PNs, not LIDs.
  if (digits.length >= 14 && !/^628\d{11,12}$/.test(digits)) {
    return lidCandidate;
  }
  return pnCandidate;
}

function normalizeTargetJid(raw, resolver = null) {
  if (!raw || typeof raw !== "string") return null;
  let clean = raw.trim().replace(/^@/, "");
  if (!clean) return null;
  if (!clean.includes("@")) {
    const digits = clean.replace(/\D/g, "");
    if (!digits) return null;
    clean = resolveBareIdentifier(digits, resolver);
  }
  return normalizeJid(clean) || clean;
}

function buildVcard({ fullName, phone, organization = "" }) {
  const digits = String(phone || "").replace(/\D/g, "");
  const safeName = String(fullName || digits || "Contact").replace(/[\r\n;]/g, " ").trim();
  const safeOrg = String(organization || "").replace(/[\r\n;]/g, " ").trim();
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${safeName}`,
    ...(safeOrg ? [`ORG:${safeOrg};`] : []),
    `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
    "END:VCARD"
  ];
  return lines.join("\n");
}

/**
 * Splits long WhatsApp messages cleanly along paragraph or line boundaries
 * without cutting mid-word or breaking markdown code fences abruptly.
 */
export function splitLongMessage(text, maxLen = 3800) {
  const str = String(text || "").trim();
  if (str.length <= maxLen) return str ? [str] : [];

  const chunks = [];
  let remaining = str;

  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf("\n\n", maxLen);
    if (cut < Math.floor(maxLen * 0.4)) {
      cut = remaining.lastIndexOf("\n", maxLen);
    }
    if (cut < Math.floor(maxLen * 0.4)) {
      cut = remaining.lastIndexOf(" ", maxLen);
    }
    if (cut <= 0) {
      cut = maxLen;
    }

    let part = remaining.slice(0, cut).trimEnd();
    remaining = remaining.slice(cut).trimStart();

    // Balance unclosed fenced code blocks across chunks
    const fenceCount = (part.match(/```/g) || []).length;
    if (fenceCount % 2 === 1) {
      part += "\n```";
      remaining = "```\n" + remaining;
    }
    chunks.push(part);
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Resolves @phone / @lid mentions from message text and an explicit mentions array.
 * Explicit full JIDs in `mentions` ALWAYS take precedence over regex guessing so
 * 14-digit phone numbers (e.g. 62881010345744@s.whatsapp.net) and 12-13 digit LIDs
 * never get corrupted with duplicate/conflicting JID domains.
 */
export function resolveMentionsList(text = "", mentions = [], resolver = null) {
  const resolved = [];
  const seenJids = new Set();
  const resolvedBareDigits = new Set();

  const addResolved = (jid) => {
    if (!jid || !jid.includes("@")) return;
    const norm = normalizeJid(jid) || jid;
    const bare = extractDigits(norm);
    if (bare) resolvedBareDigits.add(bare);
    if (!seenJids.has(norm)) {
      seenJids.add(norm);
      resolved.push(norm);
    }
  };

  // 1. Honor explicit mentions first (preserving exact @s.whatsapp.net vs @lid domain)
  for (const m of Array.isArray(mentions) ? mentions : []) {
    if (!m || typeof m !== "string") continue;
    const clean = m.trim().replace(/^@/, "");
    if (!clean) continue;
    if (clean.includes("@")) {
      addResolved(clean);
    } else {
      const digits = clean.replace(/\D/g, "");
      if (digits) addResolved(resolveBareIdentifier(digits, resolver));
    }
  }

  // 2. Extract remaining @digits tokens from text only if not already explicitly resolved
  const tagRegex = /@(\d{7,16})/g;
  let match;
  while ((match = tagRegex.exec(String(text || ""))) !== null) {
    const idNumber = match[1];
    if (resolvedBareDigits.has(idNumber)) continue;
    addResolved(resolveBareIdentifier(idNumber, resolver));
  }

  return resolved;
}

export const DEFAULT_RETRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Rebuilds a WhatsApp text protobuf payload after an in-place edit while preserving
 * reply/quote metadata (`extendedTextMessage.contextInfo`) and `messageContextInfo` (`messageSecret`).
 */
export function buildUpdatedTextProtoMessage(existingProtoMsg, text, uniqueMentions = []) {
  const newText = String(text ?? "");
  const prev = existingProtoMsg && typeof existingProtoMsg === "object" ? existingProtoMsg : null;
  const prevExt =
    prev?.extendedTextMessage && typeof prev.extendedTextMessage === "object"
      ? prev.extendedTextMessage
      : null;
  const prevCtx =
    prevExt?.contextInfo && typeof prevExt.contextInfo === "object"
      ? { ...prevExt.contextInfo }
      : null;

  let nextCtx = prevCtx;
  if (Array.isArray(uniqueMentions) && uniqueMentions.length > 0) {
    nextCtx = { ...(nextCtx || {}), mentionedJid: uniqueMentions };
  } else if (nextCtx && "mentionedJid" in nextCtx) {
    delete nextCtx.mentionedJid;
    if (Object.keys(nextCtx).length === 0) nextCtx = null;
  }

  const base = {};
  if (prev?.messageContextInfo && typeof prev.messageContextInfo === "object") {
    base.messageContextInfo = { ...prev.messageContextInfo };
  }

  if (nextCtx) {
    return {
      ...base,
      extendedTextMessage: {
        ...(prevExt || {}),
        text: newText,
        contextInfo: nextCtx
      }
    };
  }

  return {
    ...base,
    conversation: newText
  };
}

/**
 * Resolves an outbound message payload for Baileys Signal retry receipts (`getMessage`).
 * Guards against:
 * - re-transmitting non-bot (`fromMe: false`) messages,
 * - re-transmitting stale historical messages older than `maxAgeMs` (default 24h),
 * - re-transmitting pre-edit placeholder text if `rawMsg` ever lagged behind `row.text`.
 */
export function resolveRetryMessage({
  key,
  messageStore,
  db,
  maxAgeMs = DEFAULT_RETRY_MAX_AGE_MS,
  now = Date.now()
} = {}) {
  const id = key?.id;
  if (!id) return undefined;

  const cached = messageStore?.get(id);
  if (cached?.message) {
    if (cached.key?.fromMe === false) return undefined;
    const rawCachedTs = Number(cached.timestamp || 0);
    const rawMsgTs = Number(cached.messageTimestamp || 0);
    const cachedTs =
      rawCachedTs > 0
        ? rawCachedTs
        : rawMsgTs > 0
        ? rawMsgTs < 1e12
          ? rawMsgTs * 1000
          : rawMsgTs
        : 0;
    if (cachedTs > 0 && maxAgeMs > 0 && now - cachedTs > maxAgeMs) {
      return undefined;
    }
    return cached.message;
  }

  const row = db?.getMessageById(id);
  if (!row?.rawMsg) return undefined;
  if (!row.fromMe) return undefined;
  if (row.timestamp && maxAgeMs > 0 && now - Number(row.timestamp) > maxAgeMs) {
    return undefined;
  }

  const raw = row.rawMsg;
  const rawText =
    typeof raw?.conversation === "string"
      ? raw.conversation
      : typeof raw?.extendedTextMessage?.text === "string"
      ? raw.extendedTextMessage.text
      : null;
  if (rawText !== null && row.text && rawText !== row.text) {
    const existingMentions = Array.isArray(raw?.extendedTextMessage?.contextInfo?.mentionedJid)
      ? raw.extendedTextMessage.contextInfo.mentionedJid
      : [];
    return buildUpdatedTextProtoMessage(raw, row.text, existingMentions);
  }

  return raw;
}

/**
 * Creates the Baileys RPC action dispatcher invoked by wa-gateway's IPC server.
 */
export function createGatewayActions({
  getSock,
  getState,
  db,
  resolver,
  presenceManager,
  config,
  messageStore,
  recordSentMessageId,
  recordMessage,
  logger = console
}) {
  function requireSock() {
    const sock = getSock();
    if (!sock) throw new Error("WhatsApp socket is not connected");
    return sock;
  }

  // Lightweight 60s cache for groupMetadata so every group turn can know admin status cheaply
  const GROUP_META_TTL_MS = 60000;
  const groupMetadataCache = new Map(); // groupJid -> { metadata, fetchedAt }

  async function getGroupMetadataCached(sock, groupJid, forceRefresh = false) {
    const cached = groupMetadataCache.get(groupJid);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < GROUP_META_TTL_MS) {
      return cached.metadata;
    }
    const metadata = await sock.groupMetadata(groupJid);
    groupMetadataCache.set(groupJid, { metadata, fetchedAt: Date.now() });
    return metadata;
  }

  async function expandIdentityIds(sock, rawIds = []) {
    const out = new Set();
    for (const raw of rawIds) {
      if (!raw) continue;
      const norm = normalizeJid(raw);
      if (norm) out.add(norm);
      if (resolver) {
        const r = await resolver.resolve(sock, raw);
        if (r?.normalized) out.add(r.normalized);
        if (r?.pn) out.add(r.pn);
        if (r?.lid) out.add(r.lid);
      }
    }
    return [...out];
  }

  function resolveMessageForQuote(quoteMessageId) {
    if (!quoteMessageId) return null;
    if (messageStore.has(quoteMessageId)) return messageStore.get(quoteMessageId);
    const dbRow = db?.getMessageById(quoteMessageId);
    if (dbRow?.rawKey && dbRow?.rawMsg) {
      return { key: dbRow.rawKey, message: dbRow.rawMsg };
    }
    return null;
  }

  function resolveTargetKey(to, messageId, explicitKey = null, defaultFromMe = false) {
    if (explicitKey) return explicitKey;
    if (messageId && messageStore.has(messageId)) {
      return messageStore.get(messageId).key;
    }
    if (messageId) {
      const dbRow = db?.getMessageById(messageId);
      if (dbRow?.rawKey) return dbRow.rawKey;
    }
    if (to && messageId) {
      return { remoteJid: to, id: messageId, fromMe: defaultFromMe };
    }
    return null;
  }

  function indexOutboundMessage(sock, {
    sent,
    to,
    text = "",
    mediaType = null,
    mediaMimetype = null,
    mediaFilename = null,
    mediaPath = null,
    mediaSize = null
  }) {
    const id = sent?.key?.id;
    if (!db || !id || !to) return;
    try {
      const normChat = normalizeJid(to) || to;
      const botSender = normalizeJid(sock?.user?.id) || sock?.user?.id || null;
      const botLid = normalizeJid(sock?.user?.lid) || null;
      db.insertMessage({
        id,
        chatJid: normChat,
        senderJid: botSender,
        senderLid: botLid,
        senderName: "Bot",
        fromMe: true,
        isGroup: normChat.endsWith("@g.us"),
        text: String(text || ""),
        mediaType,
        mediaMimetype,
        mediaPath,
        mediaFilename,
        mediaSize,
        rawKey: sent.key || null,
        rawMsg: sent.message || null,
        timestamp: Date.now()
      });
    } catch {}
  }

  return async function handleRpc(method, params = {}) {
    switch (method) {
      case "status": {
        return getState();
      }

      case "send_message": {
        const sock = requireSock();
        const { to, text, quoteMessageId, mentions = [], ephemeral = false } = params;
        if (!to || !text) throw new Error("Missing required fields: to, text");

        const chunks = splitLongMessage(text, 3800);
        const sentIds = [];

        for (let i = 0; i < chunks.length; i++) {
          const chunkText = chunks[i];
          const options = {};
          if (i === 0 && quoteMessageId) {
            const quoted = resolveMessageForQuote(quoteMessageId);
            if (quoted) options.quoted = quoted;
          }
          const chunkExplicitMentions =
            i === 0
              ? mentions
              : (Array.isArray(mentions) ? mentions : []).filter((m) => {
                  const bare = extractDigits(String(m || ""));
                  return bare && chunkText.includes(`@${bare}`);
                });
          const uniqueMentions = resolveMentionsList(chunkText, chunkExplicitMentions, resolver);
          const content = { text: chunkText };
          if (uniqueMentions.length > 0) content.mentions = uniqueMentions;

          const sent = await sock.sendMessage(to, content, options);
          if (sent?.key?.id) {
            recordSentMessageId(sent.key.id);
            recordMessage(sent.key.id, sent);
            sentIds.push(sent.key.id);
            if (!ephemeral) {
              indexOutboundMessage(sock, { sent, to, text: chunkText });
            }
          }
        }

        return {
          ok: true,
          messageId: sentIds[sentIds.length - 1] || null,
          messageIds: sentIds
        };
      }

      case "send_media": {
        const sock = requireSock();
        const {
          to,
          filePath,
          caption,
          mimetype: explicitMimetype,
          fileName: explicitFileName,
          asDocument = false,
          ptt = false,
          gifPlayback,
          quoteMessageId
        } = params;
        if (!to || !filePath) throw new Error("Missing required fields: to, filePath");

        const fullPath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(config.rootDir, filePath);
        if (!fs.existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) throw new Error(`Path is not a file: ${fullPath}`);
        if (stat.size === 0) throw new Error(`File is empty (0 bytes): ${path.basename(fullPath)}`);

        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }

        const ext = path.extname(fullPath).toLowerCase();
        const resolvedMime = resolveMimeType(fullPath, explicitMimetype);
        const fileName = explicitFileName || path.basename(fullPath);
        const isGifInput = ext === ".gif" || resolvedMime === "image/gif";
        const isVideoInput =
          [".mp4", ".mov", ".webm", ".mkv", ".avi"].includes(ext) ||
          resolvedMime.startsWith("video/");
        const isMp4Input = ext === ".mp4" || resolvedMime === "video/mp4";
        const wantsGifPlayback =
          !asDocument && (gifPlayback === true || (gifPlayback !== false && isGifInput));

        const isMediaPreview =
          !asDocument &&
          (ext === ".webp" ||
            [".jpg", ".jpeg", ".png", ".gif", ".mp4", ".mov", ".webm", ".mkv", ".avi", ".mp3", ".ogg", ".opus", ".m4a", ".wav", ".aac", ".flac"].includes(ext) ||
            resolvedMime.startsWith("image/") ||
            resolvedMime.startsWith("video/") ||
            resolvedMime.startsWith("audio/"));

        const maxBytes = isMediaPreview ? MAX_MEDIA_UPLOAD_BYTES : MAX_DOCUMENT_UPLOAD_BYTES;
        if (stat.size > maxBytes) {
          const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
          const limitMb = Math.round(maxBytes / (1024 * 1024));
          const hint = isMediaPreview
            ? "Kompres terlebih dahulu (mis. via ffmpeg) atau kirim dengan asDocument: true jika <= 100 MB."
            : "Kompres atau pecah file agar ukurannya <= 100 MB.";
          throw new Error(`File '${fileName}' terlalu besar (${sizeMb} MB, batas ${limitMb} MB). ${hint}`);
        }

        let buffer;
        let mediaPayload;
        let actualMime = resolvedMime;

        if (asDocument) {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { document: buffer, fileName, caption, mimetype: resolvedMime };
        } else if (wantsGifPlayback) {
          if (!isGifInput && !isVideoInput) {
            throw new Error(
              `gifPlayback hanya didukung untuk file video (.mp4/.mov/.webm/.mkv) atau animasi .gif (diterima: ${resolvedMime}).`
            );
          }
          if (isMp4Input && !isGifInput) {
            buffer = fs.readFileSync(fullPath);
          } else {
            buffer = await convertToGifMp4Async(fullPath, config.tempMediaDir);
          }
          actualMime = "video/mp4";
          mediaPayload = {
            video: buffer,
            caption,
            mimetype: actualMime,
            gifPlayback: true
          };
        } else if (ext === ".webp") {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { sticker: buffer };
        } else if ([".jpg", ".jpeg", ".png", ".gif"].includes(ext) || resolvedMime.startsWith("image/")) {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { image: buffer, caption, mimetype: resolvedMime };
        } else if (isVideoInput) {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { video: buffer, caption, mimetype: resolvedMime };
        } else if (
          [".mp3", ".ogg", ".opus", ".m4a", ".wav", ".aac", ".flac"].includes(ext) ||
          resolvedMime.startsWith("audio/")
        ) {
          if (ptt && ![".ogg", ".opus"].includes(ext)) {
            buffer = await convertToVoiceNoteOpusAsync(fullPath, config.tempMediaDir);
          } else {
            buffer = fs.readFileSync(fullPath);
          }
          actualMime = ptt ? "audio/ogg; codecs=opus" : resolvedMime;
          mediaPayload = {
            audio: buffer,
            mimetype: actualMime,
            ptt: Boolean(ptt)
          };
        } else {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { document: buffer, fileName, caption, mimetype: resolvedMime };
        }

        const isNewsletterTarget = String(to).trim().toLowerCase().endsWith("@newsletter");
        if (isNewsletterTarget) {
          const mediaKind = mediaPayload.document
            ? "document"
            : mediaPayload.video
            ? "video"
            : mediaPayload.audio
            ? "audio"
            : mediaPayload.image || mediaPayload.sticker
            ? "image"
            : "document";
          const nlRes = await sendNewsletterMedia(sock, {
            to,
            filePath: fullPath,
            buffer,
            caption,
            mimetype: actualMime,
            fileName,
            mediaKind,
            gifPlayback: Boolean(mediaPayload.gifPlayback)
          });
          const sent = nlRes.sent;
          if (sent?.key?.id) {
            recordSentMessageId(sent.key.id);
            recordMessage(sent.key.id, sent);
            indexOutboundMessage(sock, {
              sent,
              to,
              text: caption || "",
              mediaType: mediaKind,
              mediaMimetype: actualMime,
              mediaFilename: fileName,
              mediaSize: buffer?.length ?? stat.size
            });
          }
          return {
            ok: true,
            messageId: sent?.key?.id || null,
            mimetype: actualMime,
            ...(mediaPayload.gifPlayback ? { gifPlayback: true } : {}),
            newsletterMethod: nlRes.method
          };
        }

        const sent = await sock.sendMessage(to, mediaPayload, options);
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
          const sentType = mediaPayload.document
            ? "document"
            : mediaPayload.sticker
            ? "sticker"
            : mediaPayload.image
            ? "image"
            : mediaPayload.video
            ? "video"
            : "audio";
          indexOutboundMessage(sock, {
            sent,
            to,
            text: caption || "",
            mediaType: sentType,
            mediaMimetype: actualMime,
            mediaFilename: fileName,
            mediaSize: buffer?.length ?? null
          });
        }

        return {
          ok: true,
          messageId: sent?.key?.id || null,
          mimetype: actualMime,
          ...(mediaPayload.gifPlayback ? { gifPlayback: true } : {})
        };
      }

      case "send_album": {
        const sock = requireSock();
        const { to, items, caption, quoteMessageId } = params;
        if (!to || !Array.isArray(items)) {
          throw new Error("Missing required fields: to, items");
        }
        if (items.length < 2 || items.length > MAX_ALBUM_ITEMS) {
          throw new Error(
            `Album harus berisi 2-${MAX_ALBUM_ITEMS} file gambar/video (diterima: ${items.length}).`
          );
        }

        const prepared = [];
        let totalBytes = 0;
        let expectedImageCount = 0;
        let expectedVideoCount = 0;

        for (let idx = 0; idx < items.length; idx++) {
          const rawItem = typeof items[idx] === "string" ? { filePath: items[idx] } : items[idx];
          if (!rawItem || typeof rawItem !== "object" || !rawItem.filePath) {
            throw new Error(`Album item #${idx + 1} wajib memiliki filePath.`);
          }

          const fullPath = path.isAbsolute(rawItem.filePath)
            ? rawItem.filePath
            : path.resolve(config.rootDir, rawItem.filePath);
          if (!fs.existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) throw new Error(`Path is not a file: ${fullPath}`);
          if (stat.size === 0) throw new Error(`File is empty (0 bytes): ${path.basename(fullPath)}`);

          const fileName = path.basename(fullPath);
          if (stat.size > MAX_MEDIA_UPLOAD_BYTES) {
            const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
            const limitMb = Math.round(MAX_MEDIA_UPLOAD_BYTES / (1024 * 1024));
            throw new Error(
              `File '${fileName}' terlalu besar (${sizeMb} MB, batas ${limitMb} MB per media album). Kompres terlebih dahulu.`
            );
          }

          totalBytes += stat.size;
          if (totalBytes > MAX_ALBUM_TOTAL_BYTES) {
            const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
            const limitMb = Math.round(MAX_ALBUM_TOTAL_BYTES / (1024 * 1024));
            throw new Error(
              `Total ukuran album melebihi batas (${totalMb} MB > ${limitMb} MB). Kurangi jumlah atau kompres media.`
            );
          }

          const ext = path.extname(fullPath).toLowerCase();
          const resolvedMime = resolveMimeType(fullPath, rawItem.mimetype);
          const isImage =
            ext !== ".webp" &&
            ([".jpg", ".jpeg", ".png", ".gif"].includes(ext) ||
              (resolvedMime.startsWith("image/") && resolvedMime !== "image/webp"));
          const isVideo =
            [".mp4", ".mov", ".webm", ".mkv"].includes(ext) ||
            resolvedMime.startsWith("video/");

          if (!isImage && !isVideo) {
            throw new Error(
              `File '${fileName}' bukan gambar/video yang didukung untuk album (mime: ${resolvedMime}).`
            );
          }

          if (isVideo) expectedVideoCount += 1;
          else expectedImageCount += 1;

          prepared.push({
            fullPath,
            fileName,
            resolvedMime,
            isVideo,
            caption: rawItem.caption !== undefined ? rawItem.caption : idx === 0 ? caption : undefined
          });
        }

        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }

        const parentSent = await sock.sendMessage(
          to,
          {
            album: {
              expectedImageCount,
              expectedVideoCount
            }
          },
          options
        );

        if (!parentSent?.key?.id) {
          throw new Error("Failed to send parent album message (missing message key)");
        }
        recordSentMessageId(parentSent.key.id);
        recordMessage(parentSent.key.id, parentSent);

        const messageIds = [parentSent.key.id];
        const itemMessageIds = [];

        for (const item of prepared) {
          const buffer = fs.readFileSync(item.fullPath);
          const mediaPayload = item.isVideo
            ? {
                video: buffer,
                caption: item.caption,
                mimetype: item.resolvedMime,
                albumParentKey: parentSent.key
              }
            : {
                image: buffer,
                caption: item.caption,
                mimetype: item.resolvedMime,
                albumParentKey: parentSent.key
              };

          const childSent = await sock.sendMessage(to, mediaPayload);
          if (childSent?.key?.id) {
            recordSentMessageId(childSent.key.id);
            recordMessage(childSent.key.id, childSent);
            messageIds.push(childSent.key.id);
            itemMessageIds.push(childSent.key.id);
            indexOutboundMessage(sock, {
              sent: childSent,
              to,
              text: item.caption || "",
              mediaType: item.isVideo ? "video" : "image",
              mediaMimetype: item.resolvedMime,
              mediaFilename: item.fileName,
              mediaSize: buffer.length
            });
          }
        }

        return {
          ok: true,
          albumMessageId: parentSent.key.id,
          messageId: parentSent.key.id,
          itemMessageIds,
          messageIds,
          expectedImageCount,
          expectedVideoCount,
          sentCount: itemMessageIds.length
        };
      }

      case "send_sticker": {
        const sock = requireSock();
        const { to, filePath, quoteMessageId, packName, author, emojis } = params;
        if (!to || !filePath) throw new Error("Missing required fields: to, filePath");

        const fullPath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(config.rootDir, filePath);
        if (!fs.existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) throw new Error(`Path is not a file: ${fullPath}`);
        if (stat.size === 0) throw new Error(`Sticker input file is empty (0 bytes): ${path.basename(fullPath)}`);
        if (stat.size > MAX_STICKER_INPUT_BYTES) {
          const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
          throw new Error(`Input stiker terlalu besar (${sizeMb} MB, batas 32 MB). Kompres atau potong durasi video terlebih dahulu.`);
        }

        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }

        const ext = path.extname(fullPath).toLowerCase();
        const rawStickerBuffer =
          ext === ".webp"
            ? fs.readFileSync(fullPath)
            : await convertToStickerWebpAsync(fullPath, config.tempMediaDir);

        const resolvedPack = packName || config.defaultStickerPack || "AgenticBot";
        const resolvedAuthor = author || config.defaultStickerAuthor || "agy";
        const stickerBuffer = injectWebpStickerExif(rawStickerBuffer, {
          packName: resolvedPack,
          author: resolvedAuthor,
          emojis
        });

        const sent = await sock.sendMessage(to, { sticker: stickerBuffer }, options);
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
          indexOutboundMessage(sock, {
            sent,
            to,
            text: `[Sticker: ${resolvedPack} / ${resolvedAuthor}]`,
            mediaType: "sticker",
            mediaMimetype: "image/webp",
            mediaSize: stickerBuffer?.length ?? null
          });
        }
        return {
          ok: true,
          messageId: sent?.key?.id || null,
          packName: resolvedPack,
          author: resolvedAuthor
        };
      }

      case "edit_message": {
        const sock = requireSock();
        const { to, messageId, text, mentions = [], key, promoteToIndexed = false, requireFromMe = false } = params;
        if (!to || !messageId || !text) throw new Error("Missing required fields: to, messageId, text");

        const targetKey = resolveTargetKey(to, messageId, key, true);
        if (!targetKey) throw new Error("Cannot resolve message key to edit");
        if (requireFromMe && targetKey.fromMe !== true) {
          throw new Error("Security Violation: Only bot-authored messages (fromMe=true) can be edited.");
        }

        const uniqueMentions = resolveMentionsList(text, mentions, resolver);
        const editPayload = { text, edit: targetKey };
        if (uniqueMentions.length > 0) editPayload.mentions = uniqueMentions;

        const edited = await sock.sendMessage(to || targetKey.remoteJid, editPayload);
        if (edited?.key?.id) {
          recordSentMessageId(edited.key.id);
          recordMessage(edited.key.id, edited);
        }

        // Keep cached, Baileys retry-manager, and indexed rawMsg in sync with edited text
        // while preserving quote contextInfo and messageSecret so Signal retries never
        // re-transmit stale pre-edit placeholders (e.g. "🧠 *Sedang berpikir...*").
        const cached = targetKey.id ? messageStore.get(targetKey.id) : null;
        const existingProtoMsg =
          cached?.message || (targetKey.id ? db?.getMessageById(targetKey.id)?.rawMsg : null) || null;
        const updatedProtoMsg = buildUpdatedTextProtoMessage(existingProtoMsg, text, uniqueMentions);
        const updatedRecord = {
          ...(cached || { key: targetKey }),
          key: cached?.key || targetKey,
          message: updatedProtoMsg
        };
        if (targetKey.id && cached) {
          recordMessage(targetKey.id, updatedRecord);
        }
        if (targetKey.id && sock?.messageRetryManager?.addRecentMessage) {
          const retryTargetJid = targetKey.remoteJid || to;
          if (retryTargetJid) {
            sock.messageRetryManager.addRecentMessage(retryTargetJid, targetKey.id, updatedProtoMsg);
          }
          if (to && to !== retryTargetJid) {
            sock.messageRetryManager.addRecentMessage(to, targetKey.id, updatedProtoMsg);
          }
        }

        if (db && targetKey.id) {
          const updated = db.updateMessageText(targetKey.id, text, updatedProtoMsg);
          if (!updated && promoteToIndexed) {
            indexOutboundMessage(sock, {
              sent: updatedRecord,
              to: to || targetKey.remoteJid,
              text
            });
          }
        }
        return { ok: true, messageId: targetKey.id };
      }

      case "delete_message": {
        const sock = requireSock();
        const { to, messageId, key, requireFromMe = false } = params;
        if (!to || !messageId) throw new Error("Missing required fields: to, messageId");

        const targetKey = resolveTargetKey(to, messageId, key, true);
        if (!targetKey) throw new Error("Cannot resolve message key to delete");
        if (requireFromMe && targetKey.fromMe !== true) {
          throw new Error(
            "Security Violation: wa_delete_message hanya boleh menghapus pesan milik bot sendiri. Gunakan wa_group_admin(delete_member_message) untuk moderasi pesan member."
          );
        }

        const deleted = await sock.sendMessage(to || targetKey.remoteJid, { delete: targetKey });
        if (deleted?.key?.id) {
          recordSentMessageId(deleted.key.id);
          recordMessage(deleted.key.id, deleted);
        }
        if (targetKey.id) {
          messageStore.delete(targetKey.id);
          sock?.messageRetryManager?.removeRecentMessage?.(targetKey.id);
        }
        db?.deleteMessageById(targetKey.id);
        return { ok: true, messageId: targetKey.id };
      }

      case "mark_read": {
        const sock = requireSock();
        const { to, messageId, key } = params;
        const targetKey = resolveTargetKey(to, messageId, key, false);
        if (!targetKey) return { ok: false, reason: "missing_key" };
        if (targetKey.fromMe) return { ok: true, skipped: true };
        if (typeof sock.readMessages === "function") {
          await sock.readMessages([targetKey]);
        }
        return { ok: true, messageId: targetKey.id };
      }

      case "send_poll": {
        const sock = requireSock();
        const { to, name, values, selectableCount = 1 } = params;
        if (!to || !name || !Array.isArray(values) || values.length < 2) {
          throw new Error("send_poll requires to, name, and at least 2 values");
        }
        const cleanValues = values.map((v) => String(v).trim()).filter(Boolean).slice(0, 12);
        const safeSelectable = Math.max(1, Math.min(Number(selectableCount) || 1, cleanValues.length));

        const sent = await sock.sendMessage(to, {
          poll: { name: String(name).trim(), values: cleanValues, selectableCount: safeSelectable }
        });
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
          indexOutboundMessage(sock, {
            sent,
            to,
            text: `[Poll] ${String(name).trim()} (${cleanValues.join(" | ")})`
          });
        }
        return { ok: true, messageId: sent?.key?.id || null };
      }

      case "send_reaction": {
        const sock = requireSock();
        const { to, messageId, emoji, key } = params;
        const targetKey = resolveTargetKey(to, messageId, key, false);
        if (!targetKey) throw new Error("Missing target key/messageId for reaction");

        await sock.sendMessage(to || targetKey.remoteJid, {
          react: { text: emoji || "", key: targetKey }
        });
        return { ok: true };
      }

      case "set_presence": {
        const { to, presence = "composing", turnId = "default", ttlMs } = params;
        if (!to) throw new Error("Missing required field: to");

        if (presence === "paused" || presence === "available" || presence === "unavailable") {
          presenceManager.release(to, turnId === "*" ? null : turnId);
        } else {
          presenceManager.acquire(to, turnId, presence, ttlMs);
        }
        return { ok: true, presence };
      }

      case "list_groups": {
        const sock = requireSock();
        if (typeof sock.groupFetchAllParticipating !== "function") {
          return { ok: true, data: { groups: [] } };
        }
        const participating = (await sock.groupFetchAllParticipating()) || {};
        const botIds = new Set(await expandIdentityIds(sock, [sock.user?.id, sock.user?.lid]));
        const groups = [];
        for (const meta of Object.values(participating)) {
          if (!meta?.id) continue;
          const participants = Array.isArray(meta.participants) ? meta.participants : [];
          const botIsAdmin = participants.some((p) => {
            const pIds = [p.id, p.phoneNumber, p.lid].map((x) => normalizeJid(x)).filter(Boolean);
            const isAdmin = p.admin === "admin" || p.admin === "superadmin";
            return isAdmin && pIds.some((id) => botIds.has(id));
          });
          groupMetadataCache.set(meta.id, { metadata: meta, fetchedAt: Date.now() });
          db?.upsertChat({
            chatJid: meta.id,
            isGroup: true,
            name: meta.subject || null,
            participantCount: participants.length,
            botIsAdmin
          });
          groups.push({
            chatJid: meta.id,
            subject: meta.subject || "",
            size: participants.length,
            botIsAdmin,
            isAnnouncementOnly: Boolean(meta.announce),
            isCommunity: Boolean(meta.isCommunity),
            linkedParent: meta.linkedParent || null
          });
        }
        return { ok: true, data: { count: groups.length, groups } };
      }

      case "group_info": {
        const sock = requireSock();
        const { groupJid } = params;
        if (!groupJid) throw new Error("Missing required field: groupJid");

        const metadata = await sock.groupMetadata(groupJid);
        groupMetadataCache.set(groupJid, { metadata, fetchedAt: Date.now() });
        const participants = [];
        const botIds = new Set(await expandIdentityIds(sock, [sock.user?.id, sock.user?.lid]));
        let botIsAdmin = false;
        for (const p of metadata.participants || []) {
          if (resolver) {
            if (p.id && p.phoneNumber) resolver.learnPair(p.id, p.phoneNumber);
            if (p.id && p.lid) resolver.learnPair(p.id, p.lid);
          }
          const resolved = resolver ? await resolver.resolve(sock, p.id) : null;
          const pIds = [p.id, p.phoneNumber, p.lid, resolved?.pn, resolved?.lid]
            .map((x) => normalizeJid(x))
            .filter(Boolean);
          if ((p.admin === "admin" || p.admin === "superadmin") && pIds.some((id) => botIds.has(id))) {
            botIsAdmin = true;
          }
          participants.push({
            id: p.id,
            pn: resolved?.pn || p.phoneNumber || null,
            lid: resolved?.lid || p.lid || null,
            admin: p.admin || null
          });
        }
        db?.upsertChat({
          chatJid: metadata.id || groupJid,
          isGroup: true,
          name: metadata.subject || null,
          participantCount: participants.length,
          botIsAdmin
        });
        return {
          ok: true,
          data: {
            id: metadata.id,
            subject: metadata.subject,
            owner: metadata.owner,
            desc: metadata.desc,
            size: participants.length,
            botIsAdmin,
            participants
          }
        };
      }

      case "check_number": {
        const sock = requireSock();
        const { phone, includeProfile = true } = params;
        if (!phone) throw new Error("Missing required field: phone");

        const digits = String(phone).replace(/\D/g, "");
        if (digits.length < 7 || digits.length > 16) {
          throw new Error("Invalid phone number format (provide country code + digits, e.g. 6281234567890)");
        }

        const results = await sock.onWhatsApp(`${digits}@s.whatsapp.net`);
        const match = Array.isArray(results) && results.length > 0 ? results[0] : null;
        if (!match || !match.exists) {
          return {
            ok: true,
            data: { phone: digits, exists: false, jid: null }
          };
        }

        const info = {
          phone: digits,
          exists: true,
          jid: match.jid,
          lid: match.lid || null
        };

        if (includeProfile) {
          try {
            const status = await sock.fetchStatus(match.jid);
            if (status) {
              info.bio = status.status || status?.[0]?.status || null;
              info.bioSetAt = status.setAt || null;
            }
          } catch {}

          try {
            const ppUrl = await sock.profilePictureUrl(match.jid, "preview");
            info.hasProfilePicture = Boolean(ppUrl);
          } catch {
            info.hasProfilePicture = false;
          }

          try {
            const biz = await sock.getBusinessProfile(match.jid);
            if (biz) {
              info.isBusiness = true;
              info.business = {
                description: biz.description || null,
                category: biz.category || null,
                website: biz.website || null
              };
            } else {
              info.isBusiness = false;
            }
          } catch {
            info.isBusiness = false;
          }
        }

        return { ok: true, data: info };
      }

      case "download_media": {
        const sock = requireSock();
        const { messageId, expectedChatJids = null } = params;
        if (!messageId) throw new Error("Missing required field: messageId");

        const expectedSet = Array.isArray(expectedChatJids) && expectedChatJids.length > 0
          ? new Set(expectedChatJids.map((j) => normalizeJid(j) || String(j).toLowerCase()).filter(Boolean))
          : null;

        // Check if already downloaded on disk
        const dbRow = db?.getMessageById(messageId);
        if (expectedSet && dbRow) {
          const candidates = [dbRow.chatJid, dbRow.chatAlt]
            .map((j) => normalizeJid(j) || String(j || "").toLowerCase())
            .filter(Boolean);
          if (!candidates.some((c) => expectedSet.has(c))) {
            throw new Error("Security Violation: Media belongs to a different chat.");
          }
        }
        if (dbRow?.media?.filePath) {
          const abs = path.isAbsolute(dbRow.media.filePath)
            ? dbRow.media.filePath
            : path.resolve(config.rootDir, dbRow.media.filePath);
          if (fs.existsSync(abs)) {
            return {
              ok: true,
              data: {
                messageId,
                mediaType: dbRow.media.mediaType,
                mimetype: dbRow.media.mimetype,
                fileName: dbRow.media.fileName,
                filePath: dbRow.media.filePath,
                sizeBytes: dbRow.media.sizeBytes,
                cached: true
              }
            };
          }
        }

        // Resolve raw message from memory or SQLite
        let rawMessageObj = messageStore.get(messageId) || null;
        if (!rawMessageObj && dbRow?.rawKey && dbRow?.rawMsg) {
          rawMessageObj = { key: dbRow.rawKey, message: dbRow.rawMsg };
        }
        if (!rawMessageObj) {
          throw new Error(`Message '${messageId}' not found or has no downloadable media`);
        }

        if (expectedSet) {
          const remoteNorm = normalizeJid(rawMessageObj.key?.remoteJid) || String(rawMessageObj.key?.remoteJid || "").toLowerCase();
          if (!remoteNorm || !expectedSet.has(remoteNorm)) {
            throw new Error("Security Violation: Media in memory store belongs to a different chat.");
          }
        }

        const downloaded = await downloadMessageMedia(sock, rawMessageObj, {
          tempMediaDir: config.tempMediaDir,
          rootDir: config.rootDir,
          logger
        });
        if (!downloaded) {
          throw new Error(`Message '${messageId}' does not contain downloadable media`);
        }

        db?.updateMessageMediaPath(messageId, downloaded.filePath, downloaded.sizeBytes);
        return {
          ok: true,
          data: { ...downloaded, cached: false }
        };
      }

      case "group_roles": {
        const sock = requireSock();
        const { groupJid, senderJid, senderLid, forceRefresh = false } = params;
        if (!groupJid || !String(groupJid).endsWith("@g.us")) {
          throw new Error("group_roles requires a valid group JID ending in @g.us");
        }
        const metadata = await getGroupMetadataCached(sock, groupJid, Boolean(forceRefresh));
        const senderIds = await expandIdentityIds(sock, [senderJid, senderLid]);
        const botIds = await expandIdentityIds(sock, [sock.user?.id, sock.user?.lid]);

        // Also enrich participants with resolved PN/LID so LID-only participant lists still match PN senders
        const enrichedParticipants = [];
        for (const p of metadata.participants || []) {
          if (resolver) {
            if (p.id && p.phoneNumber) resolver.learnPair(p.id, p.phoneNumber);
            if (p.id && p.lid) resolver.learnPair(p.id, p.lid);
          }
          const r = resolver ? await resolver.resolve(sock, p.id) : null;
          enrichedParticipants.push({
            ...p,
            phoneNumber: p.phoneNumber || r?.pn || null,
            lid: p.lid || r?.lid || null
          });
        }

        const roles = evaluateGroupRoles(
          { ...metadata, participants: enrichedParticipants },
          { senderIds, botIds }
        );
        return { ok: true, data: roles };
      }

      case "send_event": {
        const sock = requireSock();
        const {
          to,
          name,
          description,
          startDate,
          endDate,
          location,
          call,
          extraGuestsAllowed
        } = params;
        if (!to || !name || !startDate) {
          throw new Error("Missing required fields: to, name, startDate");
        }
        const parsedStart = new Date(startDate);
        if (Number.isNaN(parsedStart.getTime())) {
          throw new Error(`Invalid startDate: '${startDate}' (use ISO-8601 format, e.g. 2026-11-27T20:00:00+07:00)`);
        }

        const eventPayload = {
          name: String(name).trim(),
          startDate: parsedStart
        };
        if (description) eventPayload.description = String(description).trim();
        if (endDate) {
          const parsedEnd = new Date(endDate);
          if (!Number.isNaN(parsedEnd.getTime())) eventPayload.endDate = parsedEnd;
        }
        if (location && typeof location === "object") {
          eventPayload.location = {
            degreesLatitude: Number(location.latitude ?? location.degreesLatitude ?? 0),
            degreesLongitude: Number(location.longitude ?? location.degreesLongitude ?? 0),
            name: location.name || undefined,
            address: location.address || undefined
          };
        }
        if (call === "audio" || call === "video") eventPayload.call = call;
        if (typeof extraGuestsAllowed === "boolean") eventPayload.extraGuestsAllowed = extraGuestsAllowed;

        const sent = await sock.sendMessage(to, { event: eventPayload });
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
          indexOutboundMessage(sock, {
            sent,
            to,
            text: `[Event] ${eventPayload.name} (${parsedStart.toISOString()})`
          });
        }
        return { ok: true, messageId: sent?.key?.id || null };
      }

      case "send_location": {
        const sock = requireSock();
        const { to, latitude, longitude, name, address, quoteMessageId } = params;
        if (!to || latitude === undefined || longitude === undefined) {
          throw new Error("Missing required fields: to, latitude, longitude");
        }
        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }
        const sent = await sock.sendMessage(
          to,
          {
            location: {
              degreesLatitude: Number(latitude),
              degreesLongitude: Number(longitude),
              name: name ? String(name) : undefined,
              address: address ? String(address) : undefined
            }
          },
          options
        );
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
          indexOutboundMessage(sock, {
            sent,
            to,
            text: `[Location] ${name || `${latitude}, ${longitude}`}${address ? ` (${address})` : ""}`
          });
        }
        return { ok: true, messageId: sent?.key?.id || null };
      }

      case "send_contact": {
        const sock = requireSock();
        const { to, fullName, phone, organization, quoteMessageId } = params;
        if (!to || !fullName || !phone) {
          throw new Error("Missing required fields: to, fullName, phone");
        }
        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }
        const vcard = buildVcard({ fullName, phone, organization });
        const sent = await sock.sendMessage(
          to,
          {
            contacts: {
              displayName: String(fullName).trim(),
              contacts: [{ displayName: String(fullName).trim(), vcard }]
            }
          },
          options
        );
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
          indexOutboundMessage(sock, {
            sent,
            to,
            text: `[Contact] ${String(fullName).trim()} (${phone})`
          });
        }
        return { ok: true, messageId: sent?.key?.id || null };
      }

      case "get_profile_picture": {
        const sock = requireSock();
        const { target, highRes = true } = params;
        if (!target) throw new Error("Missing required field: target");
        const jid = normalizeTargetJid(target, resolver);
        if (!jid) throw new Error(`Invalid target JID/phone: '${target}'`);

        let url;
        try {
          url = await sock.profilePictureUrl(jid, highRes ? "image" : "preview");
        } catch (err) {
          return {
            ok: true,
            data: { jid, hasProfilePicture: false, reason: err.message }
          };
        }

        if (!url) {
          return { ok: true, data: { jid, hasProfilePicture: false } };
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`Failed downloading profile picture (HTTP ${res.status})`);

        const buf = Buffer.from(await res.arrayBuffer());
        if (!fs.existsSync(config.tempMediaDir)) {
          fs.mkdirSync(config.tempMediaDir, { recursive: true });
        }
        const safeUser = jid.split("@")[0].replace(/[^a-zA-Z0-9_-]/g, "");
        const fileName = `pp_${safeUser}_${Date.now()}.jpg`;
        const absPath = path.join(config.tempMediaDir, fileName);
        fs.writeFileSync(absPath, buf);

        return {
          ok: true,
          data: {
            jid,
            hasProfilePicture: true,
            mediaType: "image",
            mimetype: "image/jpeg",
            fileName,
            filePath: path.relative(config.rootDir, absPath).replace(/\\/g, "/"),
            absolutePath: absPath,
            sizeBytes: buf.length
          }
        };
      }

      case "pin_message": {
        const sock = requireSock();
        const { to, messageId, action = "pin", durationSeconds = 604800 } = params;
        if (!to || !messageId) throw new Error("Missing required fields: to, messageId");

        const targetKey = resolveTargetKey(to, messageId, null, false);
        if (!targetKey) throw new Error(`Cannot resolve message key for '${messageId}'`);

        const validTimes = new Set([86400, 604800, 2592000]);
        const time = validTimes.has(Number(durationSeconds)) ? Number(durationSeconds) : 604800;
        const type = action === "unpin" ? 2 : 1;

        await sock.sendMessage(to, { pin: targetKey, type, time });
        return { ok: true, messageId: targetKey.id, action: type === 2 ? "unpin" : "pin", durationSeconds: time };
      }

      case "forward_message": {
        const sock = requireSock();
        const { to, messageId, force = false, expectedChatJids = null } = params;
        if (!to || !messageId) throw new Error("Missing required fields: to, messageId");

        const rawMsg = resolveMessageForQuote(messageId);
        if (!rawMsg) throw new Error(`Message '${messageId}' not found for forwarding`);

        if (Array.isArray(expectedChatJids) && expectedChatJids.length > 0) {
          const expectedSet = new Set(
            expectedChatJids.map((j) => normalizeJid(j) || String(j).toLowerCase()).filter(Boolean)
          );
          const remoteNorm =
            normalizeJid(rawMsg.key?.remoteJid) || String(rawMsg.key?.remoteJid || "").toLowerCase();
          if (!remoteNorm || !expectedSet.has(remoteNorm)) {
            throw new Error("Security Violation: Cannot forward message from another chat.");
          }
        }

        const sent = await sock.sendMessage(to, { forward: rawMsg, force: Boolean(force) });
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
        }
        return { ok: true, messageId: sent?.key?.id || null };
      }

      case "send_group_status": {
        const sock = requireSock();
        const { to, text, filePath, mimetype: explicitMimetype, backgroundColor, font, mentions = [] } = params;
        if (!to || !String(to).endsWith("@g.us")) {
          throw new Error("Missing or invalid group JID (must end with @g.us)");
        }
        if (!text && !filePath) {
          throw new Error("Missing required fields: text or filePath");
        }

        const uniqueMentions = resolveMentionsList(text || "", mentions, resolver);
        let innerContent;
        let mediaKind = "text";

        if (filePath) {
          const fullPath = path.isAbsolute(filePath)
            ? filePath
            : path.resolve(config.rootDir, filePath);
          if (!fs.existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);
          const stat = fs.statSync(fullPath);
          if (stat.size > MAX_GROUP_STATUS_MEDIA_BYTES) {
            throw new Error(
              `File media terlalu besar untuk Story Grup (${(stat.size / (1024 * 1024)).toFixed(1)} MB; batas maksimal 16 MB).`
            );
          }
          const ext = path.extname(fullPath).toLowerCase();
          const resolvedMime = resolveMimeType(fullPath, explicitMimetype);
          const buffer = fs.readFileSync(fullPath);
          const cleanCaption = typeof text === "string" && text.trim().length > 0 ? text.trim() : undefined;

          if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext) || resolvedMime.startsWith("image/")) {
            mediaKind = "image";
            innerContent = { image: buffer, caption: cleanCaption, mimetype: resolvedMime };
          } else if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext) || resolvedMime.startsWith("video/")) {
            mediaKind = "video";
            innerContent = { video: buffer, caption: cleanCaption, mimetype: resolvedMime };
          } else if (
            [".mp3", ".ogg", ".opus", ".m4a", ".wav", ".aac", ".flac"].includes(ext) ||
            resolvedMime.startsWith("audio/")
          ) {
            mediaKind = "audio";
            innerContent = { audio: buffer, mimetype: resolvedMime };
          } else {
            throw new Error(`Unsupported media type for group status: ${resolvedMime}`);
          }
        } else {
          innerContent = { text: String(text) };
        }

        if (uniqueMentions.length > 0) innerContent.mentions = uniqueMentions;
        innerContent.contextInfo = { isGroupStatus: true };

        const userJid = sock.user?.id;
        const innerMsg = await generateWAMessageContent(innerContent, {
          upload: sock.waUploadToServer,
          userJid,
          jid: to,
          backgroundColor,
          font
        });

        const messageId = generateMessageIDV2(userJid);
        const fullMsg = generateWAMessageFromContent(
          to,
          { groupStatusMessageV2: { message: innerMsg } },
          { userJid, messageId }
        );

        await sock.relayMessage(to, fullMsg.message, { messageId: fullMsg.key.id });
        if (fullMsg?.key?.id) {
          recordSentMessageId(fullMsg.key.id);
          recordMessage(fullMsg.key.id, fullMsg);
        }
        return { ok: true, messageId: fullMsg?.key?.id || null, mediaType: mediaKind };
      }

      case "group_admin": {
        const sock = requireSock();
        const {
          groupJid,
          action,
          participants = [],
          subject,
          description,
          enabled,
          messageId,
          superadminIds = []
        } = params;

        if (!groupJid || !String(groupJid).endsWith("@g.us")) {
          throw new Error("group_admin requires a valid groupJid ending in @g.us");
        }
        if (!action) throw new Error("Missing required field: action");

        const protectedIds = new Set(
          await expandIdentityIds(sock, [sock.user?.id, sock.user?.lid, ...superadminIds])
        );

        if (["add", "remove", "promote", "demote"].includes(action)) {
          const targets = (Array.isArray(participants) ? participants : [participants])
            .map((p) => normalizeTargetJid(p, resolver))
            .filter(Boolean);
          if (targets.length === 0) {
            throw new Error(`Action '${action}' requires at least one participant phone/JID`);
          }

          // Anti-sabotage guardrail: never remove or demote bot itself or group creator (superadmin)
          if (action === "remove" || action === "demote") {
            for (const target of targets) {
              const expanded = await expandIdentityIds(sock, [target]);
              if (expanded.some((id) => protectedIds.has(id))) {
                throw new Error(
                  `Refused '${action}' on protected participant '${target}' (bot or group creator cannot be removed/demoted).`
                );
              }
            }
          }

          const res = await sock.groupParticipantsUpdate(groupJid, targets, action);
          groupMetadataCache.delete(groupJid);
          return { ok: true, action, groupJid, results: res };
        }

        if (action === "update_subject") {
          if (!subject || !String(subject).trim()) throw new Error("Missing required field: subject");
          await sock.groupUpdateSubject(groupJid, String(subject).trim());
          groupMetadataCache.delete(groupJid);
          return { ok: true, action, groupJid, subject: String(subject).trim() };
        }

        if (action === "update_description") {
          await sock.groupUpdateDescription(groupJid, description ? String(description) : undefined);
          groupMetadataCache.delete(groupJid);
          return { ok: true, action, groupJid };
        }

        if (action === "set_announcement") {
          const setting = enabled ? "announcement" : "not_announcement";
          await sock.groupSettingUpdate(groupJid, setting);
          groupMetadataCache.delete(groupJid);
          return { ok: true, action, groupJid, setting };
        }

        if (action === "set_locked") {
          const setting = enabled ? "locked" : "unlocked";
          await sock.groupSettingUpdate(groupJid, setting);
          groupMetadataCache.delete(groupJid);
          return { ok: true, action, groupJid, setting };
        }

        if (action === "get_invite_link") {
          const code = await sock.groupInviteCode(groupJid);
          return { ok: true, action, groupJid, code, url: `https://chat.whatsapp.com/${code}` };
        }

        if (action === "revoke_invite_link") {
          const code = await sock.groupRevokeInvite(groupJid);
          return { ok: true, action, groupJid, code, url: `https://chat.whatsapp.com/${code}` };
        }

        if (action === "delete_member_message") {
          if (!messageId) throw new Error("Missing required field: messageId");
          const targetKey = resolveTargetKey(groupJid, messageId, null, false);
          if (!targetKey) throw new Error(`Cannot resolve message key for '${messageId}'`);
          const deleted = await sock.sendMessage(groupJid, { delete: targetKey });
          if (deleted?.key?.id) {
            recordSentMessageId(deleted.key.id);
            recordMessage(deleted.key.id, deleted);
          }
          if (targetKey.id) {
            messageStore.delete(targetKey.id);
            sock?.messageRetryManager?.removeRecentMessage?.(targetKey.id);
          }
          db?.deleteMessageById(targetKey.id);
          return { ok: true, action, groupJid, messageId: targetKey.id };
        }

        if (action === "list_join_requests") {
          const rawRequests = (await sock.groupRequestParticipantsList(groupJid)) || [];
          const requests = [];
          for (const req of rawRequests) {
            const jid = req?.jid || req?.id;
            const resolved = jid && resolver ? await resolver.resolve(sock, jid) : null;
            requests.push({
              jid,
              pn: resolved?.pn || null,
              lid: resolved?.lid || null,
              requestMethod: req?.request_method || null,
              requestTime: req?.request_time ? Number(req.request_time) : null
            });
          }
          return { ok: true, action, groupJid, count: requests.length, requests };
        }

        if (action === "approve_join_requests" || action === "reject_join_requests") {
          const targets = (Array.isArray(participants) ? participants : [participants])
            .map((p) => normalizeTargetJid(p, resolver))
            .filter(Boolean);
          if (targets.length === 0) {
            throw new Error(`Action '${action}' requires at least one participant phone/JID`);
          }
          const mode = action === "approve_join_requests" ? "approve" : "reject";
          const res = await sock.groupRequestParticipantsUpdate(groupJid, targets, mode);
          groupMetadataCache.delete(groupJid);
          return { ok: true, action, groupJid, results: res };
        }

        throw new Error(`Unsupported group_admin action: '${action}'`);
      }

      case "scan_user_admin_groups": {
        const sock = requireSock();
        const { userJid, userLid } = params;
        if (!userJid && !userLid) {
          throw new Error("Missing required field: userJid or userLid");
        }
        if (typeof sock.groupFetchAllParticipating !== "function") {
          return { ok: true, data: { groups: [] } };
        }
        const participating = (await sock.groupFetchAllParticipating()) || {};
        const userIds = new Set(await expandIdentityIds(sock, [userJid, userLid]));
        const botIds = new Set(await expandIdentityIds(sock, [sock.user?.id, sock.user?.lid]));
        const groups = [];

        for (const meta of Object.values(participating)) {
          if (!meta?.id) continue;
          const participants = Array.isArray(meta.participants) ? meta.participants : [];
          let userIsAdmin = false;
          let userRole = "member";
          let botIsAdmin = false;
          let botRole = "member";

          for (const p of participants) {
            if (resolver) {
              if (p.id && p.phoneNumber) resolver.learnPair(p.id, p.phoneNumber);
              if (p.id && p.lid) resolver.learnPair(p.id, p.lid);
            }
            const pIds = [p.id, p.phoneNumber, p.lid].map((x) => normalizeJid(x)).filter(Boolean);
            const role = p.admin === "superadmin" ? "superadmin" : p.admin === "admin" ? "admin" : "member";
            const isAdm = role === "admin" || role === "superadmin";

            if (pIds.some((id) => userIds.has(id))) {
              userRole = role;
              if (isAdm) userIsAdmin = true;
            }
            if (pIds.some((id) => botIds.has(id))) {
              botRole = role;
              if (isAdm) botIsAdmin = true;
            }
          }

          groupMetadataCache.set(meta.id, { metadata: meta, fetchedAt: Date.now() });
          db?.upsertChat({
            chatJid: meta.id,
            isGroup: true,
            name: meta.subject || null,
            participantCount: participants.length,
            botIsAdmin
          });

          if (userIsAdmin) {
            groups.push({
              targetJid: meta.id,
              targetType: meta.isCommunityAnnounce ? "community_announce" : "group",
              name: meta.subject || meta.id,
              size: participants.length,
              userRole,
              userIsAdmin,
              botRole,
              botIsAdmin,
              isAnnouncementOnly: Boolean(meta.announce),
              isCommunity: Boolean(meta.isCommunity),
              isCommunityAnnounce: Boolean(meta.isCommunityAnnounce),
              linkedParent: meta.linkedParent || null
            });
          }
        }

        return { ok: true, data: { count: groups.length, groups } };
      }

      case "newsletter_metadata": {
        const sock = requireSock();
        const { jid, key, type = "jid" } = params;
        const lookupKey = key || jid;
        if (!lookupKey) throw new Error("Missing required field: jid or key");
        const info = await fetchNewsletterInfo(sock, lookupKey, type);
        if (!info) {
          return { ok: false, error: `Newsletter metadata not found for '${lookupKey}'` };
        }
        return { ok: true, data: info };
      }

      case "newsletter_list_subscribed": {
        const sock = requireSock();
        const channels = await listSubscribedNewsletters(sock);
        return { ok: true, data: { count: channels.length, channels } };
      }

      case "newsletter_accept_admin_invite": {
        const sock = requireSock();
        const { newsletterJid } = params;
        if (!newsletterJid) throw new Error("Missing required field: newsletterJid");
        const result = await tryAcceptNewsletterAdminInvite(sock, newsletterJid);
        return { ok: true, data: result };
      }

      default:
        throw new Error(`Unknown gateway RPC method: ${method}`);
    }
  };
}

export default createGatewayActions;
