import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEF_MEDIA_HOST, downloadMediaMessage, getContentType } from "@whiskeysockets/baileys";

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB safety limit
const DEFAULT_MEDIA_HOST = DEF_MEDIA_HOST || "mmg.whatsapp.net";
const PLACEHOLDER_MEDIA_HOSTS = new Set(["a.whatsapp.net"]);
const REUPLOAD_STATUS_CODES = new Set([404, 410]);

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
      seconds: unwrapped.videoMessage.seconds || null,
      gifPlayback: Boolean(unwrapped.videoMessage.gifPlayback)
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

export function extractMediaHost(url) {
  if (!url || typeof url !== "string") return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/**
 * WhatsApp Web / linked devices (typically `3EB0...` message IDs) often send
 * a bare stub URL such as `https://a.whatsapp.net` alongside a valid `directPath`.
 * Baileys extracts `a.whatsapp.net` as the download host, causing `fetch failed` (ENOTFOUND).
 */
export function isPlaceholderMediaUrl(url) {
  if (!url || typeof url !== "string") return true;
  try {
    const parsed = new URL(url);
    const host = (parsed.hostname || "").toLowerCase();
    if (!host || PLACEHOLDER_MEDIA_HOSTS.has(host)) return true;
    const hasPath = parsed.pathname && parsed.pathname !== "/";
    if (!hasPath && !parsed.search) return true;
    return false;
  } catch {
    return true;
  }
}

export function extractErrorCauseSummary(err) {
  if (!err || typeof err !== "object") return null;
  const cause = err.cause;
  if (!cause) return null;
  if (typeof cause === "string") return cause;
  const parts = [];
  if (cause.code) parts.push(String(cause.code));
  if (cause.message && (!cause.code || !String(cause.message).includes(String(cause.code)))) {
    parts.push(String(cause.message));
  } else if (cause.message) {
    return String(cause.message);
  }
  if (parts.length > 0) return parts.join(": ");
  return String(cause);
}

export function getMediaErrorStatusCode(err) {
  if (!err || typeof err !== "object") return null;
  if (typeof err.output?.statusCode === "number") return err.output.statusCode;
  if (typeof err.status === "number") return err.status;
  if (typeof err.statusCode === "number") return err.statusCode;
  return null;
}

export function formatMediaDownloadError(err) {
  if (!err) return "Unknown media download error";
  const base = err instanceof Error ? err.message : String(err);
  const statusCode = getMediaErrorStatusCode(err);
  const causeSummary = extractErrorCauseSummary(err);
  const extras = [];
  if (statusCode && !base.includes(String(statusCode))) {
    extras.push(`HTTP ${statusCode}`);
  }
  if (causeSummary && !base.includes(causeSummary)) {
    extras.push(causeSummary);
  }
  return extras.length > 0 ? `${base} (${extras.join("; ")})` : base;
}

export function createBaileysMediaLogger(logger = console) {
  if (logger && typeof logger.child === "function") {
    try {
      const child = logger.child({ module: "baileys-media" });
      if (child && typeof child.info === "function") return child;
    } catch {}
  }
  const base = logger || console;
  const noop = () => {};
  return {
    level: base.level || "info",
    info: typeof base.info === "function" ? base.info.bind(base) : console.info.bind(console),
    warn: typeof base.warn === "function" ? base.warn.bind(base) : console.warn.bind(console),
    error: typeof base.error === "function" ? base.error.bind(base) : console.error.bind(console),
    debug: typeof base.debug === "function" ? base.debug.bind(base) : noop,
    trace: typeof base.trace === "function" ? base.trace.bind(base) : noop,
    child() {
      return this;
    }
  };
}

function getUnwrappedMediaObj(msg) {
  const unwrapped = unwrapMessageContent(msg?.message);
  if (!unwrapped) return null;
  const ct = getContentType(unwrapped);
  return ct ? unwrapped[ct] || null : null;
}

/**
 * Lazy on-demand media downloader: only downloads bytes when requested
 * (for a triggered/active session or via wa_get_media).
 */
export async function downloadMessageMedia(
  sock,
  msg,
  { tempMediaDir, rootDir, logger = console, downloader = downloadMediaMessage }
) {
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

  const messageId = msg.key?.id || "";
  const mediaUrl = mediaObj.url || null;
  const directPath = mediaObj.directPath || null;
  const rawHost = extractMediaHost(mediaUrl);
  const hasDirectPath = Boolean(directPath);
  const useDefaultHostFirst = hasDirectPath && isPlaceholderMediaUrl(mediaUrl);
  const primaryOpts = useDefaultHostFirst ? { host: DEFAULT_MEDIA_HOST } : {};
  let usedDefaultHost = useDefaultHostFirst || rawHost === DEFAULT_MEDIA_HOST;

  const baileysLogger = createBaileysMediaLogger(logger);
  let reuploadAttempted = false;
  const reuploadRequest =
    typeof sock?.updateMediaMessage === "function"
      ? async (targetMsg) => {
          reuploadAttempted = true;
          return sock.updateMediaMessage(targetMsg);
        }
      : undefined;
  const baileysCtx = {
    logger: baileysLogger,
    reuploadRequest
  };

  if (useDefaultHostFirst) {
    logger.debug?.(
      {
        messageId,
        contentType,
        originalUrl: mediaUrl,
        overrideHost: DEFAULT_MEDIA_HOST
      },
      "[media-store] Placeholder media URL detected; forcing default WhatsApp media host"
    );
  }

  let buffer;
  let lastErr = null;
  let attemptedHost = useDefaultHostFirst ? DEFAULT_MEDIA_HOST : rawHost || DEFAULT_MEDIA_HOST;

  try {
    buffer = await downloader(msg, "buffer", primaryOpts, baileysCtx);
  } catch (err) {
    lastErr = err;
    logger.warn?.(
      {
        messageId,
        contentType,
        mediaUrl,
        directPath,
        attemptedHost,
        statusCode: getMediaErrorStatusCode(err),
        cause: extractErrorCauseSummary(err),
        error: formatMediaDownloadError(err)
      },
      "[media-store] Initial media download attempt failed"
    );

    // Fallback 1: retry against DEFAULT_MEDIA_HOST (mmg.whatsapp.net) when directPath is available
    // and the first attempt used another host from mediaObj.url.
    if (!usedDefaultHost && hasDirectPath) {
      usedDefaultHost = true;
      attemptedHost = DEFAULT_MEDIA_HOST;
      try {
        logger.info?.(
          { messageId, contentType, fallbackHost: DEFAULT_MEDIA_HOST, originalHost: rawHost },
          "[media-store] Retrying media download with default WhatsApp media host"
        );
        buffer = await downloader(msg, "buffer", { host: DEFAULT_MEDIA_HOST }, baileysCtx);
        lastErr = null;
      } catch (fallbackErr) {
        lastErr = fallbackErr;
        logger.warn?.(
          {
            messageId,
            contentType,
            mediaUrl,
            directPath,
            attemptedHost,
            statusCode: getMediaErrorStatusCode(fallbackErr),
            cause: extractErrorCauseSummary(fallbackErr),
            error: formatMediaDownloadError(fallbackErr)
          },
          "[media-store] Fallback host media download attempt failed"
        );
      }
    }

    // Fallback 2: request media re-upload via sock.updateMediaMessage on HTTP 404/410
    // (also covers Baileys 7 where Boom sets output.statusCode instead of error.status)
    // or persistent network failure when directPath/url may be stale.
    if (lastErr && reuploadRequest && !reuploadAttempted) {
      const statusCode = getMediaErrorStatusCode(lastErr);
      const isReuploadStatus = statusCode !== null && REUPLOAD_STATUS_CODES.has(statusCode);
      const isNetworkFailure = statusCode === null;
      if (isReuploadStatus || isNetworkFailure) {
        try {
          logger.info?.(
            { messageId, contentType, statusCode, reason: formatMediaDownloadError(lastErr) },
            "[media-store] Requesting media re-upload via sock.updateMediaMessage"
          );
          const refreshedMsg = (await reuploadRequest(msg)) || msg;
          const refreshedMedia = getUnwrappedMediaObj(refreshedMsg) || mediaObj;
          const retryOpts =
            refreshedMedia?.directPath && isPlaceholderMediaUrl(refreshedMedia?.url)
              ? { host: DEFAULT_MEDIA_HOST }
              : {};
          attemptedHost =
            retryOpts.host || extractMediaHost(refreshedMedia?.url) || DEFAULT_MEDIA_HOST;
          buffer = await downloader(refreshedMsg, "buffer", retryOpts, baileysCtx);
          lastErr = null;
        } catch (reuploadErr) {
          logger.warn?.(
            {
              messageId,
              contentType,
              mediaUrl,
              directPath,
              attemptedHost,
              statusCode: getMediaErrorStatusCode(reuploadErr),
              cause: extractErrorCauseSummary(reuploadErr),
              error: formatMediaDownloadError(reuploadErr)
            },
            "[media-store] Media re-upload retry failed"
          );
          lastErr = reuploadErr;
        }
      }
    }
  }

  if (lastErr) {
    const detailedMessage = formatMediaDownloadError(lastErr);
    logger.error?.(
      {
        messageId,
        contentType,
        mediaUrl,
        directPath,
        attemptedHost,
        statusCode: getMediaErrorStatusCode(lastErr),
        cause: extractErrorCauseSummary(lastErr),
        error: detailedMessage
      },
      "[media-store] Media download failed after all retries"
    );
    throw new Error(detailedMessage, { cause: lastErr });
  }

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
    messageId,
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

/**
 * Converts a `.gif` or non-MP4 video asynchronously via ffmpeg into a silent,
 * WhatsApp-compliant H.264/yuv420p MP4 suitable for `gifPlayback: true`.
 */
export async function convertToGifMp4Async(inputPath, tempDir) {
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  const outPath = path.join(tempDir, `gif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp4`);
  try {
    await runFfmpegAsync([
      "-y",
      "-i",
      inputPath,
      "-movflags",
      "+faststart",
      "-pix_fmt",
      "yuv420p",
      "-vf",
      "scale=max(2\\,trunc(iw/2)*2):max(2\\,trunc(ih/2)*2)",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "24",
      "-an",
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

/**
 * Builds a WhatsApp-compliant TIFF Little-Endian EXIF buffer carrying sticker pack metadata.
 */
export function buildWhatsAppStickerExif({
  packName = "AgenticBot",
  author = "agy",
  emojis = [],
  packId = null
} = {}) {
  const metadata = {
    "sticker-pack-id": packId || `com.agenticbot.${crypto.randomBytes(6).toString("hex")}`,
    "sticker-pack-name": String(packName || "AgenticBot").slice(0, 64),
    "sticker-pack-publisher": String(author || "agy").slice(0, 64),
    emojis: Array.isArray(emojis) && emojis.length > 0 ? emojis.slice(0, 5).map(String) : ["🤖"]
  };
  const jsonBuf = Buffer.from(JSON.stringify(metadata), "utf-8");
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF magic ("II*\0")
    0x08, 0x00, 0x00, 0x00, // Offset to first IFD (8)
    0x01, 0x00,             // Number of directory entries (1)
    0x41, 0x57,             // WhatsApp EXIF tag 0x5741
    0x07, 0x00,             // Type: UNDEFINED (7)
    0x00, 0x00, 0x00, 0x00, // Count (JSON byte length, filled below)
    0x16, 0x00, 0x00, 0x00  // Offset to payload (22)
  ]);
  exifHeader.writeUInt32LE(jsonBuf.length, 14);
  return Buffer.concat([exifHeader, jsonBuf]);
}

function parseWebpCanvasInfo(chunks) {
  for (const ch of chunks) {
    if (ch.type === "VP8 " && ch.data.length >= 10) {
      // Lossy VP8 keyframe starts with 3-byte frame tag + 0x9d 0x01 0x2a signature
      if (ch.data[3] === 0x9d && ch.data[4] === 0x01 && ch.data[5] === 0x2a) {
        const width = ch.data.readUInt16LE(6) & 0x3fff;
        const height = ch.data.readUInt16LE(8) & 0x3fff;
        return { width: width || 512, height: height || 512, hasAlpha: false };
      }
    }
    if (ch.type === "VP8L" && ch.data.length >= 5 && ch.data[0] === 0x2f) {
      const bits = ch.data.readUInt32LE(1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      const hasAlpha = Boolean((bits >>> 28) & 1);
      return { width: width || 512, height: height || 512, hasAlpha };
    }
  }
  return { width: 512, height: 512, hasAlpha: true };
}

function writeUInt24LE(buf, value, offset) {
  const v = Math.max(0, Math.min(0xffffff, value));
  buf[offset] = v & 0xff;
  buf[offset + 1] = (v >>> 8) & 0xff;
  buf[offset + 2] = (v >>> 16) & 0xff;
}

/**
 * Pure-JS RIFF/WebP EXIF chunk injector (zero external dependencies like webpmux).
 * Supports VP8, VP8L, and extended VP8X (including animated stickers).
 * Safely returns the original buffer if the input is not a valid WebP RIFF container.
 */
export function injectWebpStickerExif(webpBuffer, options = {}) {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 16) return webpBuffer;
  if (webpBuffer.toString("ascii", 0, 4) !== "RIFF" || webpBuffer.toString("ascii", 8, 12) !== "WEBP") {
    return webpBuffer;
  }

  const chunks = [];
  let offset = 12;
  while (offset + 8 <= webpBuffer.length) {
    const type = webpBuffer.toString("ascii", offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > webpBuffer.length) return webpBuffer; // Malformed chunk -> safe fallback
    if (type !== "EXIF") {
      chunks.push({ type, data: webpBuffer.subarray(dataStart, dataEnd) });
    }
    offset = dataEnd + (size % 2); // RIFF chunks are padded to even boundaries
  }

  if (chunks.length === 0) return webpBuffer;

  const vp8xIdx = chunks.findIndex((c) => c.type === "VP8X");
  if (vp8xIdx >= 0 && chunks[vp8xIdx].data.length >= 10) {
    const vp8xCopy = Buffer.from(chunks[vp8xIdx].data);
    vp8xCopy[0] |= 0x08; // Set EXIF metadata flag bit
    chunks[vp8xIdx] = { type: "VP8X", data: vp8xCopy };
  } else {
    const { width, height, hasAlpha } = parseWebpCanvasInfo(chunks);
    const hasAlphChunk = chunks.some((c) => c.type === "ALPH");
    const hasAnimChunk = chunks.some((c) => c.type === "ANIM");
    const vp8x = Buffer.alloc(10);
    let flags = 0x08; // EXIF
    if (hasAlpha || hasAlphChunk) flags |= 0x10;
    if (hasAnimChunk) flags |= 0x02;
    vp8x[0] = flags;
    writeUInt24LE(vp8x, width - 1, 4);
    writeUInt24LE(vp8x, height - 1, 7);
    chunks.unshift({ type: "VP8X", data: vp8x });
  }

  const exifData = buildWhatsAppStickerExif(options);
  chunks.push({ type: "EXIF", data: exifData });

  const parts = [Buffer.from("RIFF\x00\x00\x00\x00WEBP", "binary")];
  let bodySize = 4; // "WEBP"
  for (const ch of chunks) {
    const header = Buffer.alloc(8);
    header.write(ch.type, 0, 4, "ascii");
    header.writeUInt32LE(ch.data.length, 4);
    parts.push(header, ch.data);
    bodySize += 8 + ch.data.length;
    if (ch.data.length % 2 === 1) {
      parts.push(Buffer.from([0x00]));
      bodySize += 1;
    }
  }

  const output = Buffer.concat(parts);
  output.writeUInt32LE(bodySize, 4);
  return output;
}
