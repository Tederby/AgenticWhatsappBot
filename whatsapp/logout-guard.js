import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DisconnectReason } from "@whiskeysockets/baileys";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_SENTINEL_PATH = path.join(ROOT_DIR, "logs", "logged-out.json");
export const DEFAULT_AUTH_DIR = path.join(ROOT_DIR, "auth_info");
export const DEFAULT_BACKUP_ROOT = path.join(ROOT_DIR, "logs");

/**
 * Classifies a Baileys disconnect status code into actionable recovery semantics.
 */
export function classifyDisconnect(statusCode) {
  const code = Number(statusCode) || 0;

  if (code === DisconnectReason.loggedOut || code === 401) {
    return {
      fatal: true,
      needsRepair: true,
      restartRequired: false,
      badSession: false,
      reason: "logged_out",
      exitCode: 42,
      summary: "WhatsApp session logged out / revoked (401). Manual re-pairing required."
    };
  }

  if (code === DisconnectReason.forbidden || code === 403) {
    return {
      fatal: true,
      needsRepair: true,
      restartRequired: false,
      badSession: false,
      reason: "forbidden",
      exitCode: 42,
      summary: "WhatsApp returned 403 Forbidden. Hard stop enforced to protect the account."
    };
  }

  if (code === DisconnectReason.multideviceMismatch || code === 411) {
    return {
      fatal: true,
      needsRepair: true,
      restartRequired: false,
      badSession: false,
      reason: "multidevice_mismatch",
      exitCode: 42,
      summary: "Multi-device credential mismatch (411). Manual re-pairing required."
    };
  }

  if (code === DisconnectReason.connectionReplaced || code === 440) {
    return {
      fatal: true,
      needsRepair: false,
      restartRequired: false,
      badSession: false,
      reason: "connection_replaced",
      exitCode: 42,
      summary: "WhatsApp connection replaced by another active instance (440). Stop duplicate instance, then run 'node whatsapp/repair.js --clear-lock-only'."
    };
  }

  if (code === DisconnectReason.restartRequired || code === 515) {
    return {
      fatal: false,
      needsRepair: false,
      restartRequired: true,
      badSession: false,
      reason: "restart_required",
      exitCode: 0,
      summary: "Standard Baileys restart required (515)."
    };
  }

  if (code === DisconnectReason.badSession || code === 500) {
    return {
      fatal: false,
      needsRepair: false,
      restartRequired: false,
      badSession: true,
      reason: "bad_session",
      exitCode: 1,
      summary: "Bad session state (500). Escalates to hard stop if repeated."
    };
  }

  return {
    fatal: false,
    needsRepair: false,
    restartRequired: false,
    badSession: false,
    reason: String(statusCode || "unknown"),
    exitCode: 1,
    summary: `Transient disconnect (${statusCode || "unknown"}).`
  };
}

/**
 * Writes persistent logout sentinel so accidental PM2 restarts never spam 401 reconnects.
 */
export function writeLogoutSentinel(details, sentinelPath = DEFAULT_SENTINEL_PATH) {
  try {
    const dir = path.dirname(sentinelPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payload = {
      loggedOutAt: new Date().toISOString(),
      statusCode: details.statusCode ?? null,
      reason: details.reason || "logged_out",
      needsRepair: Boolean(details.needsRepair),
      botMode: details.botMode || "unknown",
      botJid: details.botJid || null,
      summary: details.summary || "WhatsApp session requires manual attention.",
      recoveryCommand: details.needsRepair
        ? "node whatsapp/repair.js"
        : "node whatsapp/repair.js --clear-lock-only"
    };
    const tmpPath = `${sentinelPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf-8");
    fs.renameSync(tmpPath, sentinelPath);
    return payload;
  } catch (err) {
    console.error("[logout-guard] Failed to write logout sentinel:", err.message);
    return null;
  }
}

export function readLogoutSentinel(sentinelPath = DEFAULT_SENTINEL_PATH) {
  try {
    if (!fs.existsSync(sentinelPath)) return null;
    const raw = fs.readFileSync(sentinelPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function clearLogoutSentinel(sentinelPath = DEFAULT_SENTINEL_PATH) {
  try {
    if (fs.existsSync(sentinelPath)) {
      fs.unlinkSync(sentinelPath);
      return true;
    }
  } catch (err) {
    console.error("[logout-guard] Failed to clear logout sentinel:", err.message);
  }
  return false;
}

/**
 * Formats an out-of-band alert body for Discord, Slack, ntfy.sh, or generic JSON webhook.
 */
export function buildWebhookRequest(webhookUrl, details) {
  const title = `AgenticWhatsappBot Alert: ${details.reason || "logged_out"}`;
  const text = [
    `[AgenticWhatsappBot] WhatsApp session halted (code ${details.statusCode || "unknown"}).`,
    `Reason: ${details.reason || "logged_out"}`,
    `Summary: ${details.summary || "Manual re-pairing required."}`,
    `Recovery: ${details.needsRepair ? "node whatsapp/repair.js" : "node whatsapp/repair.js --clear-lock-only"}`,
    `Time: ${details.loggedOutAt || new Date().toISOString()}`
  ].join("\n");

  const lower = webhookUrl.toLowerCase();

  // Discord Webhook
  if (lower.includes("discord.com/api/webhooks") || lower.includes("discordapp.com/api/webhooks")) {
    return {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text })
    };
  }

  // Slack Incoming Webhook
  if (lower.includes("hooks.slack.com/")) {
    return {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text })
    };
  }

  // ntfy.sh or self-hosted ntfy topic URL
  if (lower.includes("ntfy.sh/")) {
    return {
      headers: {
        "Content-Type": "text/plain",
        Title: title,
        Priority: "high"
      },
      body: text
    };
  }

  // Generic JSON webhook
  return {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: "whatsapp_fatal_disconnect",
      title,
      message: text,
      details
    })
  };
}

/**
 * Dispatches optional out-of-band notifications (Webhook and/or Telegram) when WhatsApp goes offline.
 * Never throws or blocks process exit.
 */
export async function sendOutOfBandAlert(details, env = process.env) {
  const results = [];

  const webhookUrl = (env.ALERT_WEBHOOK_URL || "").trim();
  if (webhookUrl) {
    try {
      const { headers, body } = buildWebhookRequest(webhookUrl, details);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers,
        body,
        signal: controller.signal
      });
      clearTimeout(timer);
      results.push({ channel: "webhook", ok: res.ok, status: res.status });
    } catch (err) {
      results.push({ channel: "webhook", ok: false, error: err.message });
    }
  }

  const tgToken = (env.TELEGRAM_BOT_TOKEN || "").trim();
  const tgChatId = (env.TELEGRAM_CHAT_ID || "").trim();
  if (tgToken && tgChatId) {
    try {
      const tgUrl = `https://api.telegram.org/bot${tgToken}/sendMessage`;
      const messageText = [
        `AgenticWhatsappBot Alert: ${details.reason || "logged_out"}`,
        `Status Code: ${details.statusCode || "unknown"}`,
        `Summary: ${details.summary || "Manual re-pairing required."}`,
        `Recovery: ${details.needsRepair ? "node whatsapp/repair.js" : "node whatsapp/repair.js --clear-lock-only"}`
      ].join("\n");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(tgUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: tgChatId, text: messageText }),
        signal: controller.signal
      });
      clearTimeout(timer);
      results.push({ channel: "telegram", ok: res.ok, status: res.status });
    } catch (err) {
      results.push({ channel: "telegram", ok: false, error: err.message });
    }
  }

  return results;
}

/**
 * Reversibly archives stale auth_info files (excluding .gitkeep) into a timestamped backup directory
 * without reading or logging any credential contents.
 */
export function archiveAuthInfo(authDir = DEFAULT_AUTH_DIR, backupRoot = DEFAULT_BACKUP_ROOT) {
  if (!fs.existsSync(authDir)) {
    return { archivedCount: 0, backupDir: null };
  }

  const entries = fs.readdirSync(authDir).filter((name) => name !== ".gitkeep");
  if (entries.length === 0) {
    return { archivedCount: 0, backupDir: null };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(backupRoot, `auth-backup-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  let archivedCount = 0;
  for (const name of entries) {
    const src = path.join(authDir, name);
    const dst = path.join(backupDir, name);
    fs.renameSync(src, dst);
    archivedCount++;
  }

  return { archivedCount, backupDir };
}
