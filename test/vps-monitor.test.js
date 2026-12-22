import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { routeIncomingMessage } from "../src/agent-daemon/router.js";
import {
  collectVpsMetrics,
  formatBytes,
  formatUptimeId,
  formatVpsMessage,
  parseMeminfo,
  renderUsageBar
} from "../src/agent-daemon/vps-monitor.js";

test("renderUsageBar, formatBytes, and formatUptimeId format cleanly", () => {
  assert.equal(renderUsageBar(0), "⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜");
  assert.equal(renderUsageBar(3), "🟩⬜⬜⬜⬜⬜⬜⬜⬜⬜");
  assert.equal(renderUsageBar(50), "🟩🟩🟩🟩🟩⬜⬜⬜⬜⬜");
  assert.equal(renderUsageBar(65), "🟨🟨🟨🟨🟨🟨🟨⬜⬜⬜");
  assert.equal(renderUsageBar(82), "🟧🟧🟧🟧🟧🟧🟧🟧⬜⬜");
  assert.equal(renderUsageBar(95), "🟥🟥🟥🟥🟥🟥🟥🟥🟥🟥");

  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024 * 1024 * 795), "795 MB");
  assert.equal(formatBytes(1024 * 1024 * 1024 * 2), "2.00 GB");

  assert.equal(formatUptimeId(45), "0m");
  assert.equal(formatUptimeId(3660), "1j 1m");
  assert.equal(formatUptimeId(2 * 86400 + 5 * 3600 + 18 * 60), "2h 5j 18m");
});

test("parseMeminfo computes accurate used RAM and Swap from /proc/meminfo", () => {
  const sample = [
    "MemTotal:        2048000 kB",
    "MemFree:          200000 kB",
    "MemAvailable:    1228800 kB",
    "Buffers:          100000 kB",
    "Cached:           900000 kB",
    "SwapTotal:       2097152 kB",
    "SwapFree:        1887436 kB"
  ].join("\n");

  const mem = parseMeminfo(sample);
  assert.ok(mem);
  assert.equal(mem.totalBytes, 2048000 * 1024);
  assert.equal(mem.availBytes, 1228800 * 1024);
  assert.equal(mem.usedBytes, (2048000 - 1228800) * 1024);
  assert.equal(mem.usedPercent, 40);
  assert.equal(mem.swapTotalBytes, 2097152 * 1024);
  assert.equal(mem.swapUsedPercent, 10);
});

test("formatVpsMessage renders CPU, RAM, Swap, Disk, and PM2 sections", () => {
  const msg = formatVpsMessage({
    hostname: "vps-prod-01",
    platform: "linux/x64",
    release: "6.8.0",
    uptimeSeconds: 90060,
    cpu: { cores: 2, usedPercent: 25, loadAvg: [0.42, 0.35, 0.28] },
    memory: {
      totalBytes: 2 * 1024 ** 3,
      usedBytes: 800 * 1024 ** 2,
      availBytes: 1248 * 1024 ** 2,
      usedPercent: 39,
      swapTotalBytes: 2 * 1024 ** 3,
      swapUsedBytes: 200 * 1024 ** 2,
      swapUsedPercent: 10
    },
    disk: {
      mountPath: "/",
      totalBytes: 25 * 1024 ** 3,
      usedBytes: 8 * 1024 ** 3,
      availBytes: 17 * 1024 ** 3,
      usedPercent: 32
    },
    pm2: [
      {
        name: "wa-gateway",
        status: "online",
        cpu: 1.2,
        memoryBytes: 95 * 1024 ** 2,
        restarts: 0,
        uptimeSeconds: 7200
      },
      {
        name: "agent-daemon",
        status: "online",
        cpu: 0.4,
        memoryBytes: 120 * 1024 ** 2,
        restarts: 2,
        uptimeSeconds: 7200
      }
    ],
    collectedAtMs: Date.parse("2026-12-21T18:00:00Z")
  });

  assert.match(msg, /VPS Monitor — vps-prod-01/);
  assert.match(msg, /CPU \(2 core\):\* 25%/);
  assert.match(msg, /Load: `0\.42 \/ 0\.35 \/ 0\.28`/);
  assert.match(msg, /RAM:/);
  assert.match(msg, /Swap:/);
  assert.match(msg, /Disk \(`\/`\):/);
  assert.match(msg, /PM2 \(2 proses\):/);
  assert.match(msg, /`wa-gateway`/);
  assert.match(msg, /`agent-daemon`.*↻2/);
  assert.match(msg, /WIB/);
});

test("collectVpsMetrics gathers real host metrics cleanly", async () => {
  const metrics = await collectVpsMetrics({ cpuSampleMs: 60, includePm2: false });
  assert.ok(metrics.hostname.length > 0);
  assert.ok(metrics.cpu.cores >= 1);
  assert.ok(metrics.cpu.usedPercent >= 0 && metrics.cpu.usedPercent <= 100);
  assert.ok(metrics.memory.totalBytes > 0);
  assert.ok(metrics.disk && metrics.disk.totalBytes > 0);
});

test("RBAC routing allows !vps and !monitor strictly for Owner, denies Mod and regular User", () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({
    OWNER_JIDS: "628111@s.whatsapp.net",
    COMMAND_PREFIXES: "!,.,/"
  });

  db.upsertBotRole({
    userJid: "628222@s.whatsapp.net",
    role: "mod",
    scopeType: "global",
    allowedChats: [],
    addedBy: "628111@s.whatsapp.net"
  });

  // Owner allowed for !vps and .monitor
  const ownerVps = routeIncomingMessage(
    { id: "v1", chatJid: "groupA@g.us", senderJid: "628111@s.whatsapp.net", isGroup: true, isOwner: true, text: "!vps" },
    { config: cfg, db }
  );
  assert.equal(ownerVps.action, "command");
  assert.equal(ownerVps.command, "vps");

  const ownerMonitor = routeIncomingMessage(
    { id: "v2", chatJid: "628111@s.whatsapp.net", senderJid: "628111@s.whatsapp.net", isGroup: false, isOwner: true, text: ".monitor" },
    { config: cfg, db }
  );
  assert.equal(ownerMonitor.action, "command");
  assert.equal(ownerMonitor.command, "monitor");

  // Mod denied (Owner-only!)
  const modVps = routeIncomingMessage(
    { id: "v3", chatJid: "groupA@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: "!vps" },
    { config: cfg, db }
  );
  assert.equal(modVps.action, "ignore");
  assert.equal(modVps.reason, "owner_only_command");

  // Regular user denied
  const userVps = routeIncomingMessage(
    { id: "v4", chatJid: "groupA@g.us", senderJid: "628999@s.whatsapp.net", isGroup: true, isOwner: false, text: "!monitor" },
    { config: cfg, db }
  );
  assert.equal(userVps.action, "ignore");
  assert.equal(userVps.reason, "owner_only_command");

  db.close();
});
