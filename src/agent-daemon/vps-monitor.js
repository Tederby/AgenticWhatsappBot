import os from "node:os";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";

const DEFAULT_TIMEZONE = "Asia/Jakarta";
const DEFAULT_CPU_SAMPLE_MS = 200;
const DEFAULT_PM2_TIMEOUT_MS = 2500;

/**
 * Returns color block and badge for a resource utilization percentage (higher = hotter).
 */
export function getUsageStatusMeta(percent) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  if (pct >= 90) return { block: "🟥", badge: "🚨", label: "Kritis" };
  if (pct >= 80) return { block: "🟧", badge: "⚠️", label: "Tinggi" };
  if (pct >= 60) return { block: "🟨", badge: "", label: "Sedang" };
  return { block: "🟩", badge: "", label: "Aman" };
}

/**
 * Renders a 10-block emoji progress bar for resource utilization (CPU/RAM/Disk).
 */
export function renderUsageBar(percent, width = 10) {
  const safeWidth = Math.max(4, Math.min(20, Math.floor(Number(width) || 10)));
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const { block } = getUsageStatusMeta(pct);

  let filled = Math.round((pct / 100) * safeWidth);
  if (pct > 0 && filled === 0) filled = 1;
  if (pct === 0) filled = 0;
  if (pct === 100) filled = safeWidth;

  const empty = Math.max(0, safeWidth - filled);
  return `${block.repeat(filled)}${"⬜".repeat(empty)}`;
}

/**
 * Formats bytes into human-readable MB / GB / TB strings.
 */
export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let num = value;
  while (num >= 1024 && idx < units.length - 1) {
    num /= 1024;
    idx += 1;
  }
  const decimals = idx <= 1 ? 0 : num >= 100 ? 0 : num >= 10 ? 1 : 2;
  return `${num.toFixed(decimals)} ${units[idx]}`;
}

/**
 * Formats uptime in seconds into concise Indonesian units (e.g. "5h 12j 30m").
 */
export function formatUptimeId(seconds) {
  const totalSec = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);

  const parts = [];
  if (days > 0) parts.push(`${days}h`);
  if (hours > 0) parts.push(`${hours}j`);
  if (minutes > 0 || parts.length === 0) parts.push(`${minutes}m`);
  return parts.join(" ");
}

/**
 * Parses Linux /proc/meminfo text into exact byte metrics matching `free -h`.
 */
export function parseMeminfo(content) {
  if (!content || typeof content !== "string") return null;
  const map = new Map();
  for (const line of content.split("\n")) {
    const match = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i);
    if (match) {
      map.set(match[1], Number(match[2]) * 1024);
    }
  }
  const totalBytes = map.get("MemTotal");
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;

  const availBytes =
    map.get("MemAvailable") ??
    (map.get("MemFree") || 0) + (map.get("Buffers") || 0) + (map.get("Cached") || 0);
  const usedBytes = Math.max(0, totalBytes - availBytes);
  const usedPercent = Math.round((usedBytes / totalBytes) * 100);

  const swapTotalBytes = map.get("SwapTotal") || 0;
  const swapFreeBytes = map.get("SwapFree") || 0;
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
  const swapUsedPercent =
    swapTotalBytes > 0 ? Math.round((swapUsedBytes / swapTotalBytes) * 100) : 0;

  return {
    totalBytes,
    availBytes,
    usedBytes,
    usedPercent,
    swapTotalBytes,
    swapUsedBytes,
    swapUsedPercent
  };
}

/**
 * Reads RAM & Swap usage from /proc/meminfo with cross-platform os.totalmem() fallback.
 */
export async function getMemoryUsage() {
  try {
    const raw = await fs.readFile("/proc/meminfo", "utf8");
    const parsed = parseMeminfo(raw);
    if (parsed) return parsed;
  } catch {
    // Fallback below on non-Linux systems
  }
  const totalBytes = os.totalmem();
  const availBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - availBytes);
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
  return {
    totalBytes,
    availBytes,
    usedBytes,
    usedPercent,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapUsedPercent: 0
  };
}

function readCpuTotals() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total, cores: cpus.length };
}

/**
 * Samples real-time CPU utilization over a short interval using os.cpus().
 */
export async function sampleCpuUsage(intervalMs = DEFAULT_CPU_SAMPLE_MS) {
  const start = readCpuTotals();
  await new Promise((resolve) => setTimeout(resolve, Math.max(50, intervalMs)));
  const end = readCpuTotals();

  const totalDelta = end.total - start.total;
  const idleDelta = end.idle - start.idle;
  const usedPercent =
    totalDelta > 0
      ? Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)))
      : 0;

  return {
    cores: end.cores || 1,
    usedPercent,
    loadAvg: os.loadavg().map((v) => Number(v.toFixed(2)))
  };
}

/**
 * Reads root filesystem usage via native fs.statfs (zero shell spawn).
 */
export async function getDiskUsage(mountPath = "/") {
  try {
    const stat = await fs.statfs(mountPath);
    const blockSize = Number(stat.bsize) || 4096;
    const totalBytes = Number(stat.blocks) * blockSize;
    const availBytes = Number(stat.bavail) * blockSize;
    const freeBytes = Number(stat.bfree) * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
    return {
      mountPath,
      totalBytes,
      usedBytes,
      availBytes,
      usedPercent
    };
  } catch {
    return null;
  }
}

/**
 * Fetches concise PM2 process status if PM2 is available on the host.
 */
export async function getPm2Summary({ timeoutMs = DEFAULT_PM2_TIMEOUT_MS, execFileFn = execFile } = {}) {
  return new Promise((resolve) => {
    try {
      execFileFn(
        "pm2",
        ["jlist"],
        { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          try {
            const list = JSON.parse(stdout);
            if (!Array.isArray(list) || list.length === 0) return resolve(null);
            const now = Date.now();
            const items = list.map((p) => ({
              name: p?.name || "unknown",
              status: p?.pm2_env?.status || "unknown",
              cpu: Number(p?.monit?.cpu ?? 0),
              memoryBytes: Number(p?.monit?.memory ?? 0),
              restarts: Number(p?.pm2_env?.restart_time ?? 0),
              uptimeSeconds: p?.pm2_env?.pm_uptime
                ? Math.max(0, Math.floor((now - p.pm2_env.pm_uptime) / 1000))
                : 0
            }));
            resolve(items);
          } catch {
            resolve(null);
          }
        }
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Collects all VPS metrics concurrently.
 */
export async function collectVpsMetrics({
  cpuSampleMs = DEFAULT_CPU_SAMPLE_MS,
  mountPath = "/",
  includePm2 = true
} = {}) {
  // Sample CPU + lightweight native reads first so spawning `pm2 jlist`
  // doesn't artificially spike CPU on 1-core VPSes.
  const [cpu, memory, disk] = await Promise.all([
    sampleCpuUsage(cpuSampleMs),
    getMemoryUsage(),
    getDiskUsage(mountPath)
  ]);
  const pm2 = includePm2 ? await getPm2Summary() : null;

  return {
    hostname: os.hostname(),
    platform: `${os.platform()}/${os.arch()}`,
    release: os.release(),
    uptimeSeconds: os.uptime(),
    cpu,
    memory,
    disk,
    pm2,
    collectedAtMs: Date.now()
  };
}

function formatTimestampWib(ms, timeZone = DEFAULT_TIMEZONE) {
  const d = new Date(ms);
  const datePart = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric"
  }).format(d);
  const timePart = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  })
    .format(d)
    .replace(/\./g, ":");
  return `${datePart}, ${timePart} WIB`;
}

/**
 * Formats collected VPS metrics into a clean WhatsApp-ready summary.
 */
export function formatVpsMessage(metrics, { timeZone = DEFAULT_TIMEZONE } = {}) {
  const cpuMeta = getUsageStatusMeta(metrics.cpu.usedPercent);
  const memMeta = getUsageStatusMeta(metrics.memory.usedPercent);
  const loadStr = (metrics.cpu.loadAvg || [0, 0, 0])
    .map((v) => Number(v).toFixed(2))
    .join(" / ");

  const lines = [
    `🖥️ *VPS Monitor — ${metrics.hostname}*`,
    `_${metrics.platform} • Uptime ${formatUptimeId(metrics.uptimeSeconds)}_`,
    ``,
    `⚙️ *CPU (${metrics.cpu.cores} core):* ${metrics.cpu.usedPercent}%${cpuMeta.badge ? ` ${cpuMeta.badge}` : ""}`,
    `${renderUsageBar(metrics.cpu.usedPercent)}  |  Load: \`${loadStr}\``,
    ``,
    `🧠 *RAM:* ${formatBytes(metrics.memory.usedBytes)} / ${formatBytes(metrics.memory.totalBytes)} (${metrics.memory.usedPercent}%)${memMeta.badge ? ` ${memMeta.badge}` : ""}`,
    `${renderUsageBar(metrics.memory.usedPercent)}`
  ];

  if (metrics.memory.swapTotalBytes > 0) {
    lines.push(
      `• *Swap:* ${formatBytes(metrics.memory.swapUsedBytes)} / ${formatBytes(metrics.memory.swapTotalBytes)} (${metrics.memory.swapUsedPercent}%)`
    );
  }

  if (metrics.disk) {
    const diskMeta = getUsageStatusMeta(metrics.disk.usedPercent);
    lines.push(``);
    lines.push(
      `💾 *Disk (\`${metrics.disk.mountPath}\`):* ${formatBytes(metrics.disk.usedBytes)} / ${formatBytes(metrics.disk.totalBytes)} (${metrics.disk.usedPercent}%)${diskMeta.badge ? ` ${diskMeta.badge}` : ""}`
    );
    lines.push(
      `${renderUsageBar(metrics.disk.usedPercent)}  |  Sisa ${formatBytes(metrics.disk.availBytes)}`
    );
  }

  if (Array.isArray(metrics.pm2) && metrics.pm2.length > 0) {
    lines.push(``);
    lines.push(`🔄 *PM2 (${metrics.pm2.length} proses):*`);
    for (const p of metrics.pm2) {
      const icon = p.status === "online" ? "🟢" : p.status === "stopping" ? "🟡" : "🔴";
      lines.push(
        `• ${icon} \`${p.name}\` — ${formatBytes(p.memoryBytes)} | CPU ${p.cpu}% | up ${formatUptimeId(p.uptimeSeconds)}${p.restarts > 0 ? ` | ↻${p.restarts}` : ""}`
      );
    }
  }

  lines.push(``);
  lines.push(`_🕒 ${formatTimestampWib(metrics.collectedAtMs || Date.now(), timeZone)}_`);

  return lines.join("\n");
}
