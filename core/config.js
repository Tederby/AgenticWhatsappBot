import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseList(val) {
  if (!val || typeof val !== "string") return [];
  return val
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export const config = {
  // Bot operating parameters
  botMode: (process.env.BOT_MODE || "self").toLowerCase(),
  ownerJids: parseList(process.env.OWNER_JIDS),
  ownerLids: parseList(process.env.OWNER_LIDS),
  botJids: parseList(process.env.BOT_JIDS),

  // Trigger controls
  triggerPrefix: process.env.TRIGGER_PREFIX || "!agent",
  allowMentionTrigger: process.env.ALLOW_MENTION_TRIGGER !== "false",
  allowOwnerDmDirect: process.env.ALLOW_OWNER_DM_DIRECT !== "false",
  analyzeNonOwner: process.env.ANALYZE_NON_OWNER === "true",
  groupCooldownMs: Number.parseInt(process.env.GROUP_COOLDOWN_MS, 10) || 3000,
  userCooldownMs: Number.parseInt(process.env.USER_COOLDOWN_MS, 10) || 5000,
  queueTtlMs: Number.parseInt(process.env.QUEUE_TTL_MS, 10) || 120000,
  maxQueueSize: Number.parseInt(process.env.MAX_QUEUE_SIZE, 10) || 10,
  maxConcurrentWorkers: Number.parseInt(process.env.MAX_CONCURRENT_WORKERS, 10) || 3,

  // Pairing parameters
  pairingPhoneNumber: (process.env.PAIRING_PHONE_NUMBER || "").replace(/\D/g, "") || null,

  // CLI & Agent execution parameters (uses existing CLI auth directly)
  agyBin: process.env.AGY_BIN || "agy",

  // Multi-tier model configurations
  // Tier 1: Fast Interactive Dispatcher (Instant ack & triage)
  dispatcherModel: process.env.DISPATCHER_MODEL || process.env.AGY_MODEL || "gemini-3.8-flash",
  dispatcherEffort: process.env.DISPATCHER_EFFORT || "low",
  dispatcherTimeoutMs: Number.parseInt(process.env.DISPATCHER_TIMEOUT_MS, 10) || 60000,

  // Tier 2: Deep Sandbox Specialist (Code, tools, scraper, media)
  workerModel: process.env.WORKER_MODEL || process.env.AGY_MODEL || "gemini-3.8-flash",
  workerEffort: process.env.WORKER_EFFORT || "medium",
  workerTimeoutMs: Number.parseInt(process.env.WORKER_TIMEOUT_MS, 10) || 300000,

  // Tier 3: Supervisor Compactor & Memory Auditor (Offline, no WA messaging)
  supervisorModel: process.env.SUPERVISOR_MODEL || process.env.AGY_MODEL || "gemini-3.8-flash",
  supervisorEffort: process.env.SUPERVISOR_EFFORT || "low",

  // Backward compatibility alias
  agyModel: process.env.AGY_MODEL || "gemini-3.8-flash",
  agyEffort: process.env.AGY_EFFORT || "medium",

  maxSessionTurns: Number.parseInt(process.env.MAX_SESSION_TURNS, 10) || 10,
  idlePurgeMs: Number.parseInt(process.env.IDLE_PURGE_MS, 10) || 600000,
  overviewMaxChars: Number.parseInt(process.env.OVERVIEW_MAX_CHARS, 10) || 2000,
  autoRollbackOnCrash: process.env.AUTO_ROLLBACK_ON_CRASH === "true",
  logLevel: process.env.LOG_LEVEL || "info",

  // Brain & Session Cleanliness
  cleanupAgyHistory: process.env.CLEANUP_AGY_HISTORY !== "false",
  historyRetentionHours: Number.parseInt(process.env.HISTORY_RETENTION_HOURS, 10) || 24,

  // Network & Bridge parameters
  internalBridgePort: Number.parseInt(process.env.INTERNAL_BRIDGE_PORT, 10) || 39173,

  // Resolved filesystem paths
  rootDir: ROOT_DIR,
  authDir: path.join(ROOT_DIR, "auth_info"),
  sandboxDir: path.join(ROOT_DIR, "sandbox"),
  runsDir: path.join(ROOT_DIR, "sandbox", "runs"),
  payloadsDir: path.join(ROOT_DIR, "sandbox", "payloads"),
  tempMediaDir: path.join(ROOT_DIR, "temp", "media"),
  logsDir: path.join(ROOT_DIR, "logs"),
  overviewPath: path.join(ROOT_DIR, "overview.md"),
  overviewTemplatePath: path.join(ROOT_DIR, "overview.template.md"),
  whatsappEntryPath: path.join(ROOT_DIR, "whatsapp", "index.js"),
  compactorPath: path.join(ROOT_DIR, "core", "compactor.js")
};

export default config;
