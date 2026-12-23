import dotenv from "dotenv";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Load .env silently so stdout stays clean for MCP / CLI framing
dotenv.config({ quiet: true });

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function parseList(val, fallback = []) {
  if (!val || typeof val !== "string") return [...fallback];
  const items = val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...fallback];
}

function parseLowerList(val, fallback = []) {
  return Array.from(new Set(parseList(val, fallback).map((s) => s.toLowerCase())));
}

function parseBool(val, defaultValue) {
  if (val === undefined || val === null || val === "") return defaultValue;
  const s = String(val).trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(s)) return true;
  if (["false", "0", "no", "off"].includes(s)) return false;
  return defaultValue;
}

function parseIntSafe(val, defaultValue, min = 0) {
  if (val === undefined || val === null || val === "") return defaultValue;
  const n = Number.parseInt(String(val), 10);
  if (!Number.isFinite(n) || n < min) return defaultValue;
  return n;
}

function parseZeroOrMinIntSafe(val, defaultValue, minPositive = 10000) {
  if (val === undefined || val === null || val === "") return defaultValue;
  const n = Number.parseInt(String(val), 10);
  if (!Number.isFinite(n)) return defaultValue;
  if (n === 0) return 0;
  if (n < minPositive) return defaultValue;
  return n;
}

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MODEL_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;

/**
 * Normalizes a (model, effort) pair so `agy` never receives conflicting
 * `--model <name-with-effort-suffix> --effort <different-effort>` arguments.
 *
 * - Models whose ID already encodes an effort suffix (e.g. `gemini-4-neon-high`)
 *   omit `--effort` (`effort: null`) by default.
 * - If `preferExplicitEffort` is true and the caller explicitly passed a DIFFERENT
 *   effort alongside a suffixed model (e.g. `!model gemini-4-neon-high low`), the
 *   embedded suffix is stripped to the base model (`gemini-4-neon`) with `effort: "low"`.
 */
export function normalizeModelSelection(model, effort = null, { preferExplicitEffort = false } = {}) {
  const cleanModel = typeof model === "string" ? model.trim() : "";
  const rawEffort = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  const cleanEffort = VALID_EFFORTS.includes(rawEffort) ? rawEffort : null;

  if (!cleanModel) {
    return { model: null, effort: cleanEffort };
  }

  const suffixMatch = cleanModel.match(MODEL_EFFORT_SUFFIX_RE);
  if (suffixMatch) {
    const baseModel = suffixMatch[1];
    const embeddedEffort = suffixMatch[2].toLowerCase();
    if (preferExplicitEffort && cleanEffort && cleanEffort !== embeddedEffort && baseModel) {
      return { model: baseModel, effort: cleanEffort };
    }
    return { model: cleanModel, effort: null };
  }

  return { model: cleanModel, effort: cleanEffort };
}

/**
 * Parses `!model <name> [effort]` arguments without injecting a fallback effort.
 */
export function parseModelCommandArgs(parts = []) {
  const rawModel = String(parts[0] || "").trim();
  const rawEffort = String(parts[1] || "").trim().toLowerCase();
  const explicitEffort = VALID_EFFORTS.includes(rawEffort) ? rawEffort : null;
  return normalizeModelSelection(rawModel, explicitEffort, {
    preferExplicitEffort: Boolean(explicitEffort)
  });
}

/**
 * Resolves the effective (model, effort) for a chat without leaking global defaultEffort
 * onto per-chat model overrides.
 */
export function resolveChatModel(chatSettings, cfg = config) {
  const hasOverride = Boolean(chatSettings?.model && String(chatSettings.model).trim());
  if (hasOverride) {
    const normalized = normalizeModelSelection(chatSettings.model, chatSettings.effort ?? null);
    return { ...normalized, isOverride: true };
  }
  const normalized = normalizeModelSelection(cfg.defaultModel, cfg.defaultEffort ?? null);
  return { ...normalized, isOverride: false };
}

export function formatModelLabel(model, effort = null) {
  const normalized = normalizeModelSelection(model, effort);
  if (!normalized.model) return "(unset)";
  return normalized.effort ? `${normalized.model} (effort: ${normalized.effort})` : normalized.model;
}

/**
 * Parses a human-friendly duration string (for `!ttl` command) into milliseconds.
 * - `0`, `off`, `none`, `disable`, `unlimited`, `inf` -> 0 (disabled / pure LRU)
 * - `<n>s`, `<n>m`, `<n>h`, `<n>d` -> corresponding ms
 * - bare positive number `<n>` -> treated as minutes (e.g. `15` -> 15 minutes)
 * Returns `null` if invalid.
 */
export function parseDurationMs(raw, { minPositiveMs = 10000, maxMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (["0", "off", "none", "disable", "disabled", "unlimited", "inf", "infinite", "mati"].includes(s)) {
    return 0;
  }
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|detik|m|min|menit|h|hr|jam|d|hari)?$/);
  if (!m) return null;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  if (val === 0) return 0;

  const unit = m[2] || "m"; // bare number defaults to minutes for WhatsApp ergonomics
  let mult = 60000;
  if (unit === "ms") mult = 1;
  else if (["s", "sec", "detik"].includes(unit)) mult = 1000;
  else if (["m", "min", "menit"].includes(unit)) mult = 60000;
  else if (["h", "hr", "jam"].includes(unit)) mult = 3600000;
  else if (["d", "hari"].includes(unit)) mult = 86400000;

  const ms = Math.round(val * mult);
  if (ms < minPositiveMs || ms > maxMs) return null;
  return ms;
}

export function formatDurationLabel(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "off (LRU)";
  if (n % 86400000 === 0) return `${n / 86400000} hari`;
  if (n % 3600000 === 0) return `${n / 3600000} jam`;
  if (n % 60000 === 0) return `${n / 60000} menit`;
  if (n >= 60000) {
    const mins = Math.floor(n / 60000);
    const secs = Math.round((n % 60000) / 1000);
    return secs > 0 ? `${mins}m ${secs}d` : `${mins} menit`;
  }
  return `${Math.round(n / 1000)} detik`;
}

const ZeroOrMinMs = (min) =>
  z
    .number()
    .int()
    .refine((v) => v === 0 || v >= min, { message: `Must be 0 (disabled) or >= ${min}` });

const ConfigSchema = z.object({
  botMode: z.enum(["auto", "self", "dedicated"]),
  ownerJids: z.array(z.string()),
  ownerLids: z.array(z.string()),
  modJids: z.array(z.string()),
  modLids: z.array(z.string()),
  botJids: z.array(z.string()),

  commandPrefixes: z.array(z.string().min(1)).min(1),
  aiTriggerWords: z.array(z.string().min(1)).min(1),
  adminTriggerWords: z.array(z.string().min(1)).min(1),
  sharedAdminTriggerWords: z.array(z.string().min(1)).min(1),
  modTriggerWords: z.array(z.string().min(1)).min(1),
  allowMentionTrigger: z.boolean(),
  allowOwnerDmDirect: z.boolean(),

  pairingPhoneNumber: z.string().nullable(),

  agyBin: z.string().min(1),
  defaultModel: z.string().min(1),
  defaultEffort: z.enum(["low", "medium", "high", "xhigh", "max"]).nullable(),
  sessionTtlMs: ZeroOrMinMs(10000),
  coldSessionTtlMs: ZeroOrMinMs(60000),
  expiredRetentionMs: z.number().int().min(60000),
  turnTimeoutMs: ZeroOrMinMs(10000),
  sandboxedTurnTimeoutMs: ZeroOrMinMs(10000),
  turnInactivityTimeoutMs: ZeroOrMinMs(10000),
  maxActiveSessions: z.number().int().min(1).max(20),
  maxTotalSessions: z.number().int().min(1).max(50),
  ownerReservedSessionSlots: z.number().int().min(0).max(5),
  maxSessionQueueSize: z.number().int().min(1).max(20),
  maxGlobalQueueSize: z.number().int().min(1).max(50),
  prewarmSandboxed: z.boolean(),
  prewarmOwner: z.boolean(),
  prewarmMod: z.boolean(),

  playwrightProxyEnabled: z.boolean(),
  playwrightProxyPort: z.number().int().min(1024).max(65535),
  playwrightInternalPort: z.number().int().min(1024).max(65535),
  playwrightIdleTtlMs: z.number().int().min(10000),
  playwrightBin: z.string().min(1),

  enableLiveStatusBubble: z.boolean(),
  thinkingBubbleDelayMs: z.number().int().min(500),
  statusEditThrottleMs: z.number().int().min(1000),
  statusBubbleBuriedThreshold: z.number().int().min(0),
  statusBubbleMaxEditAgeMs: z.number().int().min(0),
  userCooldownMs: z.number().int().min(0),

  agyHistoryMode: z.enum(["auto", "manual"]),
  cleanupAgyHistory: z.boolean(),
  historyRetentionHours: z.number().int().min(1),

  tempMediaTtlHours: z.number().int().min(1),
  tempMediaMaxMb: z.number().int().min(10),

  sandboxRoMode: z.enum(["broad", "curated"]),
  sandboxReadonlyPaths: z.array(z.string()),
  sandboxUseOsSandbox: z.boolean(),
  workerUid: z.number().int().min(1).nullable(),
  workerGid: z.number().int().min(1).nullable(),
  ownerAlertsEnabled: z.boolean(),
  ownerAlertThrottleMs: z.number().int().min(1000),

  approvalDefaultTtlMs: z.number().int().min(60000).max(24 * 60 * 60 * 1000),
  approvalMaxPendingPerChat: z.number().int().min(1).max(50),
  approvalMaxPendingGlobal: z.number().int().min(1).max(200),

  defaultGroupStatusPolicy: z.enum(["members", "admins", "disabled"]),
  groupStatusUserCooldownMs: z.number().int().min(0),
  groupStatusChatHourlyLimit: z.number().int().min(1),

  maxMemoriesPerChat: z.number().int().min(5).max(500),
  maxSchedulesPerUser: z.number().int().min(1).max(50),
  maxSchedulesPerChat: z.number().int().min(1).max(100),

  announcerSetupModel: z.string().min(1),
  announcerPublishModel: z.string().min(1),
  announcerSetupTriggerWords: z.array(z.string().min(1)).min(1),
  announcerSaveTriggerWords: z.array(z.string().min(1)).min(1),
  announcerOnDemandTriggerWords: z.array(z.string().min(1)).min(1),
  announcerMaxJobsPerUser: z.number().int().min(1).max(50),
  announcerMinPollIntervalMinutes: z.number().int().min(1).max(1440),
  announcerDefaultCooldownMinutes: z.number().int().min(0).max(1440),
  announcerWorkerIdleReapMs: z.number().int().min(60000),

  enableSmartReadReceipt: z.boolean(),
  defaultStickerPack: z.string().min(1),
  defaultStickerAuthor: z.string().min(1),

  internalBridgePort: z.number().int().min(1024).max(65535),
  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]),
  maxLogBytes: z.number().int().min(1024 * 1024),

  rootDir: z.string(),
  dataDir: z.string(),
  botDbPath: z.string(),
  authDbPath: z.string(),
  legacyAuthDir: z.string(),
  sentinelPath: z.string(),
  ipcSocketPath: z.string(),
  ipcSecretPath: z.string(),
  sandboxDir: z.string(),
  sessionsDir: z.string(),
  projectsDir: z.string(),
  playwrightTmpDir: z.string(),
  announcerWorkspaceDir: z.string(),
  announcerSessionsDir: z.string(),
  announcerRuntimeDir: z.string(),
  tempMediaDir: z.string(),
  logsDir: z.string()
});

export function loadConfig(env = process.env, rootDir = ROOT_DIR) {
  const dataDir = path.join(rootDir, "data");
  const rawMode = (env.BOT_MODE || "auto").trim().toLowerCase();
  const botMode = ["auto", "self", "dedicated"].includes(rawMode) ? rawMode : "auto";

  const rawDefaultModel = (
    env.DEFAULT_MODEL ||
    env.WORKER_MODEL ||
    env.AGY_MODEL ||
    "gemini-4-hydrogen-medium"
  ).trim();
  const rawEffort = (env.DEFAULT_EFFORT || env.WORKER_EFFORT || env.AGY_EFFORT || "")
    .trim()
    .toLowerCase();
  const normalizedDefault = normalizeModelSelection(rawDefaultModel, rawEffort || null);
  const defaultModel = normalizedDefault.model || "gemini-4-hydrogen-medium";
  const defaultEffort = normalizedDefault.effort;

  const rawHistoryMode = (env.AGY_HISTORY_MODE || "auto").trim().toLowerCase();
  const agyHistoryMode = rawHistoryMode === "manual" ? "manual" : "auto";

  const rawLogLevel = (env.LOG_LEVEL || "info").trim().toLowerCase();
  const logLevel = ["fatal", "error", "warn", "info", "debug", "trace"].includes(rawLogLevel)
    ? rawLogLevel
    : "info";

  const pairingDigits = (env.PAIRING_PHONE_NUMBER || "").replace(/\D/g, "");

  // Support legacy TRIGGER_PREFIX alongside new COMMAND_PREFIXES + AI_TRIGGER_WORDS
  const commandPrefixes = parseList(env.COMMAND_PREFIXES, ["!", ".", "/"]);
  const aiTriggerWords = parseLowerList(env.AI_TRIGGER_WORDS, ["agent", "ai"]);
  const adminTriggerWords = parseLowerList(env.ADMIN_TRIGGER_WORDS, ["admin"]);
  const sharedAdminTriggerWords = parseLowerList(env.SHARED_ADMIN_TRIGGER_WORDS, [
    "eai",
    "eagent",
    "sadmin",
    "sudo"
  ]);
  const modTriggerWords = parseLowerList(env.MOD_TRIGGER_WORDS, ["eai", "eagent"]);

  const parseOptionalUid = (val) => {
    if (val === undefined || val === null || String(val).trim() === "") return null;
    const n = Number.parseInt(String(val).trim(), 10);
    return Number.isFinite(n) && n >= 1 ? n : null;
  };

  const candidate = {
    botMode,
    ownerJids: parseLowerList(env.OWNER_JIDS, []),
    ownerLids: parseLowerList(env.OWNER_LIDS, []),
    modJids: parseLowerList(env.MOD_JIDS, []),
    modLids: parseLowerList(env.MOD_LIDS, []),
    botJids: parseLowerList(env.BOT_JIDS, []),

    commandPrefixes,
    aiTriggerWords,
    adminTriggerWords,
    sharedAdminTriggerWords,
    modTriggerWords,
    allowMentionTrigger: parseBool(env.ALLOW_MENTION_TRIGGER, false),
    allowOwnerDmDirect: parseBool(env.ALLOW_OWNER_DM_DIRECT, false),

    pairingPhoneNumber: pairingDigits || null,

    agyBin: (env.AGY_BIN || "agy").trim(),
    defaultModel,
    defaultEffort,

    sessionTtlMs: parseZeroOrMinIntSafe(env.SESSION_TTL_MS || env.IDLE_PURGE_MS, 600000, 10000),
    coldSessionTtlMs: parseZeroOrMinIntSafe(env.COLD_SESSION_TTL_MS, 24 * 60 * 60 * 1000, 60000),
    expiredRetentionMs: parseIntSafe(env.EXPIRED_RETENTION_MS, 24 * 60 * 60 * 1000, 60000),
    turnTimeoutMs: parseZeroOrMinIntSafe(env.TURN_TIMEOUT_MS || env.WORKER_TIMEOUT_MS, 1800000, 10000),
    sandboxedTurnTimeoutMs: parseZeroOrMinIntSafe(
      env.SANDBOXED_TURN_TIMEOUT_MS || env.NON_OWNER_WORKER_TIMEOUT_MS,
      900000,
      10000
    ),
    turnInactivityTimeoutMs: parseZeroOrMinIntSafe(env.TURN_INACTIVITY_TIMEOUT_MS, 300000, 10000),
    maxActiveSessions: parseIntSafe(env.MAX_ACTIVE_SESSIONS || env.MAX_WARM_SESSIONS, 4, 1),
    maxTotalSessions: parseIntSafe(env.MAX_TOTAL_SESSIONS, 10, 1),
    ownerReservedSessionSlots: parseIntSafe(env.OWNER_RESERVED_SESSION_SLOTS, 0, 0),
    maxSessionQueueSize: parseIntSafe(env.MAX_SESSION_QUEUE_SIZE, 3, 1),
    maxGlobalQueueSize: parseIntSafe(env.MAX_GLOBAL_QUEUE_SIZE, 10, 1),
    prewarmSandboxed: parseBool(env.PREWARM_SANDBOXED, false),
    prewarmOwner: parseBool(env.PREWARM_OWNER, false),
    prewarmMod: parseBool(env.PREWARM_MOD, false),

    playwrightProxyEnabled: parseBool(env.PLAYWRIGHT_MCP_PROXY_ENABLED, true),
    playwrightProxyPort: parseIntSafe(env.PLAYWRIGHT_MCP_PROXY_PORT, 39175, 1024),
    playwrightInternalPort: parseIntSafe(env.PLAYWRIGHT_MCP_INTERNAL_PORT, 39176, 1024),
    playwrightIdleTtlMs: parseIntSafe(env.PLAYWRIGHT_MCP_IDLE_TTL_MS, 5 * 60 * 1000, 10000),
    playwrightBin: (env.PLAYWRIGHT_MCP_BIN || "playwright-mcp").trim() || "playwright-mcp",

    enableLiveStatusBubble: parseBool(env.ENABLE_LIVE_STATUS_BUBBLE, true),
    thinkingBubbleDelayMs: parseIntSafe(env.THINKING_BUBBLE_DELAY_MS, 3000, 500),
    statusEditThrottleMs: parseIntSafe(env.STATUS_EDIT_THROTTLE_MS, 2500, 1000),
    statusBubbleBuriedThreshold: parseIntSafe(env.STATUS_BUBBLE_BURIED_THRESHOLD, 3, 0),
    statusBubbleMaxEditAgeMs: parseIntSafe(env.STATUS_BUBBLE_MAX_EDIT_AGE_MS, 60000, 0),
    userCooldownMs: parseIntSafe(env.USER_COOLDOWN_MS, 3000, 0),

    agyHistoryMode,
    cleanupAgyHistory: parseBool(env.CLEANUP_AGY_HISTORY, true),
    historyRetentionHours: parseIntSafe(env.HISTORY_RETENTION_HOURS, 24, 1),

    tempMediaTtlHours: parseIntSafe(env.TEMP_MEDIA_TTL_HOURS, 24, 1),
    tempMediaMaxMb: parseIntSafe(env.TEMP_MEDIA_MAX_MB, 200, 10),

    sandboxRoMode: ["broad", "curated"].includes((env.SANDBOX_RO_MODE || "broad").trim().toLowerCase())
      ? (env.SANDBOX_RO_MODE || "broad").trim().toLowerCase()
      : "broad",
    sandboxReadonlyPaths: parseList(env.SANDBOX_READONLY_PATHS, []).map((p) =>
      path.isAbsolute(p) ? p : path.resolve(rootDir, p)
    ),
    sandboxUseOsSandbox: parseBool(env.SANDBOX_USE_OS_SANDBOX, false),
    workerUid: parseOptionalUid(env.WORKER_UID),
    workerGid: parseOptionalUid(env.WORKER_GID),
    ownerAlertsEnabled: parseBool(env.OWNER_ALERTS_ENABLED, true),
    ownerAlertThrottleMs: parseIntSafe(env.OWNER_ALERT_THROTTLE_MS, 15000, 1000),

    approvalDefaultTtlMs: parseIntSafe(env.APPROVAL_TTL_MS, 20 * 60 * 1000, 60000),
    approvalMaxPendingPerChat: parseIntSafe(env.APPROVAL_MAX_PENDING_PER_CHAT, 5, 1),
    approvalMaxPendingGlobal: parseIntSafe(env.APPROVAL_MAX_PENDING_GLOBAL, 25, 1),

    defaultGroupStatusPolicy: ["members", "admins", "disabled"].includes(
      (env.DEFAULT_GROUP_STATUS_POLICY || "members").trim().toLowerCase()
    )
      ? (env.DEFAULT_GROUP_STATUS_POLICY || "members").trim().toLowerCase()
      : "members",
    groupStatusUserCooldownMs: parseIntSafe(env.GROUP_STATUS_USER_COOLDOWN_MS, 180000, 0),
    groupStatusChatHourlyLimit: parseIntSafe(env.GROUP_STATUS_CHAT_HOURLY_LIMIT, 6, 1),

    maxMemoriesPerChat: parseIntSafe(env.MAX_MEMORIES_PER_CHAT, 60, 5),
    maxSchedulesPerUser: parseIntSafe(env.MAX_SCHEDULES_PER_USER, 5, 1),
    maxSchedulesPerChat: parseIntSafe(env.MAX_SCHEDULES_PER_CHAT, 15, 1),

    announcerSetupModel: (env.ANNOUNCER_SETUP_MODEL || "gemini-4-neon-medium").trim(),
    announcerPublishModel: (env.ANNOUNCER_PUBLISH_MODEL || "gemini-4-hydrogen-medium").trim(),
    announcerSetupTriggerWords: parseLowerList(env.ANNOUNCER_SETUP_TRIGGER_WORDS, ["announcer"]),
    announcerSaveTriggerWords: parseLowerList(env.ANNOUNCER_SAVE_TRIGGER_WORDS, ["announcer-save", "aktif"]),
    announcerOnDemandTriggerWords: parseLowerList(env.ANNOUNCER_ONDEMAND_TRIGGER_WORDS, ["announce"]),
    announcerMaxJobsPerUser: parseIntSafe(env.ANNOUNCER_MAX_JOBS_PER_USER, 5, 1),
    announcerMinPollIntervalMinutes: parseIntSafe(env.ANNOUNCER_MIN_POLL_INTERVAL_MINUTES, 15, 1),
    announcerDefaultCooldownMinutes: parseIntSafe(env.ANNOUNCER_DEFAULT_COOLDOWN_MINUTES, 30, 0),
    announcerWorkerIdleReapMs: parseIntSafe(env.ANNOUNCER_WORKER_IDLE_REAP_MS, 600000, 60000),

    enableSmartReadReceipt: parseBool(env.ENABLE_SMART_READ_RECEIPT, true),
    defaultStickerPack: (env.DEFAULT_STICKER_PACK || "AgenticBot").trim() || "AgenticBot",
    defaultStickerAuthor: (env.DEFAULT_STICKER_AUTHOR || "agy").trim() || "agy",

    internalBridgePort: parseIntSafe(env.INTERNAL_BRIDGE_PORT, 39173, 1024),
    logLevel,
    maxLogBytes: parseIntSafe(env.MAX_LOG_BYTES, 10 * 1024 * 1024, 1024 * 1024),

    rootDir,
    dataDir,
    botDbPath: env.BOT_DB_PATH ? path.resolve(rootDir, env.BOT_DB_PATH) : path.join(dataDir, "bot.db"),
    authDbPath: env.AUTH_DB_PATH ? path.resolve(rootDir, env.AUTH_DB_PATH) : path.join(dataDir, "wa-auth.db"),
    legacyAuthDir: path.join(rootDir, "auth_info"),
    sentinelPath: path.join(dataDir, "logged-out.json"),
    ipcSocketPath: env.IPC_SOCKET_PATH
      ? path.resolve(rootDir, env.IPC_SOCKET_PATH)
      : path.join(dataDir, "gateway.sock"),
    ipcSecretPath: path.join(dataDir, "ipc.secret"),
    sandboxDir: path.join(rootDir, "sandbox"),
    sessionsDir: path.join(rootDir, "sandbox", "sessions"),
    projectsDir: path.join(rootDir, "sandbox", "projects"),
    playwrightTmpDir: path.join(rootDir, "sandbox", "playwright-tmp"),
    announcerWorkspaceDir: path.join(rootDir, "announcer-workspace"),
    announcerSessionsDir: path.join(rootDir, "announcer-workspace", "sessions"),
    announcerRuntimeDir: path.join(rootDir, "announcer-workspace", "runtime"),
    tempMediaDir: path.join(rootDir, "temp", "media"),
    logsDir: path.join(rootDir, "logs")
  };

  return ConfigSchema.parse(candidate);
}

export function ensureDirectories(cfg = config) {
  const dirs = [
    cfg.dataDir,
    cfg.sandboxDir,
    cfg.sessionsDir,
    cfg.projectsDir,
    cfg.announcerWorkspaceDir,
    cfg.announcerSessionsDir,
    cfg.announcerRuntimeDir,
    cfg.tempMediaDir,
    cfg.logsDir
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

/**
 * Loads or generates a persistent 256-bit shared secret for local IPC authentication
 * between wa-gateway and agent-daemon (file mode 0600).
 */
export function ensureIpcSecret(cfg = config, env = process.env) {
  if (env.IPC_SHARED_SECRET && env.IPC_SHARED_SECRET.trim().length >= 16) {
    return env.IPC_SHARED_SECRET.trim();
  }
  ensureDirectories(cfg);
  try {
    if (fs.existsSync(cfg.ipcSecretPath)) {
      const existing = fs.readFileSync(cfg.ipcSecretPath, "utf-8").trim();
      if (existing.length >= 16) return existing;
    }
  } catch {}
  const secret = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(cfg.ipcSecretPath, secret + "\n", { encoding: "utf-8", mode: 0o600 });
  return secret;
}

export const MODEL_SHORTCUTS = {
  low: { model: "gemini-4-hydrogen-low", effort: null },
  medium: { model: "gemini-4-hydrogen-medium", effort: null },
  high: { model: "gemini-4-hydrogen-high", effort: null }
};

export const config = loadConfig();
export default config;
