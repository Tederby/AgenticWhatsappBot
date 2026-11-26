#!/usr/bin/env node
/**
 * AgenticWhatsappBot - Interactive WhatsApp Logout Recovery & Re-Pairing CLI
 *
 * Safely handles post-logout (Exit Code 42) recovery:
 * 1. Displays logout sentinel status (logs/logged-out.json).
 * 2. Reversibly archives stale auth_info/ files to logs/auth-backup-<timestamp>/ after confirmation.
 * 3. Clears logs/logged-out.json sentinel.
 * 4. Launches 'node whatsapp/index.js --pair-only' for fresh Pairing Code authentication.
 *
 * Usage:
 *   node whatsapp/repair.js                  # Interactive archive + re-pair
 *   node whatsapp/repair.js --status         # Read-only status check
 *   node whatsapp/repair.js --clear-lock-only # Clear sentinel without touching auth_info/ (e.g. after 440 conflict)
 */

import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_AUTH_DIR,
  DEFAULT_BACKUP_ROOT,
  DEFAULT_SENTINEL_PATH,
  readLogoutSentinel,
  clearLogoutSentinel,
  archiveAuthInfo
} from "./logout-guard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const WA_INDEX = path.join(__dirname, "index.js");

const args = new Set(process.argv.slice(2));
const STATUS_ONLY = args.has("--status");
const CLEAR_LOCK_ONLY = args.has("--clear-lock-only");

async function main() {
  const sentinel = readLogoutSentinel(DEFAULT_SENTINEL_PATH);

  console.log("=======================================================");
  console.log(" AgenticWhatsappBot - WhatsApp Logout Recovery Tool");
  console.log("=======================================================");

  if (sentinel) {
    console.log(`Status       : HALTED (${sentinel.reason})`);
    console.log(`Status Code  : ${sentinel.statusCode}`);
    console.log(`Logged Out At: ${sentinel.loggedOutAt}`);
    console.log(`Needs Repair : ${sentinel.needsRepair ? "Yes (re-pair required)" : "No (clear lock after fixing conflict)"}`);
    console.log(`Summary      : ${sentinel.summary}`);
  } else {
    console.log("Status       : No logout sentinel found (logs/logged-out.json absent).");
  }
  console.log("-------------------------------------------------------");

  if (STATUS_ONLY) {
    process.exit(sentinel ? 42 : 0);
  }

  if (CLEAR_LOCK_ONLY) {
    const cleared = clearLogoutSentinel(DEFAULT_SENTINEL_PATH);
    console.log(
      cleared
        ? "Cleared logs/logged-out.json without modifying auth_info/. You may now restart PM2."
        : "No logout sentinel existed to clear."
    );
    process.exit(0);
  }

  if (!process.stdin.isTTY) {
    console.error("Interactive TTY required for safe re-pairing confirmation.");
    process.exit(1);
  }

  console.log("Planned recovery actions:");
  console.log("  1. Archive existing auth_info/ files (excluding .gitkeep) to logs/auth-backup-<timestamp>/");
  console.log("  2. Remove logs/logged-out.json sentinel lock");
  console.log("  3. Start Pairing Code login (node whatsapp/index.js --pair-only)");
  console.log("");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let answer = "";
  try {
    answer = (await rl.question("Proceed with archiving stale session and starting re-pairing? [y/N]: ")).trim().toLowerCase();
  } finally {
    rl.close();
  }

  if (answer !== "y" && answer !== "yes") {
    console.log("Aborted. No files were modified.");
    process.exit(0);
  }

  const archived = archiveAuthInfo(DEFAULT_AUTH_DIR, DEFAULT_BACKUP_ROOT);
  if (archived.archivedCount > 0) {
    console.log(`Archived ${archived.archivedCount} stale auth file(s) to: ${archived.backupDir}`);
  } else {
    console.log("auth_info/ is already clean.");
  }

  clearLogoutSentinel(DEFAULT_SENTINEL_PATH);
  console.log("Cleared logout sentinel. Launching Pairing Code login...\n");

  const child = spawn(process.execPath, [WA_INDEX, "--pair-only"], {
    cwd: ROOT_DIR,
    env: process.env,
    stdio: "inherit"
  });

  child.on("close", (code) => {
    if (code === 0) {
      console.log("\n=======================================================");
      console.log("Re-pairing complete! Start/restart your PM2 service now:");
      console.log("  pm2 restart agentic-wa-bot --update-env");
      console.log("=======================================================");
      process.exit(0);
    } else {
      console.error(`\nPairing process exited with code ${code}. Check the error above and retry.`);
      process.exit(code ?? 1);
    }
  });
}

main().catch((err) => {
  console.error("[repair] Fatal error:", err.message);
  process.exit(1);
});
