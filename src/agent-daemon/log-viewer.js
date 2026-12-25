import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CHAT_LINES = 25;
export const DEFAULT_FILE_LINES = 120;
export const MAX_LOG_LINES = 500;
export const MAX_INLINE_CHARS = 3400;
const DEFAULT_TAIL_BYTES = 256 * 1024; // 256 KB per log file

const LEVEL_MAP = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  warning: 40,
  error: 50,
  err: 50,
  fatal: 60
};

const LEVEL_LABEL = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL"
};

const SERVICE_SHORT = {
  "wa-gateway": "gw",
  "agent-daemon": "daemon"
};

const IGNORED_EXTRA_KEYS = new Set(["level", "time", "pid", "hostname", "v", "service", "msg", "module"]);

/**
 * Parses flexible `!logs` arguments in any order:
 *   `!logs`                         -> both services, warn+, 25 lines, inline
 *   `!logs gateway 40`              -> wa-gateway, info+, 40 lines
 *   `!logs daemon error 30`         -> agent-daemon, error+, 30 lines
 *   `!logs gateway sendMessagesAgain` -> wa-gateway, info+, substring filter
 *   `!logs daemon 200 --file`       -> agent-daemon, 200 lines, forced .txt file
 */
export function parseLogsArgs(rawArgs = "") {
  const tokens = String(rawArgs || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let targetKey = null; // "gateway" | "daemon" | "all"
  let explicitLines = null;
  let explicitLevel = null;
  let asFile = false;
  const queryParts = [];

  for (const tok of tokens) {
    const low = tok.toLowerCase();

    if (low === "--file" || low === "-f" || low === "--txt") {
      asFile = true;
      continue;
    }

    if (!targetKey && (low === "gateway" || low === "gw" || low === "wa-gateway")) {
      targetKey = "gateway";
      continue;
    }
    if (!targetKey && (low === "daemon" || low === "agent" || low === "agent-daemon")) {
      targetKey = "daemon";
      continue;
    }
    if (!targetKey && (low === "all" || low === "both")) {
      targetKey = "all";
      continue;
    }

    if (explicitLevel === null && Object.prototype.hasOwnProperty.call(LEVEL_MAP, low)) {
      explicitLevel = LEVEL_MAP[low];
      continue;
    }

    if (explicitLines === null && /^\d+$/.test(tok)) {
      const n = Number.parseInt(tok, 10);
      if (Number.isFinite(n) && n > 0) {
        explicitLines = Math.max(1, Math.min(n, MAX_LOG_LINES));
        continue;
      }
    }

    queryParts.push(tok);
  }

  const targets =
    targetKey === "gateway"
      ? ["wa-gateway"]
      : targetKey === "daemon"
      ? ["agent-daemon"]
      : ["wa-gateway", "agent-daemon"];

  const query = queryParts.join(" ").trim();
  const hasAnyFilter = Boolean(targetKey || explicitLevel !== null || explicitLines !== null || query || asFile);

  // Bare `!logs` defaults to warn+ across both services for quick incident triage.
  const minLevel = explicitLevel !== null ? explicitLevel : hasAnyFilter ? LEVEL_MAP.info : LEVEL_MAP.warn;
  const lines = explicitLines !== null ? explicitLines : asFile ? DEFAULT_FILE_LINES : DEFAULT_CHAT_LINES;

  return {
    targetKey: targetKey || "all",
    targets,
    lines,
    minLevel,
    minLevelName: LEVEL_LABEL[minLevel] || "INFO",
    query,
    asFile
  };
}

/**
 * Scrubs sensitive tokens, secrets, and auth headers before logs are sent to WhatsApp.
 */
export function redactSensitiveText(input = "") {
  return String(input || "")
    .replace(/\bBearer\s+[A-Za-z0-9._\-~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(AGY_SESSION_TOKEN|IPC_SECRET|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET)\s*[:=]\s*["']?[^\s"',}]+["']?/gi, "$1=[REDACTED]")
    .replace(/\b(AIza[0-9A-Za-z\-_]{20,}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_KEY]")
    .replace(/\b[a-f0-9]{48,}\b/gi, "[REDACTED_HEX]");
}

/**
 * Reads up to `maxBytes` from the end of a file without loading multi-MB logs into memory.
 */
export function tailFileBytes(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.size) return "";
    const readSize = Math.min(stat.size, Math.max(4096, maxBytes));
    const startOffset = Math.max(0, stat.size - readSize);
    const buffer = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buffer, 0, readSize, startOffset);
    let text = buffer.subarray(0, bytesRead).toString("utf-8");
    // Drop the potentially truncated leading line when we started mid-file
    if (startOffset > 0) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function formatWibTime(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "--:--:--";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jakarta",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs).toISOString().slice(11, 19);
  }
}

function summarizeExtraValue(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val.length > 90 ? `${val.slice(0, 87)}...` : val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (typeof val === "object") {
    if (typeof val.message === "string") {
      return val.message.length > 90 ? `${val.message.slice(0, 87)}...` : val.message;
    }
    try {
      const s = JSON.stringify(val);
      return s.length > 100 ? `${s.slice(0, 97)}...` : s;
    } catch {
      return "[obj]";
    }
  }
  return String(val);
}

/**
 * Parses a single Pino JSONL line (or raw fallback line) into a normalized log record.
 */
export function parsePinoLine(rawLine, fallbackService = "app") {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      const level = Number(obj.level) || 30;
      const parsedTime =
        typeof obj.time === "number"
          ? obj.time
          : typeof obj.time === "string"
          ? Date.parse(obj.time) || 0
          : 0;
      const service = String(obj.service || fallbackService);
      const shortSvc = SERVICE_SHORT[service] || service;
      const levelName = LEVEL_LABEL[level] || `L${level}`;
      const msg = typeof obj.msg === "string" ? obj.msg : "";

      const extras = [];
      const searchExtras = [];
      for (const [k, v] of Object.entries(obj)) {
        if (IGNORED_EXTRA_KEYS.has(k) || v === undefined || v === null || v === "") continue;
        const summary = summarizeExtraValue(v);
        if (summary) {
          searchExtras.push(`${k}=${summary}`);
          if (extras.length < 4) extras.push(`${k}=${summary}`);
        }
      }

      const body = [msg, extras.length ? `(${extras.join(" ")})` : ""].filter(Boolean).join(" ");
      const formatted = redactSensitiveText(
        `[${formatWibTime(parsedTime)}] ${levelName.padEnd(5)} [${shortSvc}] ${body || "(empty)"}`
      );

      return {
        timestamp: parsedTime,
        level,
        levelName,
        service,
        formatted,
        searchBlob: `${service} ${levelName} ${msg} ${searchExtras.join(" ")}`.toLowerCase()
      };
    } catch {
      // Fall through to plain line handling
    }
  }

  const clean = redactSensitiveText(trimmed.slice(0, 220));
  return {
    timestamp: 0,
    level: 30,
    levelName: "INFO",
    service: fallbackService,
    formatted: `[--:--:--] INFO  [${SERVICE_SHORT[fallbackService] || fallbackService}] ${clean}`,
    searchBlob: `${fallbackService} ${clean}`.toLowerCase()
  };
}

/**
 * Collects, filters, merges, and formats recent log entries from `logs/*.jsonl`.
 */
export function collectLogs({
  logsDir,
  targets = ["wa-gateway", "agent-daemon"],
  lines = DEFAULT_CHAT_LINES,
  minLevel = LEVEL_MAP.warn,
  query = "",
  maxTailBytes = DEFAULT_TAIL_BYTES
}) {
  const safeLines = Math.max(1, Math.min(Number(lines) || DEFAULT_CHAT_LINES, MAX_LOG_LINES));
  const queryLower = String(query || "").trim().toLowerCase();
  const entries = [];
  const missingFiles = [];

  for (const svc of targets) {
    const filePath = path.join(logsDir, `${svc}.jsonl`);
    if (!fs.existsSync(filePath)) {
      missingFiles.push(`${svc}.jsonl`);
      continue;
    }
    const rawChunk = tailFileBytes(filePath, maxTailBytes);
    if (!rawChunk) continue;

    const rawLines = rawChunk.split(/\r?\n/);
    for (const line of rawLines) {
      const parsed = parsePinoLine(line, svc);
      if (!parsed) continue;
      if (parsed.level < minLevel) continue;
      if (queryLower && !parsed.searchBlob.includes(queryLower)) continue;
      entries.push(parsed);
    }
  }

  if (targets.length > 1) {
    entries.sort((a, b) => a.timestamp - b.timestamp);
  }

  const sliced = entries.slice(-safeLines);
  const text = sliced.map((e) => e.formatted).join("\n");

  return {
    entries: sliced,
    totalMatched: entries.length,
    missingFiles,
    text
  };
}

/**
 * Formats an inline WhatsApp response or determines whether the payload should be sent as a `.txt` document.
 */
export function buildLogsReply({ parsedArgs, result, prefix = "!" }) {
  const targetLabel =
    parsedArgs.targetKey === "gateway"
      ? "wa-gateway"
      : parsedArgs.targetKey === "daemon"
      ? "agent-daemon"
      : "wa-gateway + agent-daemon";

  const filterDesc = [
    `level>=${parsedArgs.minLevelName}`,
    parsedArgs.query ? `filter="${parsedArgs.query}"` : null
  ]
    .filter(Boolean)
    .join(", ");

  if (!result.entries.length) {
    const missingNote =
      result.missingFiles.length > 0
        ? `\n_File log belum ada: ${result.missingFiles.join(", ")}_`
        : "";
    return {
      sendAsFile: false,
      chatText: [
        `ℹ️ Tidak ada entri log *${targetLabel}* (${filterDesc}).${missingNote}`,
        `_Contoh: \`${prefix}logs gateway 40\`, \`${prefix}logs daemon error\`, \`${prefix}logs gateway 150 --file\`_`
      ].join("\n")
    };
  }

  const header = `*📜 Logs: ${targetLabel}* (${result.entries.length} baris • ${filterDesc})`;
  const inlineText = `${header}\n\`\`\`\n${result.text}\n\`\`\``;
  const shouldSendFile = parsedArgs.asFile || inlineText.length > MAX_INLINE_CHARS;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const fileName = `logs-${parsedArgs.targetKey}-${stamp}.txt`;
  const fileContent = [
    `# AgenticWhatsappBot Logs — ${targetLabel}`,
    `# Filter: ${filterDesc} | Showing: ${result.entries.length} / ${result.totalMatched} matched tail entries`,
    `# Generated: ${new Date().toISOString()}`,
    ``,
    result.text,
    ``
  ].join("\n");

  return {
    sendAsFile: shouldSendFile,
    chatText: inlineText,
    caption: `${header}${!parsedArgs.asFile && inlineText.length > MAX_INLINE_CHARS ? "\n_(Output panjang, otomatis dikirim sebagai dokumen .txt)_" : ""}`,
    fileName,
    fileContent
  };
}
