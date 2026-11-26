import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import config from "./config.js";

function rotateIfOversized(filePath, maxBytes) {
  try {
    if (!fs.existsSync(filePath)) return;
    const stat = fs.statSync(filePath);
    if (stat.size >= maxBytes) {
      const backup = `${filePath}.1`;
      if (fs.existsSync(backup)) {
        fs.unlinkSync(backup);
      }
      fs.renameSync(filePath, backup);
    }
  } catch {
    // Non-fatal rotation skip
  }
}

/**
 * Creates a Pino structured logger that writes to process.stderr (never stdout)
 * and appends structured JSON lines to a dedicated log file with size-based rotation.
 */
export function createLogger(serviceName, options = {}) {
  const level = (options.level || config.logLevel || "info").toLowerCase();
  const logsDir = options.logsDir || config.logsDir;
  const maxBytes = options.maxBytes || config.maxLogBytes || 10 * 1024 * 1024;
  const logFile = options.logFile || path.join(logsDir, `${serviceName}.jsonl`);

  const streams = [{ stream: process.stderr, level }];

  if (options.enableFile !== false) {
    try {
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }
      rotateIfOversized(logFile, maxBytes);
      const fileStream = fs.createWriteStream(logFile, { flags: "a" });
      streams.push({ stream: fileStream, level });
    } catch {
      // Fallback to stderr only if filesystem is read-only
    }
  }

  return pino(
    {
      level,
      base: { service: serviceName, pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime
    },
    pino.multistream(streams)
  );
}

export default createLogger;
