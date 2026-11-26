import fs from "node:fs";
import path from "node:path";
import {
  convertToStickerWebpAsync,
  convertToVoiceNoteOpusAsync,
  downloadMessageMedia,
  resolveMimeType
} from "./media-store.js";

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
 */
export function resolveMentionsList(text = "", mentions = []) {
  const extracted = [];
  const tagRegex = /@(\d{7,16})/g;
  let match;
  while ((match = tagRegex.exec(text)) !== null) {
    const idNumber = match[1];
    extracted.push(idNumber.length >= 14 ? `${idNumber}@lid` : `${idNumber}@s.whatsapp.net`);
  }

  const combined = [...(Array.isArray(mentions) ? mentions : []), ...extracted];
  const resolved = [];
  for (const m of combined) {
    if (!m || typeof m !== "string") continue;
    let clean = m.trim().replace(/^@/, "");
    if (!clean.includes("@")) {
      const digits = clean.replace(/\D/g, "");
      if (digits.length >= 14) clean = `${digits}@lid`;
      else if (digits.length > 0) clean = `${digits}@s.whatsapp.net`;
    }
    if (clean.includes("@")) resolved.push(clean);
  }
  return [...new Set(resolved)];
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

  return async function handleRpc(method, params = {}) {
    switch (method) {
      case "status": {
        return getState();
      }

      case "send_message": {
        const sock = requireSock();
        const { to, text, quoteMessageId, mentions = [] } = params;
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
          const uniqueMentions = resolveMentionsList(chunkText, i === 0 ? mentions : []);
          const content = { text: chunkText };
          if (uniqueMentions.length > 0) content.mentions = uniqueMentions;

          const sent = await sock.sendMessage(to, content, options);
          if (sent?.key?.id) {
            recordSentMessageId(sent.key.id);
            recordMessage(sent.key.id, sent);
            sentIds.push(sent.key.id);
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
          quoteMessageId
        } = params;
        if (!to || !filePath) throw new Error("Missing required fields: to, filePath");

        const fullPath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(config.rootDir, filePath);
        if (!fs.existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }

        const ext = path.extname(fullPath).toLowerCase();
        const resolvedMime = resolveMimeType(fullPath, explicitMimetype);
        const fileName = explicitFileName || path.basename(fullPath);

        let buffer;
        let mediaPayload;

        if (asDocument) {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { document: buffer, fileName, caption, mimetype: resolvedMime };
        } else if (ext === ".webp") {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { sticker: buffer };
        } else if ([".jpg", ".jpeg", ".png"].includes(ext) || resolvedMime.startsWith("image/")) {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { image: buffer, caption, mimetype: resolvedMime };
        } else if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext) || resolvedMime.startsWith("video/")) {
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
          mediaPayload = {
            audio: buffer,
            mimetype: ptt ? "audio/ogg; codecs=opus" : resolvedMime,
            ptt: Boolean(ptt)
          };
        } else {
          buffer = fs.readFileSync(fullPath);
          mediaPayload = { document: buffer, fileName, caption, mimetype: resolvedMime };
        }

        const sent = await sock.sendMessage(to, mediaPayload, options);
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
        }

        return {
          ok: true,
          messageId: sent?.key?.id || null,
          mimetype: resolvedMime
        };
      }

      case "send_sticker": {
        const sock = requireSock();
        const { to, filePath, quoteMessageId } = params;
        if (!to || !filePath) throw new Error("Missing required fields: to, filePath");

        const fullPath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(config.rootDir, filePath);
        if (!fs.existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

        const options = {};
        if (quoteMessageId) {
          const quoted = resolveMessageForQuote(quoteMessageId);
          if (quoted) options.quoted = quoted;
        }

        const ext = path.extname(fullPath).toLowerCase();
        const stickerBuffer =
          ext === ".webp"
            ? fs.readFileSync(fullPath)
            : await convertToStickerWebpAsync(fullPath, config.tempMediaDir);

        const sent = await sock.sendMessage(to, { sticker: stickerBuffer }, options);
        if (sent?.key?.id) {
          recordSentMessageId(sent.key.id);
          recordMessage(sent.key.id, sent);
        }
        return { ok: true, messageId: sent?.key?.id || null };
      }

      case "edit_message": {
        const sock = requireSock();
        const { to, messageId, text, mentions = [], key } = params;
        if (!to || !messageId || !text) throw new Error("Missing required fields: to, messageId, text");

        const targetKey = resolveTargetKey(to, messageId, key, true);
        if (!targetKey) throw new Error("Cannot resolve message key to edit");

        const uniqueMentions = resolveMentionsList(text, mentions);
        const editPayload = { text, edit: targetKey };
        if (uniqueMentions.length > 0) editPayload.mentions = uniqueMentions;

        const edited = await sock.sendMessage(to || targetKey.remoteJid, editPayload);
        if (edited?.key?.id) recordSentMessageId(edited.key.id);
        return { ok: true, messageId: targetKey.id };
      }

      case "delete_message": {
        const sock = requireSock();
        const { to, messageId, key } = params;
        if (!to || !messageId) throw new Error("Missing required fields: to, messageId");

        const targetKey = resolveTargetKey(to, messageId, key, true);
        if (!targetKey) throw new Error("Cannot resolve message key to delete");

        await sock.sendMessage(to || targetKey.remoteJid, { delete: targetKey });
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

      case "group_info": {
        const sock = requireSock();
        const { groupJid } = params;
        if (!groupJid) throw new Error("Missing required field: groupJid");

        const metadata = await sock.groupMetadata(groupJid);
        const participants = [];
        for (const p of metadata.participants || []) {
          const resolved = await resolver.resolve(sock, p.id);
          participants.push({
            id: p.id,
            pn: resolved.pn,
            lid: resolved.lid,
            admin: p.admin || null
          });
        }
        return {
          ok: true,
          data: {
            id: metadata.id,
            subject: metadata.subject,
            owner: metadata.owner,
            desc: metadata.desc,
            size: participants.length,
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
        const { messageId } = params;
        if (!messageId) throw new Error("Missing required field: messageId");

        // Check if already downloaded on disk
        const dbRow = db?.getMessageById(messageId);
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

      default:
        throw new Error(`Unknown gateway RPC method: ${method}`);
    }
  };
}

export default createGatewayActions;
