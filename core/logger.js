import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOGS_DIR = path.join(ROOT_DIR, "logs");
const SYSTEM_LOG_FILE = path.join(LOGS_DIR, "system.jsonl");

if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

const fileStream = fs.createWriteStream(SYSTEM_LOG_FILE, { flags: "a" });
const logLevel = (process.env.LOG_LEVEL || "info").toLowerCase();

/**
 * Shared system logger:
 * Directs console output to process.stderr to prevent corrupting stdout JSON-RPC frames,
 * while simultaneously appending structured JSON log records to logs/system.jsonl.
 */
export const logger = pino(
  {
    level: logLevel,
    base: { pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime
  },
  pino.multistream([
    { stream: process.stderr, level: logLevel },
    { stream: fileStream, level: logLevel }
  ])
);

export default logger;
