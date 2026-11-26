import fs from "node:fs";
import path from "node:path";
import { DisconnectReason } from "@whiskeysockets/baileys";

/**
 * Classifies Baileys disconnect codes into actionable recovery semantics.
 */
export function classifyDisconnect(statusCode) {
  const code = Number(statusCode) || 0;

  if (code === DisconnectReason.loggedOut || code === 401) {
    return {
      fatal: true,
      needsRelogin: true,
      restartRequired: false,
      badSession: false,
      reason: "logged_out",
      exitCode: 42,
      summary: "WhatsApp session logged out / revoked (401). Run 'npm run relogin' to pair again."
    };
  }

  if (code === DisconnectReason.forbidden || code === 403) {
    return {
      fatal: true,
      needsRelogin: true,
      restartRequired: false,
      badSession: false,
      reason: "forbidden",
      exitCode: 42,
      summary: "WhatsApp returned 403 Forbidden. Gateway halted safely to protect the account."
    };
  }

  if (code === DisconnectReason.multideviceMismatch || code === 411) {
    return {
      fatal: true,
      needsRelogin: true,
      restartRequired: false,
      badSession: false,
      reason: "multidevice_mismatch",
      exitCode: 42,
      summary: "Multi-device credential mismatch (411). Run 'npm run relogin' to pair again."
    };
  }

  if (code === DisconnectReason.connectionReplaced || code === 440) {
    return {
      fatal: true,
      needsRelogin: false,
      restartRequired: false,
      badSession: false,
      reason: "connection_replaced",
      exitCode: 42,
      summary: "WhatsApp connection replaced by another active instance (440). Stop duplicate instance, then run 'npm run relogin -- --clear-lock'."
    };
  }

  if (code === DisconnectReason.restartRequired || code === 515) {
    return {
      fatal: false,
      needsRelogin: false,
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
      needsRelogin: false,
      restartRequired: false,
      badSession: true,
      reason: "bad_session",
      exitCode: 1,
      summary: "Bad session state (500). Escalates to hard stop after 3 consecutive failures."
    };
  }

  return {
    fatal: false,
    needsRelogin: false,
    restartRequired: false,
    badSession: false,
    reason: String(statusCode || "unknown"),
    exitCode: 1,
    summary: `Transient disconnect (${statusCode || "unknown"}).`
  };
}

export function writeLogoutSentinel(details, sentinelPath) {
  try {
    const dir = path.dirname(sentinelPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const payload = {
      loggedOutAt: new Date().toISOString(),
      statusCode: details.statusCode ?? null,
      reason: details.reason || "logged_out",
      needsRelogin: Boolean(details.needsRelogin),
      botMode: details.botMode || "unknown",
      botJid: details.botJid || null,
      summary: details.summary || "WhatsApp session halted.",
      recoveryCommand: details.needsRelogin
        ? "npm run relogin"
        : "npm run relogin -- --clear-lock"
    };
    const tmp = `${sentinelPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8");
    fs.renameSync(tmp, sentinelPath);
    return payload;
  } catch {
    return null;
  }
}

export function readLogoutSentinel(sentinelPath) {
  try {
    if (!fs.existsSync(sentinelPath)) return null;
    return JSON.parse(fs.readFileSync(sentinelPath, "utf-8"));
  } catch {
    return null;
  }
}

export function clearLogoutSentinel(sentinelPath) {
  try {
    if (fs.existsSync(sentinelPath)) {
      fs.unlinkSync(sentinelPath);
      return true;
    }
  } catch {}
  return false;
}

export function buildWebhookRequest(webhookUrl, details) {
  const title = `AgenticWhatsappBot Alert: ${details.reason || "logged_out"}`;
  const text = [
    `[wa-gateway] WhatsApp session halted (code ${details.statusCode || "unknown"}).`,
    `Reason: ${details.reason || "logged_out"}`,
    `Summary: ${details.summary || "Run npm run relogin."}`,
    `Recovery: ${details.needsRelogin ? "npm run relogin" : "npm run relogin -- --clear-lock"}`,
    `Note: agent-daemon stays alive (PAUSED) and will auto-resume after relogin.`,
    `Time: ${details.loggedOutAt || new Date().toISOString()}`
  ].join("\n");

  const lower = webhookUrl.toLowerCase();
  if (lower.includes("discord.com/api/webhooks") || lower.includes("discordapp.com/api/webhooks")) {
    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text }) };
  }
  if (lower.includes("hooks.slack.com/")) {
    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) };
  }
  if (lower.includes("ntfy.sh/")) {
    return {
      headers: { "Content-Type": "text/plain", Title: title, Priority: "high" },
      body: text
    };
  }
  return {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event: "whatsapp_fatal_disconnect", title, message: text, details })
  };
}

export async function sendOutOfBandAlert(details, env = process.env) {
  const results = [];
  const webhookUrl = (env.ALERT_WEBHOOK_URL || "").trim();
  if (webhookUrl) {
    try {
      const { headers, body } = buildWebhookRequest(webhookUrl, details);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(webhookUrl, { method: "POST", headers, body, signal: controller.signal });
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
      const text = [
        `AgenticWhatsappBot Alert: ${details.reason || "logged_out"}`,
        `Status Code: ${details.statusCode || "unknown"}`,
        `Summary: ${details.summary || "Run npm run relogin."}`,
        `Recovery: ${details.needsRelogin ? "npm run relogin" : "npm run relogin -- --clear-lock"}`
      ].join("\n");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: tgChatId, text }),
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
