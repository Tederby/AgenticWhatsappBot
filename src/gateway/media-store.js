import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { downloadMediaMessage, getContentType } from "@whiskeysockets/baileys";

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB safety limit

export const MIME_BY_EXT = {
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
      content.deviceSentMessage ||
      content.editedMessage)
  ) {
    content =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.viewOnceMessageV2Extension?.message ||
      content.documentWithCaptionMessage?.message ||
      content.deviceSentMessage?.message ||
      content.editedMessage?.message ||
      content;
    guard++;
  }
  return content || null;
}

/**
 * Extracts text, contextInfo, and lightweight media metadata WITHOUT downloading bytes.
 * IMPORTANT: In WhatsApp Group E2EE (Signal Sender Key), a user's VERY FIRST message in a group
 * piggybacks `senderKeyDistributionMessage` inside the same protobuf alongside `conversation`,
 * `extendedTextMessage`, or media. We MUST extract actual content first and only ignore stanzas
 * that carry no real text/media payload.
 */
export function inspectMessageContent(rawMessage) {
  const unwrapped = unwrapMessageContent(rawMessage);
  if (!unwrapped) {
    return { unwrapped: null, text: "", contextInfo: null, media: null, ignored: true };
  }

  if (unwrapped.reactionMessage) {
    return { unwrapped, text: "", contextInfo: null, media: null, ignored: true };
  }

  let text = "";
  let contextInfo = null;
  let media = null;
  let hasContent = false;

  if (typeof unwrapped.conversation === "string") {
    text = unwrapped.conversation;
    hasContent = text.length > 0;
  } else if (unwrapped.extendedTextMessage) {
    text = unwrapped.extendedTextMessage.text || "";
    contextInfo = unwrapped.extendedTextMessage.contextInfo || null;
    hasContent = text.length > 0;
  } else if (unwrapped.imageMessage) {
    text = unwrapped.imageMessage.caption || "";
    contextInfo = unwrapped.imageMessage.contextInfo || null;
    media = {
      mediaType: "image",
      mimetype: unwrapped.imageMessage.mimetype || "image/jpeg",
      fileName: null,
      sizeBytes: Number(unwrapped.imageMessage.fileLength) || null,
      width: unwrapped.imageMessage.width || null,
      height: unwrapped.imageMessage.height || null
    };
    hasContent = true;
  } else if (unwrapped.videoMessage) {
    text = unwrapped.videoMessage.caption || "";
    contextInfo = unwrapped.videoMessage.contextInfo || null;
    media = {
      mediaType: "video",
      mimetype: unwrapped.videoMessage.mimetype || "video/mp4",
      fileName: null,
      sizeBytes: Number(unwrapped.videoMessage.fileLength) || null,
      seconds: unwrapped.videoMessage.seconds || null
    };
    hasContent = true;
  } else if (unwrapped.documentMessage) {
    text = unwrapped.documentMessage.caption || "";
    contextInfo = unwrapped.documentMessage.contextInfo || null;
    media = {
      mediaType: "document",
      mimetype: unwrapped.documentMessage.mimetype || "application/octet-stream",
      fileName: unwrapped.documentMessage.fileName || null,
      sizeBytes: Number(unwrapped.documentMessage.fileLength) || null
    };
    hasContent = true;
  } else if (unwrapped.audioMessage) {
    contextInfo = unwrapped.audioMessage.contextInfo || null;
    media = {
      mediaType: "audio",
      mimetype: unwrapped.audioMessage.mimetype || "audio/ogg; codecs=opus",
      fileName: null,
      sizeBytes: Number(unwrapped.audioMessage.fileLength) || null,
      ptt: Boolean(unwrapped.audioMessage.ptt),
      seconds: unwrapped.audioMessage.seconds || null
    };
    hasContent = true;
  } else if (unwrapped.stickerMessage) {
    contextInfo = unwrapped.stickerMessage.contextInfo || null;
    media = {
      mediaType: "sticker",
      mimetype: unwrapped.stickerMessage.mimetype || "image/webp",
      fileName: null,
      sizeBytes: Number(unwrapped.stickerMessage.fileLength) || null,
      isAnimated: Boolean(unwrapped.stickerMessage.isAnimated)
    };
    hasContent = true;
  }

  if (!hasContent) {
    return { unwrapped, text: "", contextInfo: null, media: null, ignored: true };
  }

  return { unwrapped, text, contextInfo, media, ignored: false };
}

export function extractQuotedDetails(contextInfo) {
  if (!contextInfo?.stanzaId) return null;
  const inspected = inspectMessageContent(contextInfo.quotedMessage);
  return {
    id: contextInfo.stanzaId,
    senderJid: contextInfo.participant || null,
    text: inspected.text || "",
    mediaType: inspected.media?.mediaType || null,
    mimetype: inspected.media?.mimetype || null,
    fileName: inspected.media?.fileName || null,
    hasMedia: Boolean(inspected.media)
  };
}

/**
 * Lazy on-demand media downloader: only downloads bytes when requested
 * (for a triggered/active session or via wa_get_media).
 */
export async function downloadMessageMedia(sock, msg, { tempMediaDir, rootDir, logger = console }) {
  if (!msg?.message) return null;
  const messageContent = unwrapMessageContent(msg.message);
  if (!messageContent) return null;

  const contentType = getContentType(messageContent);
  const supported = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"];
  if (!supported.includes(contentType)) return null;

  const mediaObj = messageContent[contentType];
  if (!mediaObj) return null;

  const declaredSize = Number(mediaObj.fileLength) || 0;
  if (declaredSize > MAX_FILE_BYTES) {
    throw new Error(`Media exceeds 25 MB safety limit (${declaredSize} bytes)`);
  }

  if (!fs.existsSync(tempMediaDir)) {
    fs.mkdirSync(tempMediaDir, { recursive: true });
  }

  const buffer = await downloadMediaMessage(
    msg,
    "buffer",
    {},
    { logger: undefined, reuploadRequest: sock?.updateMediaMessage }
  );

  if (!buffer || buffer.length === 0) return null;
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error(`Downloaded media exceeds 25 MB safety limit (${buffer.length} bytes)`);
  }

  const mediaId = `med_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const mimetype = mediaObj.mimetype || "application/octet-stream";
  const ext = getExtension(mimetype, contentType === "imageMessage" ? ".jpg" : ".bin");
  const sanitizedFileName = mediaObj.fileName
    ? mediaObj.fileName.replace(/[^a-zA-Z0-9._-]/g, "_")
    : `${mediaId}${ext}`;

  const fullPath = path.join(tempMediaDir, `${mediaId}_${sanitizedFileName}`);
  fs.writeFileSync(fullPath, buffer);

  const relativePath = rootDir
    ? path.relative(rootDir, fullPath).replace(/\\/g, "/")
    : fullPath;

  return {
    mediaId,
    messageId: msg.key?.id || "",
    mediaType: contentType.replace("Message", ""),
    mimetype,
    fileName: sanitizedFileName,
    filePath: relativePath,
    absolutePath: fullPath,
    sizeBytes: buffer.length
  };
}

/**
 * Runs ffmpeg asynchronously (non-blocking) with a hard timeout so Baileys socket
 * never freezes during sticker or voice-note transcoding.
 */
export function runFfmpegAsync(args, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stderr?.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 2000) stderr = stderr.slice(-1000);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg spawn error: ${err.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
      if (code !== 0) return reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
      resolve();
    });
  });
}

export async function convertToStickerWebpAsync(inputPath, tempDir) {
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  const outPath = path.join(tempDir, `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.webp`);
  try {
    await runFfmpegAsync([
      "-y",
      "-i",
      inputPath,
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
      outPath
    ]);
    const buf = fs.readFileSync(outPath);
    return buf;
  } finally {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {}
  }
}

export async function convertToVoiceNoteOpusAsync(inputPath, tempDir) {
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  const outPath = path.join(tempDir, `ptt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ogg`);
  try {
    await runFfmpegAsync([
      "-y",
      "-i",
      inputPath,
      "-vn",
      "-c:a",
      "libopus",
      "-b:a",
      "48k",
      "-vbr",
      "on",
      "-compression_level",
      "10",
      outPath
    ]);
    const buf = fs.readFileSync(outPath);
    return buf;
  } finally {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {}
  }
}

export function cleanupTempMedia({ tempMediaDir, ttlHours = 24, maxMb = 200 }) {
  if (!fs.existsSync(tempMediaDir)) return { deletedCount: 0, freedBytes: 0 };
  const now = Date.now();
  const ttlMs = ttlHours * 60 * 60 * 1000;
  const maxBytes = maxMb * 1024 * 1024;

  const items = [];
  let totalBytes = 0;
  for (const name of fs.readdirSync(tempMediaDir)) {
    if (name === ".gitkeep" || name === "index.jsonl") continue;
    const fullPath = path.join(tempMediaDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      items.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      totalBytes += stat.size;
    } catch {}
  }

  const toDelete = new Set();
  let freedBytes = 0;

  for (const item of items) {
    if (now - item.mtimeMs > ttlMs) {
      toDelete.add(item.path);
      freedBytes += item.size;
      totalBytes -= item.size;
    }
  }

  if (totalBytes > maxBytes) {
    const remaining = items
      .filter((i) => !toDelete.has(i.path))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of remaining) {
      if (totalBytes <= maxBytes * 0.75) break;
      toDelete.add(item.path);
      freedBytes += item.size;
      totalBytes -= item.size;
    }
  }

  for (const p of toDelete) {
    try {
      fs.unlinkSync(p);
    } catch {}
  }

  return { deletedCount: toDelete.size, freedBytes };
}
