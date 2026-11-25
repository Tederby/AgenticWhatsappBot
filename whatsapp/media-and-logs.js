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

const MIME_BY_EXT = {
  // Documents & Office
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pdf": "application/pdf",
  ".rtf": "application/rtf",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".epub": "application/epub+zip",
  // Text, Data & Code
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".sql": "application/sql",
  ".log": "text/plain",
  // Archives
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  // Images
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  // Video
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  // Audio
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg; codecs=opus",
  ".opus": "audio/ogg; codecs=opus",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".flac": "audio/flac"
};

/**
 * Resolves an accurate MIME type from an explicit override or file extension.
 */
export function resolveMimeType(filePath, explicitMimetype = null) {
  if (explicitMimetype && typeof explicitMimetype === "string" && explicitMimetype.trim()) {
    return explicitMimetype.trim();
  }
  if (!filePath || typeof filePath !== "string") {
    return "application/octet-stream";
  }
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

/**
 * Unwraps ephemeral, viewOnce, documentWithCaption, and edited message wrappers.
 */
export function unwrapMessageContent(message) {
  let content = message;
  let guard = 0;
  while (
    content &&
    guard < 8 &&
    (content.ephemeralMessage ||
      content.viewOnceMessage ||
      content.viewOnceMessageV2 ||
      content.viewOnceMessageV2Extension ||
      content.documentWithCaptionMessage ||
      content.editedMessage)
  ) {
    content =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.viewOnceMessageV2Extension?.message ||
      content.documentWithCaptionMessage?.message ||
      content.editedMessage?.message ||
      content;
    guard++;
  }
  return content || null;
}

export function getExtension(mimetype, fallback = ".bin") {
  if (!mimetype || typeof mimetype !== "string") return fallback;
  const m = mimetype.toLowerCase();
  if (m.includes("wordprocessingml")) return ".docx";
  if (m.includes("msword")) return ".doc";
  if (m.includes("spreadsheetml")) return ".xlsx";
  if (m.includes("ms-excel")) return ".xls";
  if (m.includes("presentationml")) return ".pptx";
  if (m.includes("ms-powerpoint")) return ".ppt";
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("png")) return ".png";
  if (m.includes("webp")) return ".webp";
  if (m.includes("gif")) return ".gif";
  if (m.includes("svg")) return ".svg";
  if (m.includes("video/webm")) return ".webm";
  if (m.includes("matroska")) return ".mkv";
  if (m.includes("quicktime")) return ".mov";
  if (m.includes("video/mp4")) return ".mp4";
  if (m.includes("audio/mp4") || m.includes("m4a")) return ".m4a";
  if (m.includes("mp4")) return ".mp4";
  if (m.includes("opus") || m.includes("ogg")) return ".ogg";
  if (m.includes("wav")) return ".wav";
  if (m.includes("flac")) return ".flac";
  if (m.includes("mp3") || m.includes("mpeg")) return ".mp3";
  if (m.includes("pdf")) return ".pdf";
  if (m.includes("csv")) return ".csv";
  if (m.includes("markdown")) return ".md";
  if (m.includes("json")) return ".json";
  if (m.includes("zip")) return ".zip";
  if (m.includes("plain") || m.includes("text")) return ".txt";
  return fallback;
}

/**
 * Extracts text, caption, and media metadata from a quoted message contextInfo.
 */
export function extractQuotedDetails(contextInfo) {
  if (!contextInfo?.stanzaId) {
    return null;
  }

  const unwrapped = unwrapMessageContent(contextInfo.quotedMessage);
  let text = "";
  let mediaType = null;
  let mimetype = null;
  let fileName = null;

  if (unwrapped) {
    if (unwrapped.conversation) {
      text = unwrapped.conversation;
    } else if (unwrapped.extendedTextMessage) {
      text = unwrapped.extendedTextMessage.text || "";
    } else if (unwrapped.imageMessage) {
      text = unwrapped.imageMessage.caption || "";
      mediaType = "image";
      mimetype = unwrapped.imageMessage.mimetype || "image/jpeg";
    } else if (unwrapped.videoMessage) {
      text = unwrapped.videoMessage.caption || "";
      mediaType = "video";
      mimetype = unwrapped.videoMessage.mimetype || "video/mp4";
    } else if (unwrapped.documentMessage) {
      text = unwrapped.documentMessage.caption || "";
      mediaType = "document";
      mimetype = unwrapped.documentMessage.mimetype || "application/octet-stream";
      fileName = unwrapped.documentMessage.fileName || null;
    } else if (unwrapped.audioMessage) {
      mediaType = "audio";
      mimetype = unwrapped.audioMessage.mimetype || "audio/ogg";
    } else if (unwrapped.stickerMessage) {
      mediaType = "sticker";
      mimetype = unwrapped.stickerMessage.mimetype || "image/webp";
    }
  }

  return {
    id: contextInfo.stanzaId,
    senderJid: contextInfo.participant || null,
    text,
    mediaType,
    mimetype,
    fileName,
    hasMedia: Boolean(mediaType)
  };
}

/**
 * Downloads media attached to a quoted/replied-to message into temp/media/.
 */
export async function saveQuotedMedia(sock, msg, contextInfo, logger) {
  if (!contextInfo?.stanzaId || !contextInfo?.quotedMessage) {
    return null;
  }

  const syntheticMsg = {
    key: {
      remoteJid: msg?.key?.remoteJid || "",
      id: contextInfo.stanzaId,
      participant: contextInfo.participant || undefined,
      fromMe: false
    },
    message: contextInfo.quotedMessage
  };

  return saveIncomingMedia(sock, syntheticMsg, logger);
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

  // Unwrap ephemeral / viewOnce / documentWithCaption wrappers
  const messageContent = unwrapMessageContent(msg.message);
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
