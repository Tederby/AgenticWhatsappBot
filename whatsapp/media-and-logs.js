import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getContentType, downloadMediaMessage } from "@whiskeysockets/baileys";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOGS_DIR = path.join(ROOT_DIR, "logs");
const MESSAGES_LOG = path.join(LOGS_DIR, "messages.jsonl");

const MEDIA_DIR = path.join(ROOT_DIR, "temp", "media");
const MEDIA_INDEX = path.join(MEDIA_DIR, "index.jsonl");

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB safety limit

function getExtension(mimetype, fallback = ".bin") {
  if (!mimetype || typeof mimetype !== "string") return fallback;
  const m = mimetype.toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("png")) return ".png";
  if (m.includes("webp")) return ".webp";
  if (m.includes("mp4")) return ".mp4";
  if (m.includes("ogg")) return ".ogg";
  if (m.includes("audio/mp4") || m.includes("m4a")) return ".m4a";
  if (m.includes("mp3") || m.includes("mpeg")) return ".mp3";
  if (m.includes("pdf")) return ".pdf";
  if (m.includes("json")) return ".json";
  if (m.includes("zip")) return ".zip";
  if (m.includes("plain") || m.includes("text")) return ".txt";
  return fallback;
}

/**
 * Appends a message record to logs/messages.jsonl matching the wa_read_logs format.
 */
export function appendChatLog(entry) {
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    const record = {
      timestamp: entry.timestamp || Date.now(),
      id: entry.id || "",
      chatJid: entry.chatJid || "",
      chatAlt: entry.chatAlt || null,
      senderJid: entry.senderJid || "",
      senderLid: entry.senderLid || null,
      senderName: entry.senderName || null,
      fromMe: Boolean(entry.fromMe),
      isGroup: Boolean(entry.isGroup),
      text: entry.text || "",
      quoted: entry.quoted || null,
      mediaId: entry.mediaId || null,
      mediaType: entry.mediaType || null
    };
    fs.appendFileSync(MESSAGES_LOG, JSON.stringify(record) + "\n", "utf-8");
  } catch (err) {
    console.error("[media-and-logs] Failed to append chat log:", err.message);
  }
}

/**
 * Inspects and downloads inbound media payloads into temp/media/.
 */
export async function saveIncomingMedia(sock, msg, logger) {
  if (!msg || !msg.message) {
    return null;
  }

  // Unwrap ephemeral / viewOnce wrappers
  let messageContent = msg.message;
  if (messageContent.ephemeralMessage) {
    messageContent = messageContent.ephemeralMessage.message;
  }
  if (messageContent.viewOnceMessage) {
    messageContent = messageContent.viewOnceMessage.message;
  }
  if (messageContent.viewOnceMessageV2) {
    messageContent = messageContent.viewOnceMessageV2.message;
  }
  if (!messageContent) {
    return null;
  }

  const contentType = getContentType(messageContent);
  const supportedMediaTypes = [
    "imageMessage",
    "videoMessage",
    "audioMessage",
    "documentMessage",
    "stickerMessage"
  ];

  if (!supportedMediaTypes.includes(contentType)) {
    return null;
  }

  const mediaObj = messageContent[contentType];
  if (!mediaObj) {
    return null;
  }

  // Check file size bounds (25 MB cap)
  const fileSizeBytes = Number(mediaObj.fileLength) || 0;
  if (fileSizeBytes > MAX_FILE_BYTES) {
    console.warn(
      `[media-and-logs] Skipping media download: file size ${fileSizeBytes} bytes exceeds 25 MB safety limit.`
    );
    return null;
  }

  try {
    if (!fs.existsSync(MEDIA_DIR)) {
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
    }

    const mediaId = `med_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mimetype = mediaObj.mimetype || "application/octet-stream";
    const ext = getExtension(mimetype, contentType === "imageMessage" ? ".jpg" : ".bin");
    const sanitizedFileName = mediaObj.fileName
      ? mediaObj.fileName.replace(/[^a-zA-Z0-9._-]/g, "_")
      : `${mediaId}${ext}`;

    const filePath = path.join(MEDIA_DIR, `${mediaId}_${sanitizedFileName}`);

    // Download media buffer
    const buffer = await downloadMediaMessage(
      msg,
      "buffer",
      {},
      { logger, reuploadRequest: sock?.updateMediaMessage }
    );

    if (!buffer || buffer.length === 0) {
      return null;
    }

    fs.writeFileSync(filePath, buffer);

    const relativePath = path.relative(ROOT_DIR, filePath).replace(/\\/g, "/");
    const mediaType = contentType.replace("Message", "");

    const metadata = {
      mediaId,
      messageId: msg.key?.id || "",
      chatJid: msg.key?.remoteJid || "",
      senderJid: msg.key?.participant || msg.key?.remoteJid || "",
      mediaType,
      mimetype,
      fileName: sanitizedFileName,
      filePath: relativePath,
      sizeBytes: buffer.length,
      timestamp: Date.now()
    };

    fs.appendFileSync(MEDIA_INDEX, JSON.stringify(metadata) + "\n", "utf-8");
    return metadata;
  } catch (err) {
    console.error("[media-and-logs] Failed to download/save incoming media:", err.message);
    return null;
  }
}

/**
 * Garbage-collects temporary media exceeding TTL or max directory size.
 */
export function cleanupTempMedia(options = {}) {
  const ttlHours = Number(options.ttlHours || process.env.TEMP_MEDIA_TTL_HOURS || 24);
  const maxMb = Number(options.maxMb || process.env.TEMP_MEDIA_MAX_MB || 200);

  if (!fs.existsSync(MEDIA_DIR)) {
    return { deletedCount: 0, freedBytes: 0 };
  }

  try {
    const now = Date.now();
    const ttlMs = ttlHours * 60 * 60 * 1000;
    const maxBytes = maxMb * 1024 * 1024;

    const files = fs.readdirSync(MEDIA_DIR);
    const mediaFiles = [];
    let totalBytes = 0;

    for (const f of files) {
      // Never delete .gitkeep or index.jsonl
      if (f === ".gitkeep" || f === "index.jsonl") {
        continue;
      }
      const fullPath = path.join(MEDIA_DIR, f);
      try {
        const stat = fs.statSync(fullPath);
        mediaFiles.push({
          name: f,
          path: fullPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs
        });
        totalBytes += stat.size;
      } catch {
        // Skip inaccessible files
      }
    }

    const toDelete = new Set();
    let freedBytes = 0;

    // 1. Delete files older than TTL
    for (const item of mediaFiles) {
      if (now - item.mtimeMs > ttlMs) {
        toDelete.add(item.path);
        freedBytes += item.size;
        totalBytes -= item.size;
      }
    }

    // 2. If total size still exceeds maxBytes, delete oldest files (FIFO)
    if (totalBytes > maxBytes) {
      const remaining = mediaFiles
        .filter((item) => !toDelete.has(item.path))
        .sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const item of remaining) {
        if (totalBytes <= maxBytes * 0.75) {
          break; // Headroom reached
        }
        toDelete.add(item.path);
        freedBytes += item.size;
        totalBytes -= item.size;
      }
    }

    // Execute file deletions
    for (const filePath of toDelete) {
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        console.error("[media-and-logs] Error unlinking media file:", filePath, err.message);
      }
    }

    // 3. Prune index.jsonl if files were deleted
    if (toDelete.size > 0 && fs.existsSync(MEDIA_INDEX)) {
      try {
        const lines = fs.readFileSync(MEDIA_INDEX, "utf-8").split("\n");
        const remainingLines = [];
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            const resolvedPath = path.resolve(ROOT_DIR, entry.filePath || "");
            if (!toDelete.has(resolvedPath) && fs.existsSync(resolvedPath)) {
              remainingLines.push(line);
            }
          } catch {
            // Drop invalid line
          }
        }
        fs.writeFileSync(MEDIA_INDEX, remainingLines.join("\n") + (remainingLines.length ? "\n" : ""), "utf-8");
      } catch (err) {
        console.error("[media-and-logs] Error pruning media index:", err.message);
      }
    }

    return { deletedCount: toDelete.size, freedBytes };
  } catch (err) {
    console.error("[media-and-logs] Error during cleanupTempMedia:", err.message);
    return { deletedCount: 0, freedBytes: 0 };
  }
}
