#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2.2 - Process 2: Agent Daemon (PM2: agent-daemon, 24/7)
 *
 * Completely decoupled from Baileys socket handshake:
 * - Connects to wa-gateway via resilient auto-reconnecting Unix Socket IPC.
 * - Pauses cleanly when wa-gateway is LOGGED_OUT / offline (NO restart needed!).
 * - Keeps running TTL session expiration, compact overview capture, and 24/7 agy history cleanup.
 * - Routes multi-prefix commands (! / .), parallel !agent / !eai / !admin sessions,
 *   Owner/Mod RBAC Control Plane, cross-chat management via `--chat <jid>`, audit trail, and DM alerts.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import config, {
  MODEL_SHORTCUTS,
  ensureDirectories,
  ensureIpcSecret,
  formatDurationLabel,
  formatModelLabel,
  parseDurationMs,
  parseModelCommandArgs,
  resolveChatModel
} from "../shared/config.js";
import { createLogger } from "../shared/logger.js";
import { BotDatabase } from "../shared/db.js";
import { IpcClient } from "../shared/ipc-protocol.js";
import {
  extractChatFlag,
  getOwnerPrivateDmJids,
  isChatInModScope,
  isOwnerPrivateDm,
  isValidWhatsAppJid,
  normalizeJidLower,
  resolveExplicitOrCurrentChat,
  resolveSenderRole
} from "../shared/rbac.js";
import { AgyHistoryCleaner } from "./history-cleaner.js";
import { BridgeServer } from "./bridge-server.js";
import { AgyProcessPool } from "./agy-pool.js";
import { SessionManager } from "./session-manager.js";
import { MessageScheduler } from "./scheduler.js";
import { OwnerAlertNotifier } from "./owner-alerts.js";
import {
  ApprovalGate,
  formatApprovalDetailMessage,
  formatPendingApprovalsMessage,
  parseGateCommandArgs
} from "./approval-gate.js";
import { routeIncomingMessage } from "./router.js";
import { buildLogsReply, collectLogs, parseLogsArgs } from "./log-viewer.js";
import { handlePersonaCommand } from "./persona.js";
import {
  handleGroupParticipantsUpdate,
  handleTriggerCommand
} from "./group-triggers.js";
import {
  AgyUsageService,
  formatUsageMessage,
  parseUsageCommandArgs
} from "./usage.js";
import {
  collectVpsMetrics,
  formatVpsMessage
} from "./vps-monitor.js";
import { AnnouncerPublisher } from "./announcer/publisher.js";
import { AnnouncerEngine } from "./announcer/engine.js";
import { PlaywrightLazyProxy } from "./playwright-proxy.js";

ensureDirectories(config);
const logger = createLogger("agent-daemon");
const db = new BotDatabase(config.botDbPath);
const execFileAsync = promisify(execFile);
const startedAt = Date.now();

// Transition previously active DB sessions with saved conversationId -> 'cold' so they survive restarts
const recovered = db.recoverOrphanedSessionsOnStartup();
if (recovered.transitionedToCold > 0 || recovered.expired > 0) {
  logger.info(
    recovered,
    "[agent-daemon] Recovered orphaned sessions from prior run (active -> cold/expired)"
  );
}

const historyCleaner = new AgyHistoryCleaner({ db, config, logger });

let gatewaySnapshot = {
  state: "disconnected",
  configuredBotMode: config.botMode,
  effectiveBotMode: config.botMode === "auto" ? "unknown" : config.botMode,
  botJid: null,
  botLid: null
};

const ipcSecret = ensureIpcSecret(config);
const ipcClient = new IpcClient({
  socketPath: config.ipcSocketPath,
  secret: ipcSecret,
  logger
});

async function gatewayCall(method, params = {}, timeoutMs = 25000) {
  return ipcClient.call(method, params, timeoutMs);
}

let sessionManager = null;
let announcerEngine = null;
const playwrightProxy = config.playwrightProxyEnabled
  ? new PlaywrightLazyProxy({ config, logger })
  : null;

const ownerAlerts = new OwnerAlertNotifier({
  config,
  db,
  gatewayCall,
  logger
});

const usageService = new AgyUsageService({
  agyBin: config.agyBin,
  cacheTtlMs: 30_000,
  timeoutMs: 20_000,
  logger
});

function getDaemonStatus() {
  const dbStats = db.getStats();
  const effectiveTtlMs = sessionManager ? sessionManager.getEffectiveSessionTtlMs() : config.sessionTtlMs;
  const sessionStats = sessionManager
    ? sessionManager.getSessionStats()
    : {
        warmCount: 0,
        warmCap: config.maxActiveSessions,
        coldCount: 0,
        totalCount: 0,
        totalCap: config.maxTotalSessions,
        globalQueueCount: 0,
        warmTtlMs: effectiveTtlMs,
        coldTtlMs: config.coldSessionTtlMs
      };
  return {
    daemon: {
      status: sessionManager?.isPaused() ? "PAUSED_WAITING_GATEWAY" : "ACTIVE",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      defaultModel: formatModelLabel(config.defaultModel, config.defaultEffort),
      sessionTtlMs: effectiveTtlMs,
      sessionTtlSeconds: Math.floor(effectiveTtlMs / 1000),
      sessionTtlLabel: formatDurationLabel(effectiveTtlMs),
      coldSessionTtlMs: sessionStats.coldTtlMs,
      coldSessionTtlLabel: formatDurationLabel(sessionStats.coldTtlMs),
      activeSessions: sessionStats.warmCount,
      warmSessions: sessionStats.warmCount,
      coldSessions: sessionStats.coldCount,
      totalSessions: sessionStats.totalCount,
      maxActiveSessions: config.maxActiveSessions,
      maxTotalSessions: sessionStats.totalCap,
      globalQueueCount: sessionStats.globalQueueCount,
      ownerReservedSlots: config.ownerReservedSessionSlots ?? 0,
      pool: agyPool.getStats(),
      playwright: playwrightProxy ? playwrightProxy.getStats() : { enabled: false, state: "disabled", running: false },
      agyHistoryMode: config.agyHistoryMode,
      trackedAgySessions: dbStats.trackedAgy,
      ownerAlertsEnabled: ownerAlerts.isEnabled()
    },
    gateway: gatewaySnapshot,
    database: dbStats
  };
}

const scheduler = new MessageScheduler({
  db,
  config,
  gatewayCall,
  isPausedFn: () => (sessionManager ? sessionManager.isPaused() : true),
  logger
});

const approvalGate = new ApprovalGate({
  db,
  config,
  gatewayCall,
  ownerAlerts,
  getSessionManager: () => sessionManager,
  scheduler,
  isPausedFn: () => (sessionManager ? sessionManager.isPaused() : true),
  logger
});

const bridgeServer = new BridgeServer({
  config,
  db,
  gatewayCall,
  getDaemonStatus,
  scheduler,
  getSessionManager: () => sessionManager,
  getAnnouncerEngine: () => announcerEngine,
  ownerAlerts,
  approvalGate,
  logger
});

const agyPool = new AgyProcessPool({
  config,
  bridgeServer,
  historyCleaner,
  logger
});

sessionManager = new SessionManager({
  config,
  db,
  agyPool,
  bridgeServer,
  historyCleaner,
  gatewayCall,
  logger
});

const announcerPublisher = new AnnouncerPublisher({
  config,
  db,
  agyPool,
  bridgeServer,
  historyCleaner,
  gatewayCall,
  logger
});

announcerEngine = new AnnouncerEngine({
  config,
  db,
  gatewayCall,
  publisher: announcerPublisher,
  ownerAlerts,
  isPausedFn: () => (sessionManager ? sessionManager.isPaused() : true),
  logger
});

function auditCommand(msg, roleInfo, { targetChatJid = null, action, paramsSummary = null, outcome = "allowed", reason = null }) {
  try {
    db.recordAuditLog({
      actorJid: msg.senderJid || msg.senderLid,
      actorName: msg.senderName,
      actorRole: roleInfo.role,
      sourceChatJid: msg.chatJid,
      targetChatJid: targetChatJid || msg.chatJid,
      channel: "command",
      action,
      paramsSummary,
      outcome,
      reason
    });
  } catch {}
}

function normalizeUserTarget(raw) {
  const clean = String(raw || "").trim().replace(/^@/, "");
  if (!clean) return "";
  if (clean.includes("@")) return normalizeJidLower(clean);
  const digits = clean.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

// -----------------------------------------------------------------------------
// Built-in Command Handler (Owner & Mod Control Plane + Cross-Chat `--chat`)
// -----------------------------------------------------------------------------
async function handleBuiltinCommand(msg, route) {
  const { command, args, prefix } = route;
  const roleInfo = route.roleInfo || resolveSenderRole(msg, { config, db });
  const isOwner = roleInfo.isOwner;
  const isMod = roleInfo.isMod;
  const modScope = isMod ? { scopeType: roleInfo.scopeType, allowedChats: roleInfo.allowedChats } : null;

  const reply = (text) =>
    gatewayCall("send_message", { to: msg.chatJid, text, quoteMessageId: msg.id }).catch(() => {});

  const checkModScopeForTarget = async (targetChatJid) => {
    if (isOwner) return true;
    if (!isMod) return false;
    const sc = isChatInModScope(roleInfo, targetChatJid, { config, db });
    if (!sc.ok) {
      auditCommand(msg, roleInfo, {
        targetChatJid,
        action: `cmd_${command}`,
        outcome: "denied",
        reason: sc.reason
      });
      await reply(`🔒 ${sc.reason}`);
      return false;
    }
    return true;
  };

  if (command === "help") {
    const p = prefix || "!";
    const effectiveTtlMs = sessionManager.getEffectiveSessionTtlMs();
    const ttlHint =
      effectiveTtlMs > 0
        ? `selama belum kedaluwarsa (${formatDurationLabel(effectiveTtlMs)})`
        : `selama sesi belum tergeser oleh sesi baru (LRU maks ${config.maxActiveSessions} sesi aktif)`;
    const lines = [
      `*🤖 AgenticWhatsappBot v2.2 — Panduan Singkat*`,
      `• \`${p}agent <prompt>\` atau \`${p}ai <prompt>\` _(bisa pakai prefix !, ., /)_ — Mulai sesi chat AI baru secara paralel.`,
      `• *Balas (Reply) pesan AI* — Melanjutkan sesi yang sama ${ttlHint}.`,
      `• \`${p}memory\` — Lihat daftar memori aktif khusus chat ini.`,
      `• \`${p}schedules\` — Lihat daftar pengingat terjadwal aktif di chat ini.`,
      `• \`${p}announcer\` — Buka sesi setup Agentic Announcer (otomatis/watcher/persona, tanpa TTL).`,
      `• \`${p}announcer-save\` / \`${p}aktif\` — Tutup sesi setup & aktifkan Announcer.`,
      `• \`${p}announce <topik/link/media>\` — Terbitkan pengumuman on-demand ke target adminmu.`,
      ...(msg.isGroup
        ? [
            `• \`${p}trigger [welcome|goodbye|status|reset]\` — Atur pesan otomatis masuk/keluar grup _(Admin Grup / Mod / Owner)_.`,
            `• \`${p}persona [<gaya bahasa>|reset]\` — Atur gaya bicara/persona bot khusus grup ini _(Admin Grup / Mod / Owner)_.`
          ]
        : [`• \`${p}persona [<gaya bahasa>|reset]\` — Lihat/atur gaya bicara/persona khusus chat ini.`]),
      `• \`${p}end\` / \`${p}cancel\` — Menghentikan/menutup sesi aktif milikmu (membatalkan setup tanpa mengaktifkan draft).`
    ];

    if (isMod) {
      const modCmds = (config.modTriggerWords || ["eai", "eagent"]).map((w) => `\`${p}${w}\``).join(" / ");
      lines.push(``);
      lines.push(`*🛡️ Perintah Mod Bot (Scope: ${roleInfo.scopeType}):*`);
      lines.push(`• ${modCmds} \`<prompt>\` — Sesi Mod Elevated terbuka (🛡️, operasional & broad RO, 100% dilarang akses kode/dapur bot).`);
      lines.push(`• \`${p}chats [group|dm|muted|query]\` / \`${p}groups [query]\` — Cari JID chat/grup dalam scope.`);
      lines.push(`• \`${p}mute [jid]\` / \`${p}unmute [jid]\` — Bisukan/aktifkan bot pada chat dalam scope.`);
      lines.push(`• \`${p}blockuser <@tag|nomor>\` / \`${p}unblockuser\` — Blokir/buka user biasa.`);
      lines.push(`• \`${p}groupstatus [--chat <jid>] [members|admins|off|reset]\` — Kebijakan Story Grup.`);
      lines.push(`• \`${p}memory [--chat <jid>] [list|del|clear]\` & \`${p}schedules [--chat <jid>] [list|cancel]\` — Kelola memori & jadwal lintas-chat.`);
      lines.push(`• \`${p}trigger [--chat <groupJid>] ...\` — Atur welcome/goodbye grup dari DM/grup.`);
      lines.push(`• \`${p}persona [--chat <jid>] [<teks>|reset]\` — Atur/reset persona bot per chat.`);
      lines.push(`• \`${p}status\` / \`${p}sessions\` / \`${p}usage [refresh|raw]\` / \`${p}audit\` — Monitoring, kuota agy, & jejak aksi milikmu.`);
    }

    if (isOwner) {
      const adminCmd = config.adminTriggerWords?.[0] || "admin";
      const sharedList =
        config.sharedAdminTriggerWords?.length > 0
          ? config.sharedAdminTriggerWords
          : ["eai", "eagent", "sadmin", "sudo"];
      const sharedCmds = sharedList.map((w) => `\`${p}${w}\``).join(" / ");
      lines.push(``);
      lines.push(`*🔧 Perintah Khusus Owner (Control Plane):*`);
      lines.push(`• \`${p}${adminCmd} <prompt>\` atau \`${p}agent --elevated <prompt>\` — Sesi elevated penuh (Owner-only 🔒).`);
      lines.push(`• ${sharedCmds} \`<prompt>\` — Sesi elevated terbuka (🔓, per-turn enforcement deterministik untuk non-owner).`);
      lines.push(`• \`${p}chats [group|dm|muted|whitelisted|query]\` / \`${p}groups [query]\` — Direktori JID semua chat & grup.`);
      lines.push(`• \`${p}mod [list|add <nomor/@tag> [global|<jid,...>]|scope <nomor> <global|jid,...>|remove <nomor>]\` — Kelola Mod Bot.`);
      lines.push(`• \`${p}gate [<id> grant|<id> veto [alasan]|<id>]\` — Owner Approval Gate untuk permintaan eskalasi Mod/Agent.`);
      lines.push(`• \`${p}audit [limit] [denied|<aksi>]\` & \`${p}alerts [on|off]\` — Jejak audit & alert proaktif ke DM Owner.`);
      lines.push(`• \`${p}model [--chat <jid>] [nama|low|medium|high|reset|list]\` — Atur model per chat.`);
      lines.push(`• \`${p}ttl [off|<durasi>|reset]\` — Atur TTL idle sesi secara live.`);
      lines.push(`• \`${p}groupstatus [--chat <jid>] [members|admins|off|reset]\` — Kebijakan Story Grup.`);
      lines.push(`• \`${p}memory [--chat <jid>] [list|del|clear]\` & \`${p}schedules [--chat <jid>] [list|cancel]\` — Kelola memori & jadwal lintas-chat.`);
      lines.push(`• \`${p}trigger [--chat <groupJid>] ...\` — Atur trigger grup dari DM.`);
      lines.push(`• \`${p}mute [jid]\` / \`${p}unmute [jid]\` — Bisukan/aktifkan bot di chat target.`);
      lines.push(`• \`${p}blockuser <@tag|nomor>\` / \`${p}unblockuser\` — Blokir/buka user secara global.`);
      lines.push(`• \`${p}access [open|whitelist|allow [jid]|disallow [jid]]\` — Atur mode akses global/whitelist.`);
      lines.push(`• \`${p}logs [gateway|daemon|all] [lines] [level] [filter] [--file]\` — Baca tail log JSONL produksi (inline / dokumen .txt).`);
      lines.push(`• \`${p}persona [--chat <jid>] [<teks>|reset]\` — Atur/reset persona bot per chat.`);
      lines.push(`• \`${p}status\` / \`${p}sessions\` / \`${p}usage [refresh|raw]\` / \`${p}vps\` / \`${p}flush [dry-run]\` — Status, sesi aktif, kuota agy, monitor VPS, dan bersihkan history agy.`);
    }
    await reply(lines.join("\n"));
    return;
  }

  if (command === "announcer-save" || command === "aktif") {
    let targetSessionId = args.trim() || null;
    if (!targetSessionId && msg.quoted?.id) {
      const bound = db.findSessionByBotMessageId(msg.quoted.id);
      if (bound && bound.sessionTier === "announcer_setup") {
        targetSessionId = bound.sessionId;
      }
    }
    const res = await sessionManager.closeAnnouncerSetupSession({
      sessionId: targetSessionId,
      senderJid: msg.senderJid,
      senderLid: msg.senderLid,
      chatJid: msg.chatJid,
      activate: true
    });
    if (!res.closedSessionId && res.activatedJobs.length === 0) {
      await reply(
        `ℹ️ Tidak ada sesi setup \`!announcer\` atau draft Announcer yang menunggu diaktifkan.\nGunakan \`${prefix}announcer\` untuk mulai mengatur.`
      );
      return;
    }
    auditCommand(msg, roleInfo, {
      action: "announcer_activate",
      paramsSummary: {
        sessionId: res.closedSessionId,
        activatedIds: res.activatedJobs.map((j) => j.id)
      },
      outcome: "allowed"
    });
    if (res.activatedJobs.length > 0) {
      const jobLines = res.activatedJobs.map((j) => {
        const tgtLabels = (j.targets || []).map((t) => t.name || t.targetJid).join(", ");
        return `• *${j.title}* (\`${j.id}\`) — _${j.triggerType}_ → ${tgtLabels}`;
      });
      await reply(
        [
          `✅ *Setup Announcer Disimpan & Diaktifkan!*`,
          ...jobLines,
          ``,
          `_Sesi setup telah ditutup. Untuk watcher baru, siklus pertama akan melakukan baseline seeding otomatis agar tidak spam berita lama._`
        ].join("\n")
      );
      // Trigger an immediate background tick so new watchers seed their baseline promptly
      announcerEngine.tick().catch(() => {});
    } else {
      await reply(
        `✅ *Sesi setup Announcer ditutup.* Semua perubahan pada jadwal aktifmu sudah tersimpan.`
      );
    }
    return;
  }

  if (command === "end" || command === "cancel") {
    let targetSessionId = args.trim() || null;
    if (!targetSessionId && msg.quoted?.id) {
      const bound = db.findSessionByBotMessageId(msg.quoted.id);
      if (bound) targetSessionId = bound.sessionId;
    }
    const ended = await sessionManager.cancelOrEndSession({
      sessionId: targetSessionId,
      senderJid: msg.senderJid,
      senderLid: msg.senderLid,
      chatJid: msg.chatJid,
      isOwner,
      actorRole: roleInfo.role,
      modScope
    });
    if (ended > 0 && (isOwner || isMod)) {
      auditCommand(msg, roleInfo, {
        action: "cmd_end_session",
        paramsSummary: { targetSessionId, ended },
        outcome: "allowed"
      });
    }
    await reply(
      ended > 0
        ? `🛑 *${ended} sesi aktif berhasil ditutup & dibersihkan.*`
        : `ℹ️ Tidak ada sesi aktif yang dapat ditutup olehmu${targetSessionId ? ` untuk \`${targetSessionId}\`` : " di chat ini"}.`
    );
    return;
  }

  if (command === "chats" || command === "groups") {
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    let type = command === "groups" ? "group" : "all";
    let onlyMuted = false;
    let onlyWhitelisted = false;
    const queryParts = [];

    for (const t of tokens) {
      const low = t.toLowerCase();
      if (low === "group" || low === "groups") type = "group";
      else if (low === "dm" || low === "dms") type = "dm";
      else if (low === "muted") onlyMuted = true;
      else if (low === "whitelisted" || low === "allowed") onlyWhitelisted = true;
      else queryParts.push(t);
    }

    if (command === "groups") {
      try {
        await gatewayCall("list_groups", {}, 15000);
      } catch {}
    }

    const excludeChatJids = isMod ? getOwnerPrivateDmJids({ config, db }) : [];
    const allowedChatJids = isMod && roleInfo.scopeType === "chats" ? roleInfo.allowedChats : null;

    const chats = db.listChats({
      type,
      query: queryParts.join(" "),
      onlyMuted,
      onlyWhitelisted,
      excludeChatJids,
      allowedChatJids,
      limit: 30
    });

    if (chats.length === 0) {
      await reply(`📭 Tidak ada chat/grup yang cocok dengan filter tersebut.`);
      return;
    }

    const lines = [`*📇 Daftar ${type === "group" ? "Grup" : type === "dm" ? "DM" : "Chat"} (${chats.length}):*`];
    for (const c of chats) {
      const icon = c.isGroup ? "👥" : "👤";
      const flags = [
        c.muted ? "🔇" : "",
        c.allowed ? "✅WL" : "",
        c.botIsAdmin ? "🛡️BotAdm" : "",
        c.model ? `🧠${c.model}` : ""
      ]
        .filter(Boolean)
        .join(" ");
      const label = c.name || c.lastSenderName || "(tanpa nama)";
      lines.push(`• ${icon} *${label}*${flags ? ` [${flags}]` : ""}\n  \`${c.chatJid}\``);
    }
    lines.push(``);
    lines.push(`_Gunakan JID di atas dengan \`--chat <jid>\` (contoh: \`${prefix}mute <jid>\` atau \`${prefix}memory --chat <jid> list\`)._`);
    await reply(lines.join("\n"));
    return;
  }

  if (command === "mod") {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();

    if (sub === "list") {
      const mods = db.listActiveBotRoles("mod");
      if (mods.length === 0) {
        await reply(
          `🛡️ Belum ada Mod Bot terdaftar.\nGunakan: \`${prefix}mod add <nomor/@tag> [global|<jid1,jid2>]\``
        );
        return;
      }
      const lines = [`*🛡️ Daftar Mod Bot Aktif (${mods.length}):*`];
      for (const m of mods) {
        const scopeDesc =
          m.scopeType === "chats"
            ? `chats (${m.allowedChats.length}: ${m.allowedChats.slice(0, 3).join(", ")}${m.allowedChats.length > 3 ? ", ..." : ""})`
            : "global (non-DM Owner)";
        lines.push(`• \`${m.userJid}\` — scope: *${scopeDesc}*${m.note ? ` _(${m.note})_` : ""}`);
      }
      await reply(lines.join("\n"));
      return;
    }

    const extractTargetUser = () => {
      if (msg.mentionedJids?.length > 0) return normalizeUserTarget(msg.mentionedJids[0]);
      if (msg.quoted?.senderJid && parts.length <= 1) return normalizeUserTarget(msg.quoted.senderJid);
      return normalizeUserTarget(parts[1] || "");
    };

    if (sub === "add") {
      const targetUser = extractTargetUser();
      if (!targetUser || !isValidWhatsAppJid(targetUser)) {
        await reply(
          `ℹ️ Penggunaan: \`${prefix}mod add <nomor/@tag> [global|<jid1,jid2>]\` (atau reply pesan user).`
        );
        return;
      }
      const targetRole = resolveSenderRole({ senderJid: targetUser }, { config, db });
      if (targetRole.isOwner) {
        await reply(`ℹ️ \`${targetUser}\` sudah merupakan Owner Bot.`);
        return;
      }

      const scopeArg = (parts[2] || "global").trim();
      let scopeType = "global";
      let allowedChats = [];
      if (scopeArg.toLowerCase() !== "global") {
        const parsedChats = scopeArg
          .split(",")
          .map((s) => normalizeJidLower(s))
          .filter((s) => isValidWhatsAppJid(s));
        if (parsedChats.length === 0) {
          await reply(`ℹ️ Scope tidak valid: \`${scopeArg}\`. Gunakan \`global\` atau daftar JID dipisah koma.`);
          return;
        }
        scopeType = "chats";
        allowedChats = parsedChats;
      }

      const saved = db.upsertBotRole({
        userJid: targetUser,
        role: "mod",
        scopeType,
        allowedChats,
        addedBy: msg.senderJid || "owner"
      });
      auditCommand(msg, roleInfo, {
        targetChatJid: targetUser,
        action: "mod_add",
        paramsSummary: { scopeType: saved.scopeType, allowedChats: saved.allowedChats },
        outcome: "allowed"
      });
      await reply(
        `✅ *Mod Bot ditambahkan:* \`${saved.userJid}\`\n• Scope: *${saved.scopeType}*${
          saved.allowedChats.length ? ` (\`${saved.allowedChats.join(", ")}\`)` : " (semua chat kecuali DM pribadi Owner)"
        }\n• Hak akses: \`!eai\` (non-dapur), \`!mute\`, \`!blockuser\`, \`!memory\`, \`!schedules\`, \`!trigger\`, \`!chats\`, \`!status\`, \`!usage\`. Dilarang \`!admin\` & kode bot.`
      );
      return;
    }

    if (sub === "scope") {
      const targetUser = extractTargetUser();
      const scopeArg = (parts[2] || "").trim();
      if (!targetUser || !scopeArg) {
        await reply(`ℹ️ Penggunaan: \`${prefix}mod scope <nomor/@tag> <global|jid1,jid2>\``);
        return;
      }
      let scopeType = "global";
      let allowedChats = [];
      if (scopeArg.toLowerCase() !== "global") {
        allowedChats = scopeArg
          .split(",")
          .map((s) => normalizeJidLower(s))
          .filter((s) => isValidWhatsAppJid(s));
        if (allowedChats.length === 0) {
          await reply(`ℹ️ Daftar JID scope tidak valid: \`${scopeArg}\`.`);
          return;
        }
        scopeType = "chats";
      }
      const updated = db.updateBotRoleScope(targetUser, { scopeType, allowedChats });
      if (!updated) {
        await reply(`ℹ️ Mod Bot \`${targetUser}\` tidak ditemukan.`);
        return;
      }
      auditCommand(msg, roleInfo, {
        targetChatJid: targetUser,
        action: "mod_scope",
        paramsSummary: { scopeType, allowedChats },
        outcome: "allowed"
      });
      await reply(`✅ Scope Mod \`${updated.userJid}\` diperbarui ke *${updated.scopeType}*${allowedChats.length ? ` (\`${allowedChats.join(", ")}\`)` : ""}.`);
      return;
    }

    if (sub === "remove" || sub === "del" || sub === "revoke") {
      const targetUser = extractTargetUser();
      if (!targetUser) {
        await reply(`ℹ️ Penggunaan: \`${prefix}mod remove <nomor/@tag>\``);
        return;
      }
      const ok = db.revokeBotRole(targetUser);
      auditCommand(msg, roleInfo, {
        targetChatJid: targetUser,
        action: "mod_remove",
        outcome: ok ? "allowed" : "error"
      });
      await reply(ok ? `🛑 Peran Mod Bot untuk \`${targetUser}\` telah dicabut.` : `ℹ️ \`${targetUser}\` bukan Mod Bot aktif.`);
      return;
    }

    await reply(
      `ℹ️ Penggunaan: \`${prefix}mod list\`, \`${prefix}mod add <nomor/@tag> [global|jid,...]\`, \`${prefix}mod scope <nomor> <global|jid,...>\`, atau \`${prefix}mod remove <nomor>\`.`
    );
    return;
  }

  if (command === "gate") {
    if (!isOwner) return;
    const parsedGate = parseGateCommandArgs(args);

    if (parsedGate.subcommand === "list") {
      const pending = approvalGate.listPending();
      await reply(formatPendingApprovalsMessage(pending, { prefix }));
      return;
    }

    if (parsedGate.subcommand === "info") {
      const req = approvalGate.getRequest(parsedGate.id);
      if (!req) {
        await reply(`ℹ️ Request #${parsedGate.id} tidak ditemukan.`);
        return;
      }
      await reply(formatApprovalDetailMessage(req, { prefix }));
      return;
    }

    if (parsedGate.subcommand === "grant") {
      const res = approvalGate.grantRequest(parsedGate.id, {
        ownerJid: msg.senderJid || msg.senderLid,
        ownerName: msg.senderName,
        ownerChatJid: msg.chatJid
      });
      if (!res.ok) {
        await reply(`⚠️ ${res.error}`);
        return;
      }
      const displayNo = res.request.slotNo ?? res.request.id;
      await reply(
        `✅ *Request #${displayNo} disetujui!*\n• *Tipe:* \`${res.request.actionType}\`\n• *Ringkasan:* ${res.request.summary}\n_Eksekusi sedang berjalan secara async di background..._`
      );
      return;
    }

    if (parsedGate.subcommand === "veto") {
      const res = await approvalGate.vetoRequest(parsedGate.id, {
        reason: parsedGate.reason,
        ownerJid: msg.senderJid || msg.senderLid,
        ownerName: msg.senderName,
        ownerChatJid: msg.chatJid
      });
      if (!res.ok) {
        await reply(`⚠️ ${res.error}`);
        return;
      }
      const displayNo = res.request.slotNo ?? res.request.id;
      await reply(
        `🛑 *Request #${displayNo} ditolak (veto).*${
          parsedGate.reason ? `\n• *Alasan:* ${parsedGate.reason}` : ""
        }`
      );
      return;
    }

    await reply(
      [
        `ℹ️ *Penggunaan Owner Approval Gate (\`${prefix}gate\`):*`,
        `• \`${prefix}gate\` — Daftar request \`pending\` yang masih aktif`,
        `• \`${prefix}gate <id>\` — Lihat detail & snapshot payload request`,
        `• \`${prefix}gate <id> grant\` — Setujui & eksekusi async di background`,
        `• \`${prefix}gate <id> veto [alasan]\` — Tolak request & beri notifikasi ke asal`
      ].join("\n")
    );
    return;
  }

  if (command === "alerts") {
    const sub = args.trim().toLowerCase();
    if (!sub || sub === "status") {
      await reply(
        `🔔 *Proactive Owner DM Alerts:* ${ownerAlerts.isEnabled() ? "✅ Aktif" : "🔕 Nonaktif"}\nGunakan: \`${prefix}alerts on\` atau \`${prefix}alerts off\`.`
      );
      return;
    }
    if (sub === "on" || sub === "off") {
      db.setSystemSetting("owner_alerts_enabled", sub === "on" ? "true" : "false");
      auditCommand(msg, roleInfo, { action: "alerts_toggle", paramsSummary: { enabled: sub === "on" } });
      await reply(
        sub === "on"
          ? `✅ *Proactive Owner DM Alerts diaktifkan.* Kamu akan menerima notifikasi untuk aksi Mod dan blokir keamanan.`
          : `🔕 *Proactive Owner DM Alerts dinonaktifkan.* Log tetap tercatat di \`${prefix}audit\`.`
      );
      return;
    }
    await reply(`ℹ️ Pilihan valid: \`${prefix}alerts on\`, \`${prefix}alerts off\`, atau \`${prefix}alerts status\`.`);
    return;
  }

  if (command === "audit") {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    let limit = 15;
    let outcome = null;
    let actionFilter = null;
    for (const part of parts) {
      if (/^\d+$/.test(part)) limit = Math.min(Math.max(Number(part), 1), 50);
      else if (["allowed", "denied", "error"].includes(part.toLowerCase())) outcome = part.toLowerCase();
      else actionFilter = part;
    }
    const logs = db.listAuditLogs({
      actorJid: isMod ? msg.senderJid || msg.senderLid : null,
      outcome,
      action: actionFilter,
      limit
    });
    if (logs.length === 0) {
      await reply(`📋 Belum ada entri audit yang cocok.`);
      return;
    }
    const lines = [`*📜 Audit Trail (${logs.length} entri terbaru):*`];
    for (const l of logs) {
      const ts = new Date(l.timestamp).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
      const icon = l.outcome === "denied" ? "🚫" : l.outcome === "error" ? "❌" : "✅";
      const tgt = l.targetChatJid && l.targetChatJid !== l.sourceChatJid ? ` → \`${l.targetChatJid}\`` : "";
      lines.push(
        `• ${icon} [${ts}] *${l.actorRole}* (\`${l.actorJid || "?"}\`) — \`${l.action}\`${tgt}${
          l.reason ? `\n  _${l.reason.slice(0, 100)}_` : ""
        }`
      );
    }
    await reply(lines.join("\n"));
    return;
  }

  if (command === "status" || command === "sessions") {
    const st = getDaemonStatus();
    const chatCfg = db.getChatSettings(msg.chatJid);
    const active = resolveChatModel(chatCfg, config);
    const accessMode = db.getSystemSetting("access_mode", "open");
    let sessions = sessionManager.listRuntimeSessions();
    if (isMod) {
      sessions = sessions.filter(
        (s) =>
          !isOwnerPrivateDm(s.chatJid, { config, db }) &&
          isChatInModScope(roleInfo, s.chatJid, { config, db }).ok
      );
    }

    const warmList = sessions.filter((s) => s.state !== "cold");
    const coldList = sessions.filter((s) => s.state === "cold");
    const pw = st.daemon.playwright || { enabled: false, state: "disabled" };
    const pwLabel = !pw.enabled
      ? "OFF"
      : pw.state === "warm"
      ? `🔥 Warm (PID ${pw.pid}, sisa idle ${pw.idleRemainingSeconds ?? 0}s, calls=${pw.totalToolCalls})`
      : pw.state === "starting"
      ? "⏳ Starting..."
      : `❄️ Cold (0 MB | TTL ${formatDurationLabel(pw.idleTtlMs)}, calls=${pw.totalToolCalls ?? 0})`;

    const lines = [
      `*📊 Status AgenticWhatsappBot v2.2*`,
      `• *Daemon:* ${st.daemon.status} (uptime ${Math.floor(st.daemon.uptimeSeconds / 60)}m)`,
      `• *Gateway:* ${st.gateway.state} | Mode: *${st.gateway.effectiveBotMode}* (config: ${st.gateway.configuredBotMode})`,
      `• *Model Chat Ini:* \`${active.model}\`${active.effort ? ` (effort: \`${active.effort}\`)` : ""}${active.isOverride ? " _(override)_" : " _(default)_"}`,
      `• *Akses Global:* ${accessMode} | Chat Muted: ${chatCfg.muted ? "Ya" : "Tidak"} | Story Grup: ${chatCfg.groupStatusPolicy || config.defaultGroupStatusPolicy}`,
      `• *Sesi:* 🔥 ${st.daemon.warmSessions}/${st.daemon.maxActiveSessions} Warm | ❄️ ${st.daemon.coldSessions} Cold | Total ${st.daemon.totalSessions}/${st.daemon.maxTotalSessions}${st.daemon.globalQueueCount > 0 ? ` | 🕒 Antre: ${st.daemon.globalQueueCount}` : ""}`,
      `• *TTL:* Warm ${st.daemon.sessionTtlLabel} → Cold ${st.daemon.coldSessionTtlLabel} → Hapus`,
      `• *Playwright MCP:* ${pwLabel}`,
      `• *Direktori & Moderasi:* ${st.database.chats} chat | ${st.database.mutedChats} muted | ${st.database.blockedUsers} user diblokir | ${st.database.activeMods} Mod`,
      `• *Memory & Jadwal:* ${st.database.memories} memori | ${st.database.pendingSchedules} pengingat aktif | 📢 Announcer: ${st.database.announcerActiveJobs || 0} job (${st.database.announcerTargets || 0} target)`
    ];
    if (isOwner) {
      const prewarmAny = config.prewarmSandboxed || config.prewarmOwner || config.prewarmMod;
      lines.push(
        `• *Prewarm:* ${prewarmAny ? `ON (S=${st.daemon.pool.sandboxedStandbyReady ? "🔥" : "idle"}, M=${st.daemon.pool.modStandbyReady ? "🔥" : "idle"}, E=${st.daemon.pool.elevatedStandbyReady ? "🔥" : "idle"})` : "OFF (hemat RAM)"}`
      );
      lines.push(
        `• *Agy History & Alerts:* mode=${config.agyHistoryMode} | tracked=${st.daemon.trackedAgySessions} | msg=${st.database.messages} | alerts=${st.daemon.ownerAlertsEnabled ? "ON" : "OFF"} | gatePending=${st.database.pendingApprovals || 0}`
      );
    }

    const formatSessionLine = (s) => {
      const badge =
        s.sessionTier === "owner_admin"
          ? "🔒"
          : s.sessionTier === "owner_shared"
          ? "🔓"
          : s.sessionTier === "mod_shared"
          ? "🛡️"
          : s.sessionTier === "announcer_setup"
          ? "📢"
          : "📦";
      const stateIcon = s.state === "cold" ? "❄️" : s.running ? "⚙️" : "🔥";
      const ttlInfo =
        s.ttlRemainingSeconds !== null && s.ttlRemainingSeconds !== undefined
          ? `, sisa ${formatDurationLabel(s.ttlRemainingSeconds * 1000)}`
          : "";
      return `• ${badge}${stateIcon} \`${s.sessionId}\` — *${s.initiatorName}* @ \`${s.chatJid}\` (${s.model}, ${s.turnCount} turn, idle ${s.idleSeconds}s${ttlInfo})`;
    };

    if (warmList.length > 0) {
      lines.push(``);
      lines.push(`*🔥 Sesi Warm (${warmList.length}):*`);
      for (const s of warmList) lines.push(formatSessionLine(s));
    }
    if (coldList.length > 0) {
      lines.push(``);
      lines.push(`*❄️ Sesi Cold (${coldList.length} — 0 MB RAM):*`);
      for (const s of coldList) lines.push(formatSessionLine(s));
    }
    await reply(lines.join("\n"));
    return;
  }

  if (command === "usage") {
    const { forceRefresh, rawMode } = parseUsageCommandArgs(args);
    const chatCfg = db.getChatSettings(msg.chatJid);
    const activeModel = resolveChatModel(chatCfg, config);

    try {
      const result = await usageService.fetchUsage({ forceRefresh });
      auditCommand(msg, roleInfo, {
        action: "cmd_usage",
        paramsSummary: { forceRefresh, rawMode, fromCache: result.fromCache },
        outcome: "allowed"
      });
      const text = formatUsageMessage(result.data, {
        prefix: prefix || "!",
        activeModel,
        fetchedAtMs: result.fetchedAtMs,
        nowMs: Date.now(),
        fromCache: result.fromCache,
        rawMode
      });
      await reply(text);
    } catch (err) {
      auditCommand(msg, roleInfo, {
        action: "cmd_usage",
        paramsSummary: { forceRefresh, rawMode },
        outcome: "error",
        reason: err?.message || "usage_fetch_failed"
      });
      await reply(`❌ Gagal mengambil data kuota \`agy usage\`: ${err?.message || "unknown error"}`);
    }
    return;
  }

  if (command === "vps" || command === "monitor") {
    try {
      const metrics = await collectVpsMetrics();
      auditCommand(msg, roleInfo, {
        action: "cmd_vps",
        paramsSummary: { command },
        outcome: "allowed"
      });
      await reply(formatVpsMessage(metrics));
    } catch (err) {
      auditCommand(msg, roleInfo, {
        action: "cmd_vps",
        paramsSummary: { command },
        outcome: "error",
        reason: err?.message || "vps_metrics_failed"
      });
      await reply(`❌ Gagal membaca metrik VPS: ${err?.message || "unknown error"}`);
    }
    return;
  }

  if (command === "logs") {
    const parsedArgs = parseLogsArgs(args);
    try {
      const result = collectLogs({
        logsDir: config.logsDir,
        targets: parsedArgs.targets,
        lines: parsedArgs.lines,
        minLevel: parsedArgs.minLevel,
        query: parsedArgs.query
      });
      const built = buildLogsReply({ parsedArgs, result, prefix: prefix || "!" });
      auditCommand(msg, roleInfo, {
        action: "cmd_logs",
        paramsSummary: {
          target: parsedArgs.targetKey,
          lines: parsedArgs.lines,
          level: parsedArgs.minLevelName,
          query: parsedArgs.query || null,
          asFile: built.sendAsFile
        },
        outcome: "allowed"
      });

      if (built.sendAsFile) {
        const tmpDir = config.tempMediaDir || os.tmpdir();
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
        const tmpPath = path.join(tmpDir, built.fileName);
        fs.writeFileSync(tmpPath, built.fileContent, "utf-8");
        try {
          await gatewayCall(
            "send_media",
            {
              to: msg.chatJid,
              filePath: tmpPath,
              fileName: built.fileName,
              mimetype: "text/plain",
              asDocument: true,
              caption: built.caption,
              quotedKey: msg.key
            },
            30000
          );
        } finally {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {}
        }
      } else {
        await reply(built.chatText);
      }
    } catch (err) {
      auditCommand(msg, roleInfo, {
        action: "cmd_logs",
        paramsSummary: { target: parsedArgs.targetKey, lines: parsedArgs.lines },
        outcome: "error",
        reason: err?.message || "logs_read_failed"
      });
      await reply(`❌ Gagal membaca log: ${err?.message || "unknown error"}`);
    }
    return;
  }

  if (command === "model") {
    const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(args);
    if (invalidChatArg) {
      await reply(`ℹ️ Format \`--chat\` tidak valid: \`${invalidChatArg}\`.`);
      return;
    }
    const effectiveChat = targetChatJid || msg.chatJid;
    const targetSuffix = targetChatJid ? ` (\`${effectiveChat}\`)` : "";
    const parts = restArgs.split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "").toLowerCase();

    if (!sub) {
      const chatCfg = db.getChatSettings(effectiveChat);
      const active = resolveChatModel(chatCfg, config);
      const effortLine = active.effort ? `\n• Effort: \`${active.effort}\`` : "";
      await reply(
        `🧠 *Model Aktif${targetSuffix}*\n• Model: \`${active.model}\`${effortLine}\n• Sumber: ${active.isOverride ? "_(khusus chat ini)_" : "_(mengikuti default global)_"}\n\nGunakan:\n• \`${prefix}model [--chat <jid>] low|medium|high\`\n• \`${prefix}model [--chat <jid>] <nama-model> [effort]\`\n• \`${prefix}model [--chat <jid>] reset\`\n• \`${prefix}model list\``
      );
      return;
    }

    if (sub === "list") {
      try {
        const { stdout } = await execFileAsync(config.agyBin, ["models"], {
          encoding: "utf-8",
          timeout: 20000,
          maxBuffer: 1024 * 1024,
          cwd: os.tmpdir()
        });
        const cleaned = String(stdout || "")
          .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
          .replace(/\r/g, "")
          .trim();
        await reply(
          cleaned
            ? `*📋 Daftar Model Tersedia (\`agy models\`):*\n\`\`\`\n${cleaned.slice(0, 3000)}\n\`\`\``
            : `ℹ️ Daftar model kosong. Shortcut tersedia: \`low\`, \`medium\`, \`high\`.`
        );
      } catch (err) {
        const fallbackOut = String(err?.stdout || "")
          .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
          .replace(/\r/g, "")
          .trim();
        if (fallbackOut) {
          await reply(`*📋 Daftar Model Tersedia (\`agy models\`):*\n\`\`\`\n${fallbackOut.slice(0, 3000)}\n\`\`\``);
        } else {
          const reason = err?.killed || err?.code === "ETIMEDOUT"
            ? "timeout (>20 detik)"
            : (err?.stderr || err?.message || "unknown error").trim().slice(0, 200);
          logger.warn({ err: err?.message, code: err?.code, killed: err?.killed }, "[model] Failed to list agy models");
          await reply(
            `❌ Gagal menjalankan \`agy models\` (${reason}).\nShortcut tersedia: \`low\`, \`medium\`, \`high\`.`
          );
        }
      }
      return;
    }

    if (sub === "reset" || sub === "default") {
      db.upsertChatSettings(effectiveChat, { model: null, effort: null });
      const def = resolveChatModel(null, config);
      auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "model_reset" });
      await reply(
        `🔄 Model${targetSuffix} dikembalikan ke default global: \`${def.model}\`${def.effort ? ` (effort: \`${def.effort}\`)` : ""}.`
      );
      return;
    }

    if (MODEL_SHORTCUTS[sub]) {
      const preset = MODEL_SHORTCUTS[sub];
      db.upsertChatSettings(effectiveChat, { model: preset.model, effort: preset.effort });
      auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "model_set", paramsSummary: preset });
      await reply(
        `✅ Model${targetSuffix} diubah ke \`${preset.model}\`${preset.effort ? ` (effort: \`${preset.effort}\`)` : ""}.\n_Berlaku untuk sesi \`!agent\` baru berikutnya._`
      );
      return;
    }

    const parsed = parseModelCommandArgs(parts);
    db.upsertChatSettings(effectiveChat, { model: parsed.model, effort: parsed.effort });
    auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "model_set", paramsSummary: parsed });
    await reply(
      `✅ Model${targetSuffix} diubah ke \`${parsed.model}\`${parsed.effort ? ` (effort: \`${parsed.effort}\`)` : ""}.\n_Berlaku untuk sesi \`!agent\` baru berikutnya._`
    );
    return;
  }

  if (command === "ttl") {
    const sub = args.trim().toLowerCase();
    const overrideRaw = db.getSystemSetting("session_ttl_ms", null);
    const hasOverride = overrideRaw !== null && overrideRaw !== undefined && String(overrideRaw).trim() !== "";

    if (!sub) {
      const currentMs = sessionManager.getEffectiveSessionTtlMs();
      const defaultLabel = formatDurationLabel(config.sessionTtlMs);
      await reply(
        [
          `⏱️ *Konfigurasi Session TTL Global*`,
          `• *Status Aktif:* \`${formatDurationLabel(currentMs)}\` ${hasOverride ? "_(override via WA)_" : "_(default .env)_"}`,
          `• *Default .env:* \`${defaultLabel}\` | *Slot Maks:* ${config.maxActiveSessions} sesi (eviksi LRU otomatis)`,
          ``,
          `Gunakan:`,
          `• \`${prefix}ttl off\` — Matikan TTL (hanya hapus sesi terlama jika > ${config.maxActiveSessions} sesi aktif)`,
          `• \`${prefix}ttl 30m\` / \`${prefix}ttl 2h\` / \`${prefix}ttl 1d\` / \`${prefix}ttl 15\` _(menit)_`,
          `• \`${prefix}ttl reset\` — Kembalikan ke default \`.env\``
        ].join("\n")
      );
      return;
    }

    if (sub === "reset" || sub === "default") {
      db.deleteSystemSetting("session_ttl_ms");
      sessionManager.refreshAllTtlTimers();
      const effectiveMs = sessionManager.getEffectiveSessionTtlMs();
      auditCommand(msg, roleInfo, { action: "ttl_reset" });
      await reply(
        `🔄 Session TTL dikembalikan ke default \`.env\`: *${formatDurationLabel(effectiveMs)}*.\n_Langsung berlaku untuk semua sesi aktif._`
      );
      return;
    }

    const parsedMs = parseDurationMs(sub);
    if (parsedMs === null) {
      await reply(
        `ℹ️ Format TTL tidak valid. Contoh: \`${prefix}ttl off\`, \`${prefix}ttl 15m\`, \`${prefix}ttl 2h\`, \`${prefix}ttl 1d\`, atau \`${prefix}ttl reset\` (minimal 10 detik, maks 30 hari).`
      );
      return;
    }

    db.setSystemSetting("session_ttl_ms", String(parsedMs));
    sessionManager.refreshAllTtlTimers();
    auditCommand(msg, roleInfo, { action: "ttl_set", paramsSummary: { ms: parsedMs } });
    if (parsedMs === 0) {
      await reply(
        `✅ *Session TTL dimatikan (\`off\`).*\nSesi chat tidak akan kedaluwarsa karena idle dan hanya akan terhapus otomatis jika sesi aktif melebihi *${config.maxActiveSessions} slot* atau ditutup dengan \`${prefix}end\`.`
      );
    } else {
      await reply(
        `✅ *Session TTL diubah ke ${formatDurationLabel(parsedMs)}.*\n_Langsung berlaku untuk seluruh sesi yang aktif maupun sesi baru._`
      );
    }
    return;
  }

  if (command === "mute" || command === "block") {
    const resolved = resolveExplicitOrCurrentChat(args, msg.chatJid);
    if (resolved.invalidArg) {
      await reply(
        `ℹ️ Argumen target chat tidak valid: \`${resolved.invalidArg}\`.\nGunakan \`${prefix}mute\` (chat ini) atau \`${prefix}mute <chatJid>\` (lihat JID dengan \`${prefix}chats\`).`
      );
      return;
    }
    const target = resolved.targetChatJid;
    if (!(await checkModScopeForTarget(target))) return;

    db.upsertChatSettings(target, { muted: true });
    auditCommand(msg, roleInfo, { targetChatJid: target, action: "mute" });
    if (isMod) {
      ownerAlerts.notify({
        category: "mod_ops",
        severity: "info",
        title: "Mod mem-mute chat",
        actorName: msg.senderName,
        actorJid: msg.senderJid,
        actorRole: "mod",
        sourceChatJid: msg.chatJid,
        targetChatJid: target
      });
    }
    const isOther = target !== normalizeJidLower(msg.chatJid);
    await reply(
      isOther
        ? `🔇 *Chat \`${target}\` sekarang diblokir/mute.* Agent tidak akan merespons non-owner di sana sampai \`${prefix}unmute ${target}\`.`
        : `🔇 *Chat ini sekarang diblokir/mute.* Agent tidak akan merespons non-owner di sini sampai \`${prefix}unmute\`.`
    );
    return;
  }

  if (command === "unmute" || command === "unblock") {
    const resolved = resolveExplicitOrCurrentChat(args, msg.chatJid);
    if (resolved.invalidArg) {
      await reply(
        `ℹ️ Argumen target chat tidak valid: \`${resolved.invalidArg}\`.\nGunakan \`${prefix}unmute\` (chat ini) atau \`${prefix}unmute <chatJid>\`.`
      );
      return;
    }
    const target = resolved.targetChatJid;
    if (!(await checkModScopeForTarget(target))) return;

    db.upsertChatSettings(target, { muted: false });
    auditCommand(msg, roleInfo, { targetChatJid: target, action: "unmute" });
    if (isMod) {
      ownerAlerts.notify({
        category: "mod_ops",
        severity: "info",
        title: "Mod meng-unmute chat",
        actorName: msg.senderName,
        actorJid: msg.senderJid,
        actorRole: "mod",
        sourceChatJid: msg.chatJid,
        targetChatJid: target
      });
    }
    const isOther = target !== normalizeJidLower(msg.chatJid);
    await reply(
      isOther
        ? `🔊 *Chat \`${target}\` diaktifkan kembali.* Agent siap merespons.`
        : `🔊 *Chat ini diaktifkan kembali.* Agent siap merespons.`
    );
    return;
  }

  if (command === "blockuser" || command === "unblockuser") {
    const targetRaw =
      (msg.mentionedJids && msg.mentionedJids[0]) ||
      msg.quoted?.senderJid ||
      args.trim();
    if (!targetRaw) {
      await reply(`ℹ️ Sebutkan target dengan @mention, reply pesan user, atau tulis nomor/JID.`);
      return;
    }
    const normalized = normalizeUserTarget(targetRaw);
    if (!normalized || !isValidWhatsAppJid(normalized)) {
      await reply(`ℹ️ Target user tidak valid: \`${targetRaw}\`.`);
      return;
    }

    if (command === "blockuser") {
      const targetRole = resolveSenderRole({ senderJid: normalized }, { config, db });
      if (targetRole.isOwner || (isMod && targetRole.isMod)) {
        auditCommand(msg, roleInfo, {
          targetChatJid: normalized,
          action: "blockuser",
          outcome: "denied",
          reason: "cannot_block_privileged_role"
        });
        await reply(`🔒 Tidak dapat memblokir ${targetRole.isOwner ? "Owner Bot" : "sesama Mod Bot"}.`);
        return;
      }
      db.blockUser(normalized, `Blocked by ${roleInfo.role} via ${prefix}blockuser`);
      auditCommand(msg, roleInfo, { targetChatJid: normalized, action: "blockuser" });
      if (isMod) {
        ownerAlerts.notify({
          category: "mod_ops",
          severity: "warning",
          title: "Mod memblokir user",
          actorName: msg.senderName,
          actorJid: msg.senderJid,
          actorRole: "mod",
          sourceChatJid: msg.chatJid,
          targetChatJid: normalized
        });
      }
      await reply(`🚫 User \`${normalized}\` telah diblokir secara global.`);
    } else {
      const ok = db.unblockUser(normalized);
      auditCommand(msg, roleInfo, { targetChatJid: normalized, action: "unblockuser" });
      await reply(ok ? `✅ Blokir untuk \`${normalized}\` telah dicabut.` : `ℹ️ User \`${normalized}\` tidak ada di daftar blokir.`);
    }
    return;
  }

  if (command === "access") {
    const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(args);
    if (invalidChatArg) {
      await reply(`ℹ️ Format \`--chat\` tidak valid: \`${invalidChatArg}\`.`);
      return;
    }
    const parts = restArgs.split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "").toLowerCase();
    const explicitSecond = parts[1] && isValidWhatsAppJid(parts[1]) ? normalizeJidLower(parts[1]) : null;
    const effectiveChat = targetChatJid || explicitSecond || msg.chatJid;

    if (sub === "open" || sub === "whitelist") {
      db.setSystemSetting("access_mode", sub);
      auditCommand(msg, roleInfo, { action: "access_mode", paramsSummary: { mode: sub } });
      await reply(`🔐 Mode akses global diubah ke *${sub}*.`);
      return;
    }
    if (sub === "allow") {
      db.upsertChatSettings(effectiveChat, { allowed: true, muted: false });
      auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "access_allow" });
      await reply(`✅ Chat \`${effectiveChat}\` ditambahkan ke whitelist.`);
      return;
    }
    if (sub === "disallow") {
      db.upsertChatSettings(effectiveChat, { allowed: false });
      auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "access_disallow" });
      await reply(`🚫 Chat \`${effectiveChat}\` dihapus dari whitelist.`);
      return;
    }
    const mode = db.getSystemSetting("access_mode", "open");
    await reply(
      `🔐 *Mode Akses Saat Ini:* \`${mode}\`\nGunakan: \`${prefix}access open\`, \`${prefix}access whitelist\`, \`${prefix}access allow [jid]\`, atau \`${prefix}access disallow [jid]\`.`
    );
    return;
  }

  if (command === "groupstatus") {
    const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(args);
    if (invalidChatArg) {
      await reply(`ℹ️ Format \`--chat\` tidak valid: \`${invalidChatArg}\`.`);
      return;
    }
    const effectiveChat = targetChatJid || msg.chatJid;
    if (!(await checkModScopeForTarget(effectiveChat))) return;

    const sub = restArgs.trim().toLowerCase();
    const targetSuffix = targetChatJid ? ` (\`${effectiveChat}\`)` : "";
    if (!sub) {
      const chatCfg = db.getChatSettings(effectiveChat);
      const effective = chatCfg.groupStatusPolicy || config.defaultGroupStatusPolicy;
      await reply(
        `📢 *Kebijakan Story Grup${targetSuffix}:* \`${effective}\` ${chatCfg.groupStatusPolicy ? "_(khusus grup ini)_" : "_(default global)_"}\nGunakan: \`${prefix}groupstatus [--chat <jid>] members|admins|off|reset\`.`
      );
      return;
    }
    if (sub === "reset" || sub === "default") {
      db.upsertChatSettings(effectiveChat, { groupStatusPolicy: null });
      auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "groupstatus_reset" });
      await reply(
        `🔄 Kebijakan Story Grup${targetSuffix} dikembalikan ke default global: \`${config.defaultGroupStatusPolicy}\`.`
      );
      return;
    }
    const mapped = sub === "off" ? "disabled" : sub;
    if (!["members", "admins", "disabled"].includes(mapped)) {
      await reply(`ℹ️ Pilihan tidak valid. Gunakan: \`members\`, \`admins\`, \`off\`, atau \`reset\`.`);
      return;
    }
    db.upsertChatSettings(effectiveChat, { groupStatusPolicy: mapped });
    auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "groupstatus_set", paramsSummary: { policy: mapped } });
    await reply(`✅ Kebijakan Story Grup${targetSuffix} diubah ke *${mapped}*.`);
    return;
  }

  if (command === "memory") {
    const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(args);
    if (invalidChatArg) {
      await reply(`ℹ️ Format \`--chat\` tidak valid: \`${invalidChatArg}\`.`);
      return;
    }
    if (targetChatJid && !isOwner && !isMod) {
      await reply(`🔒 Mengelola memori lintas-chat hanya diizinkan untuk Mod Bot atau Owner Bot.`);
      return;
    }
    const effectiveChat = targetChatJid || msg.chatJid;
    if (targetChatJid && !(await checkModScopeForTarget(effectiveChat))) return;

    const targetSuffix = targetChatJid ? ` (\`${effectiveChat}\`)` : "";
    const parts = restArgs.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();

    if (sub === "list") {
      const items = db.listChatMemories(effectiveChat, { limit: 40 });
      if (items.length === 0) {
        await reply(`🧠 Belum ada memori tersimpan${targetSuffix || " untuk chat ini"}.`);
        return;
      }
      const lines = [`*🧠 Memori Tersimpan${targetSuffix} (${items.length}/${config.maxMemoriesPerChat}):*`];
      for (const m of items) {
        const lock = m.protected ? "🔒 " : "";
        const trigs = m.triggers.length > 0 ? ` _(${m.triggers.slice(0, 3).join(", ")})_` : "";
        lines.push(`• ${lock}\`${m.key}\` [${m.category}]${trigs}\n  ${m.content}`);
      }
      await reply(lines.join("\n"));
      return;
    }

    if (sub === "clear") {
      if (!isOwner && !isMod) {
        await reply(`🔒 Hanya Mod Bot atau Owner Bot yang dapat menjalankan \`${prefix}memory clear\`.`);
        return;
      }
      if (!(await checkModScopeForTarget(effectiveChat))) return;
      const removed = db.clearChatMemories(effectiveChat);
      auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "memory_clear", paramsSummary: { removed } });
      if (isMod) {
        ownerAlerts.notify({
          category: "mod_ops",
          severity: "warning",
          title: `Mod menghapus bersih memori (${removed} entri)`,
          actorName: msg.senderName,
          actorJid: msg.senderJid,
          actorRole: "mod",
          sourceChatJid: msg.chatJid,
          targetChatJid: effectiveChat
        });
      }
      await reply(`🧹 *${removed} memori${targetSuffix || " di chat ini"} telah dihapus bersih.*`);
      return;
    }

    if (sub === "del" || sub === "delete" || sub === "rm") {
      if (!isOwner && !isMod) {
        await reply(`🔒 Untuk menghapus memori tertentu, kamu bisa langsung minta AI (mis. \`!agent lupakan ...\`) atau minta Mod/Owner.`);
        return;
      }
      if (!(await checkModScopeForTarget(effectiveChat))) return;
      const target = parts.slice(1).join(" ").trim();
      if (!target) {
        await reply(`ℹ️ Sertakan key atau ID memori, contoh: \`${prefix}memory del person:andri\`.`);
        return;
      }
      const isNum = /^\d+$/.test(target);
      const deleted = db.deleteChatMemory({
        chatJid: effectiveChat,
        key: isNum ? null : target.toLowerCase(),
        id: isNum ? Number(target) : null
      });
      if (deleted) {
        auditCommand(msg, roleInfo, { targetChatJid: effectiveChat, action: "memory_del", paramsSummary: { target } });
      }
      await reply(deleted ? `✅ Memori \`${target}\`${targetSuffix} berhasil dihapus.` : `ℹ️ Memori \`${target}\` tidak ditemukan${targetSuffix || " di chat ini"}.`);
      return;
    }

    await reply(
      `ℹ️ Penggunaan: \`${prefix}memory [--chat <jid>] list\`${isOwner || isMod ? `, \`del <key|id>\`, atau \`clear\`` : ""}.`
    );
    return;
  }

  if (command === "schedules") {
    const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(args);
    if (invalidChatArg) {
      await reply(`ℹ️ Format \`--chat\` tidak valid: \`${invalidChatArg}\`.`);
      return;
    }
    if (targetChatJid && !isOwner && !isMod) {
      await reply(`🔒 Mengelola jadwal lintas-chat hanya diizinkan untuk Mod Bot atau Owner Bot.`);
      return;
    }
    const effectiveChat = targetChatJid || msg.chatJid;
    if (targetChatJid && !(await checkModScopeForTarget(effectiveChat))) return;

    const targetSuffix = targetChatJid ? ` (\`${effectiveChat}\`)` : "";
    const parts = restArgs.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();

    if (sub === "cancel" || sub === "del") {
      const targetId = parts[1];
      if (!targetId) {
        await reply(`ℹ️ Sertakan ID jadwal, contoh: \`${prefix}schedules cancel sch_xxxx\`.`);
        return;
      }
      const existing = db.getScheduledMessage(targetId);
      if (!existing || existing.status !== "pending") {
        await reply(`ℹ️ Jadwal \`${targetId}\` tidak ditemukan atau sudah tidak aktif.`);
        return;
      }
      if (!isOwner && !isMod && existing.chatJid !== msg.chatJid) {
        await reply(`ℹ️ Jadwal \`${targetId}\` tidak ditemukan di chat ini.`);
        return;
      }
      if (isMod && !(await checkModScopeForTarget(existing.chatJid))) return;

      const isCreator =
        existing.createdByJid === String(msg.senderJid || "").toLowerCase() ||
        existing.createdByJid === String(msg.senderLid || "").toLowerCase();
      if (!isOwner && !isMod && !isCreator) {
        await reply(`🔒 Hanya pembuat jadwal, Mod Bot, atau Owner yang bisa membatalkan jadwal \`${targetId}\`.`);
        return;
      }
      db.cancelScheduledMessage(targetId, existing.chatJid);
      auditCommand(msg, roleInfo, { targetChatJid: existing.chatJid, action: "schedule_cancel", paramsSummary: { targetId } });
      await reply(`🛑 Pengingat \`${targetId}\` telah dibatalkan.`);
      return;
    }

    const items = db.listScheduledMessages(effectiveChat, { status: "pending", limit: 20 });
    if (items.length === 0) {
      await reply(`⏰ Belum ada pengingat terjadwal aktif${targetSuffix || " di chat ini"}.`);
      return;
    }
    const lines = [`*⏰ Pengingat Terjadwal Aktif${targetSuffix} (${items.length}):*`];
    for (const s of items) {
      const when = new Date(s.runAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
      const rec = s.recurrence !== "once" ? ` _(${s.recurrence})_` : "";
      lines.push(`• \`${s.id}\` — *${when} WIB*${rec}\n  "${s.text.slice(0, 100)}"`);
    }
    await reply(lines.join("\n"));
    return;
  }

  if (command === "trigger") {
    await handleTriggerCommand({ args, prefix, msg, db, config, gatewayCall, reply });
    return;
  }

  if (command === "persona") {
    await handlePersonaCommand({
      args,
      prefix: prefix || "!",
      msg,
      db,
      config,
      gatewayCall,
      ownerAlerts,
      auditCommand,
      historyCleaner,
      reply
    });
    return;
  }

  if (command === "flush") {
    const isDryRun = /\b(--dry-run|dry-run|preview)\b/i.test(args);
    const activeIds = sessionManager.getActiveConversationIds();
    const uncleaned = db.listUncleanedBotAgySessions();
    if (isDryRun) {
      const eligible = uncleaned.filter((s) => !activeIds.includes(s.conversationId)).length;
      await reply(
        `🔍 *Flush Dry-Run Preview:*\n• Sesi agy bot siap dibersihkan: ${eligible}\n• Sesi aktif (dilindungi): ${activeIds.length}\nJalankan \`${prefix}flush\` tanpa \`dry-run\` untuk mengeksekusi.`
      );
      return;
    }

    const disposedStandby = agyPool.disposeStandby();
    await new Promise((r) => setTimeout(r, 400));
    const stats = historyCleaner.flushAll({ excludeConversationIds: activeIds });
    if (!sessionManager.isPaused()) agyPool.prewarm("both");
    auditCommand(msg, roleInfo, { action: "flush", paramsSummary: stats });

    await reply(
      `🧹 *Agy History Flush Selesai!*\n• Standby ditutup: ${disposedStandby}\n• Sesi bot dihapus: ${stats.flushedSessions} (${stats.removedArtifacts} artefak)\n• Sesi aktif dilewati: ${stats.skippedActive}\n• Sisa tercatat: ${stats.remainingTracked}\n_Chat agy pribadimu tidak disentuh._`
    );
  }
}

// -----------------------------------------------------------------------------
// Gateway Event Listeners (Decoupled Lifecycle!)
// -----------------------------------------------------------------------------
ipcClient.on("connected", () => {
  logger.info("[agent-daemon] Connected to wa-gateway IPC");
});

ipcClient.on("disconnected", () => {
  gatewaySnapshot = { ...gatewaySnapshot, state: "disconnected" };
  sessionManager.setPaused(true, "ipc_disconnected");
});

ipcClient.on("event", async (eventName, payload) => {
  if (eventName === "gateway.state") {
    gatewaySnapshot = { ...gatewaySnapshot, ...(payload || {}) };
    if (gatewaySnapshot.state === "connected") {
      sessionManager.setPaused(false, "gateway_connected");
      scheduler.tick().catch(() => {});
      announcerEngine.tick().catch(() => {});
    } else if (gatewaySnapshot.state === "logged_out") {
      logger.warn(
        { reason: payload?.reason, statusCode: payload?.statusCode },
        "[agent-daemon] wa-gateway LOGGED_OUT — pausing agent gracefully (daemon stays alive 24/7; run 'npm run relogin')"
      );
      sessionManager.setPaused(true, "gateway_logged_out");
    } else {
      sessionManager.setPaused(true, `gateway_${gatewaySnapshot.state}`);
    }
    return;
  }

  if (eventName === "message.received") {
    if (sessionManager.isPaused()) return;
    const msg = payload;
    if (!msg?.chatJid) return;

    const route = routeIncomingMessage(msg, { config, db });

    if (route.action === "ignore") {
      if (announcerEngine.hasPendingDisambiguation(msg.chatJid, msg.senderJid)) {
        await announcerEngine.handleDisambiguationReply(msg);
      }
      return;
    }

    if (route.action === "command") {
      await handleBuiltinCommand(msg, route);
      return;
    }

    if (route.action === "announce_ondemand") {
      await announcerEngine.handleOnDemandAnnounce(msg, {
        promptText: route.promptText,
        isOwner: Boolean(route.roleInfo?.isOwner || msg.isOwner)
      });
      return;
    }

    if (route.action === "reject_owner_only") {
      db.recordAuditLog({
        actorJid: msg.senderJid || msg.senderLid,
        actorName: msg.senderName,
        actorRole: route.actorRole || "user",
        sourceChatJid: msg.chatJid,
        targetChatJid: msg.chatJid,
        channel: "command",
        action: "trigger_escalation_denied",
        paramsSummary: { reason: route.reason, text: String(msg.text || "").slice(0, 80) },
        outcome: "denied",
        reason: route.reason
      });
      ownerAlerts.notify({
        category: "security",
        severity: "warning",
        title: "Percobaan eskalasi hak akses ditolak",
        actorName: msg.senderName,
        actorJid: msg.senderJid || msg.senderLid,
        actorRole: route.actorRole || "user",
        sourceChatJid: msg.chatJid,
        detail: `${route.reason}: "${String(msg.text || "").slice(0, 80)}"`
      });
      gatewayCall("send_reaction", {
        to: msg.chatJid,
        messageId: msg.id,
        key: msg.key,
        emoji: "🔒"
      }).catch(() => {});
      return;
    }

    if (route.action === "expired_once") {
      logger.info(
        { sessionId: route.session?.sessionId, chatJid: msg.chatJid },
        "[agent-daemon] Expired session replied once -> sending 1x ❌ and listener unbound"
      );
      gatewayCall("send_reaction", {
        to: msg.chatJid,
        messageId: msg.id,
        key: msg.key,
        emoji: "❌"
      }).catch(() => {});
      return;
    }

    if (route.action === "start_session") {
      const exemptCooldown = Boolean(route.roleInfo?.isOwner || route.roleInfo?.isMod || msg.isOwner);
      const waitSec = sessionManager.checkCooldown(msg.senderJid, exemptCooldown);
      if (waitSec > 0) {
        gatewayCall("send_reaction", {
          to: msg.chatJid,
          messageId: msg.id,
          key: msg.key,
          emoji: "⏱️"
        }).catch(() => {});
        return;
      }

      await sessionManager.startNewSession(msg, {
        promptText: route.promptText,
        isElevated: route.isElevated,
        ownerOnly: route.ownerOnly,
        sessionTier: route.sessionTier
      });
      return;
    }

    if (route.action === "continue_session") {
      await sessionManager.continueSession(route.session.sessionId, msg, {
        promptText: route.promptText
      });
    }
    return;
  }

  if (eventName === "newsletter.admin_invite") {
    if (sessionManager.isPaused()) return;
    await announcerEngine.handleChannelAdminInvite(payload).catch((err) => {
      logger.error({ err: err?.message }, "[agent-daemon] Error handling newsletter.admin_invite");
    });
    return;
  }

  if (eventName === "group.participants_update") {
    if (sessionManager.isPaused()) return;
    await handleGroupParticipantsUpdate(payload, {
      db,
      gatewayCall,
      getBotIdentities: () => [gatewaySnapshot.botJid, gatewaySnapshot.botLid].filter(Boolean),
      logger
    });
  }
});

// -----------------------------------------------------------------------------
// 24/7 Background Reaper (Runs Continuously Even While Paused on WA Logout!)
// -----------------------------------------------------------------------------
const maintenanceInterval = setInterval(() => {
  try {
    const gcCount = db.gcExpiredSessions(config.expiredRetentionMs);
    const expiredGates = approvalGate.expireStale();
    const prunedRaw = db.pruneOldRawPayloads();
    const activeIds = sessionManager.getActiveConversationIds();
    const pruned =
      config.cleanupAgyHistory && config.agyHistoryMode === "auto"
        ? historyCleaner.pruneExpired({ excludeConversationIds: activeIds })
        : { prunedCount: 0 };
    const staleDirs = historyCleaner.cleanupStaleSessionDirs(sessionManager.getActiveSandboxDirs());

    if (gcCount > 0 || expiredGates > 0 || prunedRaw > 0 || pruned.prunedCount > 0 || staleDirs > 0) {
      logger.info(
        {
          gcExpired: gcCount,
          expiredApprovals: expiredGates,
          prunedRawPayloads: prunedRaw,
          prunedAgy: pruned.prunedCount,
          staleSandboxDirs: staleDirs
        },
        "[agent-daemon] 24/7 hygiene sweep completed"
      );
    }
  } catch (err) {
    logger.warn({ err }, "[agent-daemon] Hygiene sweep warning");
  }
}, 15 * 60 * 1000);
if (maintenanceInterval.unref) maintenanceInterval.unref();

// -----------------------------------------------------------------------------
// Graceful Shutdown & Boot
// -----------------------------------------------------------------------------
async function shutdown(signal) {
  logger.info({ signal }, "[agent-daemon] Shutting down cleanly...");
  clearInterval(maintenanceInterval);
  scheduler.stop();
  announcerEngine.stop();
  approvalGate.stop();
  ipcClient.close();
  await approvalGate.waitForPendingExecutions();
  await sessionManager.shutdownAll();
  if (playwrightProxy) await playwrightProxy.stop();
  await bridgeServer.close();
  db.close();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

(async () => {
  sessionManager.restoreColdSessionsFromDb();
  historyCleaner.cleanupStaleSessionDirs(sessionManager.getActiveSandboxDirs());
  if (playwrightProxy) await playwrightProxy.start();
  await bridgeServer.start();
  scheduler.start();
  announcerEngine.start();
  approvalGate.start();
  ipcClient.start();
  logger.info(
    {
      bridgePort: config.internalBridgePort,
      playwrightProxyUrl: playwrightProxy ? playwrightProxy.getProxyUrl() : null,
      ipcSocket: config.ipcSocketPath,
      defaultModel: config.defaultModel,
      warmCap: config.maxActiveSessions,
      totalCap: config.maxTotalSessions,
      warmTtlMs: config.sessionTtlMs,
      coldTtlMs: config.coldSessionTtlMs
    },
    "[agent-daemon] Started 24/7 (waiting for wa-gateway connection)"
  );
})().catch((err) => {
  logger.fatal({ err }, "[agent-daemon] Fatal startup error");
  process.exit(1);
});
