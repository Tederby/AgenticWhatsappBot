#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2 - System Health & Diagnostics CLI (`npm run doctor`)
 * Read-only diagnostic tool. Never reads or exposes .env secrets or auth credentials.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import config, { ensureIpcSecret, formatModelLabel } from "../shared/config.js";
import { BotDatabase } from "../shared/db.js";
import { IpcClient } from "../shared/ipc-protocol.js";
import { readLogoutSentinel } from "../gateway/logout-guard.js";

function dirSizeMb(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      try {
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      } catch {}
    }
  };
  walk(dirPath);
  return (total / (1024 * 1024)).toFixed(2);
}

function checkPm2Processes() {
  const res = spawnSync("pm2", ["jlist"], { encoding: "utf-8", timeout: 5000 });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const start = res.stdout.indexOf("[");
    const end = res.stdout.lastIndexOf("]");
    if (start === -1 || end === -1 || end < start) return null;
    const list = JSON.parse(res.stdout.slice(start, end + 1));
    return list
      .filter((p) => ["wa-gateway", "agent-daemon", "agentic-wa-bot"].includes(p.name))
      .map((p) => ({
        name: p.name,
        mode: p.pm2_env?.exec_mode,
        status: p.pm2_env?.status,
        restarts: p.pm2_env?.restart_time,
        memMB: Math.round((p.monit?.memory || 0) / (1024 * 1024))
      }));
  } catch {
    return null;
  }
}

async function pingGatewayIpc() {
  if (!fs.existsSync(config.ipcSocketPath)) {
    return { reachable: false, reason: "socket file absent" };
  }
  const secret = ensureIpcSecret(config);
  const client = new IpcClient({ socketPath: config.ipcSocketPath, secret });

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      client.close();
      resolve({ reachable: false, reason: "timeout" });
    }, 3000);

    client.on("connected", async () => {
      try {
        const status = await client.call("status", {}, 2000);
        clearTimeout(timer);
        client.close();
        resolve({ reachable: true, status });
      } catch (err) {
        clearTimeout(timer);
        client.close();
        resolve({ reachable: false, reason: err.message });
      }
    });

    client.start();
  });
}

async function main() {
  console.log("=======================================================");
  console.log(" AgenticWhatsappBot v2 — System Doctor");
  console.log("=======================================================");
  console.log(`Node Runtime     : ${process.version}`);
  console.log(`Configured Mode  : ${config.botMode}`);
  console.log(`Default Model    : ${formatModelLabel(config.defaultModel, config.defaultEffort)}`);
  console.log(`Prefixes         : ${config.commandPrefixes.join(" ")} | Triggers: ${config.aiTriggerWords.join(", ")}`);
  console.log(`Session TTL      : ${Math.round(config.sessionTtlMs / 1000)}s | Max Parallel: ${config.maxActiveSessions}`);
  console.log(`Agy History Mode : ${config.agyHistoryMode} (cleanup=${config.cleanupAgyHistory})`);

  const sentinel = readLogoutSentinel(config.sentinelPath);
  console.log(
    `Logout Sentinel  : ${sentinel ? `HALTED (${sentinel.reason} @ ${sentinel.loggedOutAt})` : "Clear"}`
  );

  const authDbExists = fs.existsSync(config.authDbPath);
  const legacyCredsExists = fs.existsSync(path.join(config.legacyAuthDir, "creds.json"));
  console.log(
    `Auth Store       : SQLite=${authDbExists ? "OK" : "Not initialized"} | Legacy auth_info=${legacyCredsExists ? "Present (auto-import ready)" : "None"}`
  );

  if (fs.existsSync(config.botDbPath)) {
    const db = new BotDatabase(config.botDbPath);
    const stats = db.getStats();
    db.close();
    console.log(
      `Bot DB (SQLite)  : messages=${stats.messages}, activeSessions=${stats.activeSessions}, expiredWaiting=${stats.expiredWaiting}, overviews=${stats.overviews}, trackedAgy=${stats.trackedAgy}, mutedChats=${stats.mutedChats}`
    );
  } else {
    console.log("Bot DB (SQLite)  : Not initialized yet (will auto-create on start)");
  }

  const ipc = await pingGatewayIpc();
  if (ipc.reachable) {
    console.log(
      `Gateway IPC      : ONLINE (state=${ipc.status.state}, effectiveMode=${ipc.status.effectiveBotMode}, uptime=${ipc.status.uptimeSeconds}s)`
    );
  } else {
    console.log(`Gateway IPC      : OFFLINE (${ipc.reason})`);
  }

  const pm2 = checkPm2Processes();
  if (pm2 && pm2.length > 0) {
    console.log("PM2 Processes    :");
    for (const p of pm2) {
      console.log(`  - ${p.name}: ${p.status} (${p.memMB} MB, restarts=${p.restarts})`);
    }
  } else {
    console.log("PM2 Processes    : No bot processes detected in PM2");
  }

  console.log(
    `Disk Usage       : sandbox=${dirSizeMb(config.sandboxDir)} MB | temp/media=${dirSizeMb(config.tempMediaDir)} MB | data=${dirSizeMb(config.dataDir)} MB`
  );
  console.log("=======================================================");
}

main().catch((err) => {
  console.error("[doctor] Error:", err.message);
  process.exit(1);
});
