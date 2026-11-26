#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2 - Fast One-Command WhatsApp Relogin CLI
 *
 * Goal: When wa-gateway logs out (401), agent-daemon stays alive (PAUSED) 24/7.
 * Run `npm run relogin`:
 *   1. Stops ONLY `wa-gateway` in PM2 (never touches `agent-daemon`).
 *   2. Overwrites/wipes stale SQLite auth store (`data/wa-auth.db`) & clears logout sentinel.
 *   3. Launches Pairing Code login directly in this terminal -> enter code on phone.
 *   4. Automatically starts/restarts ONLY `wa-gateway` in PM2 -> `agent-daemon` auto-resumes!
 *
 * Usage:
 *   npm run relogin                   # Wipe old session -> pair -> restart wa-gateway
 *   npm run relogin -- --status       # Read-only status check
 *   npm run relogin -- --clear-lock   # Clear sentinel only (e.g. after 440 conflict) & restart wa-gateway
 */

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import config, { ensureDirectories } from "../shared/config.js";
import { wipeSqliteAuthStore } from "../gateway/auth-store.js";
import { clearLogoutSentinel, readLogoutSentinel } from "../gateway/logout-guard.js";

const args = new Set(process.argv.slice(2));
const STATUS_ONLY = args.has("--status");
const CLEAR_LOCK_ONLY = args.has("--clear-lock");
const NO_PM2 = args.has("--no-pm2");

const GATEWAY_ENTRY = path.join(config.rootDir, "src", "gateway", "index.js");
const ECOSYSTEM_FILE = path.join(config.rootDir, "ecosystem.config.cjs");

function hasPm2() {
  const res = spawnSync("pm2", ["--version"], { stdio: "ignore" });
  return res.status === 0;
}

function stopGatewayInPm2() {
  if (NO_PM2 || !hasPm2()) return;
  spawnSync("pm2", ["stop", "wa-gateway"], { stdio: "ignore" });
}

function restartGatewayInPm2() {
  if (NO_PM2 || !hasPm2()) {
    console.log("Info: PM2 tidak terdeteksi / --no-pm2 aktif. Jalankan manual: npm run start:gateway");
    return;
  }
  const restart = spawnSync("pm2", ["restart", "wa-gateway", "--update-env"], { stdio: "inherit" });
  if (restart.status !== 0) {
    spawnSync("pm2", ["start", ECOSYSTEM_FILE, "--only", "wa-gateway"], {
      cwd: config.rootDir,
      stdio: "inherit"
    });
  }
}

async function main() {
  ensureDirectories(config);
  const sentinel = readLogoutSentinel(config.sentinelPath);

  console.log("=======================================================");
  console.log(" AgenticWhatsappBot v2 — Fast WhatsApp Relogin");
  console.log("=======================================================");

  if (sentinel) {
    console.log(`Status       : HALTED (${sentinel.reason})`);
    console.log(`Status Code  : ${sentinel.statusCode}`);
    console.log(`Logged Out At: ${sentinel.loggedOutAt}`);
    console.log(`Summary      : ${sentinel.summary}`);
  } else {
    console.log("Status       : Tidak ada logout sentinel (siap relogin / normal).");
  }
  console.log("-------------------------------------------------------");

  if (STATUS_ONLY) {
    process.exit(sentinel ? 42 : 0);
  }

  if (CLEAR_LOCK_ONLY) {
    clearLogoutSentinel(config.sentinelPath);
    console.log("Sentinel dibersihkan tanpa menghapus sesi auth. Merestart wa-gateway...");
    restartGatewayInPm2();
    process.exit(0);
  }

  console.log("1. Menghentikan wa-gateway (agent-daemon tetap hidup 24/7)...");
  stopGatewayInPm2();

  console.log("2. Menimpa sesi WhatsApp lama (data/wa-auth.db) & membersihkan sentinel...");
  wipeSqliteAuthStore(config.authDbPath);
  clearLogoutSentinel(config.sentinelPath);

  console.log("3. Memulai Pairing Code login...\n");
  const child = spawn(process.execPath, [GATEWAY_ENTRY, "--pair-only", "--ignore-sentinel"], {
    cwd: config.rootDir,
    env: process.env,
    stdio: "inherit"
  });

  child.on("close", (code) => {
    if (code === 0) {
      console.log("\n4. Pairing selesai! Menyalakan kembali wa-gateway (agent-daemon auto-resume)...");
      restartGatewayInPm2();
      console.log("\n=======================================================");
      console.log(" Selesai! WhatsApp aktif kembali tanpa restart agent.");
      console.log("=======================================================");
      process.exit(0);
    } else {
      console.error(`\nPairing keluar dengan kode ${code}. Periksa error di atas dan ulangi 'npm run relogin'.`);
      process.exit(code ?? 1);
    }
  });
}

main().catch((err) => {
  console.error("[relogin] Fatal error:", err.message);
  process.exit(1);
});
