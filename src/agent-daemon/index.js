#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2 - Process 2: Agent Daemon (PM2: agent-daemon, 24/7)
 *
 * Completely decoupled from Baileys socket handshake:
 * - Connects to wa-gateway via resilient auto-reconnecting Unix Socket IPC.
 * - Pauses cleanly when wa-gateway is LOGGED_OUT / offline (NO restart needed!).
 * - Keeps running TTL session expiration, compact overview capture, and 24/7 agy history cleanup.
 * - Routes multi-prefix commands (! / .), parallel !agent sessions, and reply-to-AI continuations.
 */

import { spawnSync } from "node:child_process";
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
import { AgyHistoryCleaner } from "./history-cleaner.js";
import { BridgeServer } from "./bridge-server.js";
import { AgyProcessPool } from "./agy-pool.js";
import { SessionManager } from "./session-manager.js";
import { MessageScheduler } from "./scheduler.js";
import { routeIncomingMessage } from "./router.js";
import {
  handleGroupParticipantsUpdate,
  handleTriggerCommand
} from "./group-triggers.js";

ensureDirectories(config);
const logger = createLogger("agent-daemon");
const db = new BotDatabase(config.botDbPath);
const startedAt = Date.now();

// Mark any previously active DB sessions from an earlier daemon run as expired_unnotified
const recovered = db.expireOrphanedActiveSessions();
if (recovered > 0) {
  logger.info({ count: recovered }, "[agent-daemon] Marked orphaned sessions from prior run as expired_unnotified");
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

function getDaemonStatus() {
  const dbStats = db.getStats();
  const effectiveTtlMs = sessionManager ? sessionManager.getEffectiveSessionTtlMs() : config.sessionTtlMs;
  return {
    daemon: {
      status: sessionManager.isPaused() ? "PAUSED_WAITING_GATEWAY" : "ACTIVE",
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      defaultModel: formatModelLabel(config.defaultModel, config.defaultEffort),
      sessionTtlMs: effectiveTtlMs,
      sessionTtlSeconds: Math.floor(effectiveTtlMs / 1000),
      sessionTtlLabel: formatDurationLabel(effectiveTtlMs),
      activeSessions: sessionManager.listRuntimeSessions().length,
      maxActiveSessions: config.maxActiveSessions,
      pool: agyPool.getStats(),
      agyHistoryMode: config.agyHistoryMode,
      trackedAgySessions: dbStats.trackedAgy
    },
    gateway: gatewaySnapshot,
    database: dbStats
  };
}

let sessionManager = null;

const scheduler = new MessageScheduler({
  db,
  config,
  gatewayCall,
  isPausedFn: () => (sessionManager ? sessionManager.isPaused() : true),
  logger
});

const bridgeServer = new BridgeServer({
  config,
  db,
  gatewayCall,
  getDaemonStatus,
  scheduler,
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

// -----------------------------------------------------------------------------
// Built-in Command Handler
// -----------------------------------------------------------------------------
async function handleBuiltinCommand(msg, route) {
  const { command, args, prefix } = route;
  const reply = (text) =>
    gatewayCall("send_message", { to: msg.chatJid, text, quoteMessageId: msg.id }).catch(() => {});

  if (command === "help") {
    const p = prefix || "!";
    const effectiveTtlMs = sessionManager.getEffectiveSessionTtlMs();
    const ttlHint =
      effectiveTtlMs > 0
        ? `selama belum kedaluwarsa (${formatDurationLabel(effectiveTtlMs)})`
        : `selama sesi belum tergeser oleh sesi baru (LRU maks ${config.maxActiveSessions} sesi aktif)`;
    const lines = [
      `*🤖 AgenticWhatsappBot v2 — Panduan Singkat*`,
      `• \`${p}agent <prompt>\` atau \`${p}ai <prompt>\` _(bisa pakai prefix !, ., /)_ — Mulai sesi chat AI baru secara paralel.`,
      `• *Balas (Reply) pesan AI* — Melanjutkan sesi yang sama ${ttlHint}.`,
      `• \`${p}memory\` — Lihat daftar memori aktif khusus chat ini.`,
      `• \`${p}schedules\` — Lihat daftar pengingat terjadwal aktif di chat ini.`,
      ...(msg.isGroup
        ? [`• \`${p}trigger [welcome|goodbye|status|reset]\` — Atur pesan otomatis masuk/keluar grup _(Admin Grup / Owner)_.`]
        : []),
      `• \`${p}end\` / \`${p}cancel\` — Menghentikan/menutup sesi aktif milikmu.`
    ];
    if (msg.isOwner) {
      const adminCmd = config.adminTriggerWords?.[0] || "admin";
      const sharedList =
        config.sharedAdminTriggerWords?.length > 0
          ? config.sharedAdminTriggerWords
          : ["eai", "eagent", "sadmin", "sudo"];
      const sharedCmds = sharedList.map((w) => `\`${p}${w}\``).join(" / ");
      lines.push(``);
      lines.push(`*🔧 Perintah Khusus Owner:*`);
      lines.push(`• \`${p}${adminCmd} <prompt>\` atau \`${p}agent --elevated <prompt>\` — Sesi elevated di mana pun, DM/grup (Owner-only 🔒).`);
      lines.push(`• ${sharedCmds} \`<prompt>\` — Sesi elevated diinisiasi Owner, tapi semua orang bisa reply (🔓).`);
      lines.push(`• \`${p}model [nama|low|medium|high|reset|list]\` — Atur model khusus untuk chat ini.`);
      lines.push(`• \`${p}ttl [off|<durasi>|reset]\` — Atur TTL idle sesi secara live (mis. \`off\`, \`30m\`, \`2h\`).`);
      lines.push(`• \`${p}groupstatus [members|admins|off]\` — Atur siapa yang boleh up Story Grup di chat ini.`);
      lines.push(`• \`${p}memory del <key|id>\` / \`${p}memory clear\` — Hapus/bersihkan memori chat ini.`);
      lines.push(`• \`${p}mute\` / \`${p}unmute\` — Nonaktifkan/aktifkan respons bot di chat ini.`);
      lines.push(`• \`${p}blockuser <nomor/@tag>\` / \`${p}unblockuser\` — Blokir/buka user tertentu.`);
      lines.push(`• \`${p}access [open|whitelist|allow|disallow]\` — Atur mode akses global.`);
      lines.push(`• \`${p}status\` / \`${p}sessions\` — Cek status gateway, sesi aktif, dan pool.`);
      lines.push(`• \`${p}flush\` — Bersihkan paksa sesi agy idle milik bot.`);
    }
    await reply(lines.join("\n"));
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
      chatJid: msg.chatJid,
      isOwner: msg.isOwner
    });
    await reply(
      ended > 0
        ? `🛑 *${ended} sesi aktif berhasil ditutup & dibersihkan.*`
        : `ℹ️ Tidak ada sesi aktif milikmu yang sedang berjalan di chat ini.`
    );
    return;
  }

  if (command === "status" || command === "sessions") {
    const st = getDaemonStatus();
    const chatCfg = db.getChatSettings(msg.chatJid);
    const active = resolveChatModel(chatCfg, config);
    const accessMode = db.getSystemSetting("access_mode", "open");
    const sessions = sessionManager.listRuntimeSessions();

    const lines = [
      `*📊 Status AgenticWhatsappBot v2*`,
      `• *Daemon:* ${st.daemon.status} (uptime ${Math.floor(st.daemon.uptimeSeconds / 60)}m)`,
      `• *Gateway:* ${st.gateway.state} | Mode: *${st.gateway.effectiveBotMode}* (config: ${st.gateway.configuredBotMode})`,
      `• *Model Chat Ini:* \`${active.model}\`${active.effort ? ` (effort: \`${active.effort}\`)` : ""}${active.isOverride ? " _(override)_" : " _(default)_"}`,
      `• *Akses Global:* ${accessMode} | Chat Muted: ${chatCfg.muted ? "Ya" : "Tidak"} | Story Grup: ${chatCfg.groupStatusPolicy || config.defaultGroupStatusPolicy}`,
      `• *Standby Pool:* Sandboxed=${st.daemon.pool.sandboxedStandbyReady ? "🔥 Ready" : "idle"} | Elevated=${st.daemon.pool.elevatedStandbyReady ? "🔥 Ready" : "idle"}`,
      `• *Sesi Paralel:* ${sessions.length}/${config.maxActiveSessions} aktif | TTL: ${st.daemon.sessionTtlLabel}`,
      `• *Agy History:* mode=${config.agyHistoryMode} | tracked=${st.daemon.trackedAgySessions} | msg indexed=${st.database.messages}`,
      `• *Memory & Jadwal:* ${st.database.memories} memori tersimpan | ${st.database.pendingSchedules} pengingat aktif`
    ];

    if (sessions.length > 0) {
      lines.push(``);
      lines.push(`*🧵 Sesi Aktif:*`);
      for (const s of sessions) {
        const badge = s.isElevated ? (s.ownerOnly ? "🔒" : "🔓") : "📦";
        const stateIcon = s.running ? "⚙️" : "💤";
        lines.push(
          `• ${badge}${stateIcon} \`${s.sessionId}\` — *${s.initiatorName}* (${s.model}, ${s.turnCount} turn, idle ${s.idleSeconds}s)`
        );
      }
    }
    await reply(lines.join("\n"));
    return;
  }

  if (command === "model") {
    const parts = args.split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "").toLowerCase();

    if (!sub) {
      const chatCfg = db.getChatSettings(msg.chatJid);
      const active = resolveChatModel(chatCfg, config);
      const effortLine = active.effort ? `\n• Effort: \`${active.effort}\`` : "";
      await reply(
        `🧠 *Model Aktif untuk Chat Ini*\n• Model: \`${active.model}\`${effortLine}\n• Sumber: ${active.isOverride ? "_(khusus chat ini)_" : "_(mengikuti default global)_"}\n\nGunakan:\n• \`${prefix}model low\` / \`medium\` / \`high\`\n• \`${prefix}model <nama-model>\` _(opsional untuk base model: \`<base-model> <low|medium|high|xhigh|max>\`)_\n• \`${prefix}model reset\`\n• \`${prefix}model list\``
      );
      return;
    }

    if (sub === "list") {
      try {
        const res = spawnSync(config.agyBin, ["models"], { encoding: "utf-8", timeout: 10000 });
        const out = (res.stdout || res.stderr || "").trim();
        await reply(
          out
            ? `*📋 Daftar Model Tersedia (\`agy models\`):*\n\`\`\`\n${out.slice(0, 3000)}\n\`\`\``
            : `ℹ️ Gagal membaca daftar model. Shortcut tersedia: \`low\`, \`medium\`, \`high\`.`
        );
      } catch (err) {
        await reply(`❌ Gagal menjalankan \`agy models\`: ${err.message}`);
      }
      return;
    }

    if (sub === "reset" || sub === "default") {
      db.upsertChatSettings(msg.chatJid, { model: null, effort: null });
      const def = resolveChatModel(null, config);
      await reply(
        `🔄 Model untuk chat ini dikembalikan ke default global: \`${def.model}\`${def.effort ? ` (effort: \`${def.effort}\`)` : ""}.`
      );
      return;
    }

    if (MODEL_SHORTCUTS[sub]) {
      const preset = MODEL_SHORTCUTS[sub];
      db.upsertChatSettings(msg.chatJid, { model: preset.model, effort: preset.effort });
      await reply(
        `✅ Model khusus chat ini diubah ke \`${preset.model}\`${preset.effort ? ` (effort: \`${preset.effort}\`)` : ""}.\n_Berlaku untuk sesi \`!agent\` baru berikutnya di chat ini._`
      );
      return;
    }

    const parsed = parseModelCommandArgs(parts);
    db.upsertChatSettings(msg.chatJid, { model: parsed.model, effort: parsed.effort });
    await reply(
      `✅ Model khusus chat ini diubah ke \`${parsed.model}\`${parsed.effort ? ` (effort: \`${parsed.effort}\`)` : ""}.\n_Berlaku untuk sesi \`!agent\` baru berikutnya di chat ini._`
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
    if (parsedMs === 0) {
      await reply(
        `✅ *Session TTL dimatikan (\`off\`).*\nSesi chat tidak akan kedaluwarsa karena idle dan hanya akan terhapus otomatis (yang paling lama) jika sesi aktif melebihi *${config.maxActiveSessions} slot* atau ditutup dengan \`${prefix}end\`.`
      );
    } else {
      await reply(
        `✅ *Session TTL diubah ke ${formatDurationLabel(parsedMs)}.*\n_Langsung berlaku untuk seluruh sesi yang aktif maupun sesi baru._`
      );
    }
    return;
  }

  if (command === "mute" || command === "block") {
    const target = args.trim() || msg.chatJid;
    db.upsertChatSettings(target, { muted: true });
    await reply(
      `🔇 *Chat ini sekarang diblokir/mute.* Agent tidak akan merespons di sini sampai kamu mengetik \`${prefix}unmute\`.`
    );
    return;
  }

  if (command === "unmute" || command === "unblock") {
    const target = args.trim() || msg.chatJid;
    db.upsertChatSettings(target, { muted: false });
    await reply(`🔊 *Chat ini diaktifkan kembali.* Agent siap merespons.`);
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
    const normalized = targetRaw.includes("@")
      ? targetRaw.toLowerCase()
      : `${targetRaw.replace(/\D/g, "")}@s.whatsapp.net`;

    if (command === "blockuser") {
      db.blockUser(normalized, `Blocked by owner via ${prefix}blockuser`);
      await reply(`🚫 User \`${normalized}\` telah diblokir secara global.`);
    } else {
      const ok = db.unblockUser(normalized);
      await reply(ok ? `✅ Blokir untuk \`${normalized}\` telah dicabut.` : `ℹ️ User \`${normalized}\` tidak ada di daftar blokir.`);
    }
    return;
  }

  if (command === "access") {
    const sub = args.trim().toLowerCase();
    if (sub === "open" || sub === "whitelist") {
      db.setSystemSetting("access_mode", sub);
      await reply(`🔐 Mode akses global diubah ke *${sub}*.`);
      return;
    }
    if (sub === "allow") {
      db.upsertChatSettings(msg.chatJid, { allowed: true, muted: false });
      await reply(`✅ Chat ini ditambahkan ke whitelist.`);
      return;
    }
    if (sub === "disallow") {
      db.upsertChatSettings(msg.chatJid, { allowed: false });
      await reply(`🚫 Chat ini dihapus dari whitelist.`);
      return;
    }
    const mode = db.getSystemSetting("access_mode", "open");
    await reply(
      `🔐 *Mode Akses Saat Ini:* \`${mode}\`\nGunakan: \`${prefix}access open\`, \`${prefix}access whitelist\`, \`${prefix}access allow\`, atau \`${prefix}access disallow\`.`
    );
    return;
  }

  if (command === "groupstatus") {
    const sub = args.trim().toLowerCase();
    if (!sub) {
      const chatCfg = db.getChatSettings(msg.chatJid);
      const effective = chatCfg.groupStatusPolicy || config.defaultGroupStatusPolicy;
      await reply(
        `📢 *Kebijakan Story Grup Chat Ini:* \`${effective}\` ${chatCfg.groupStatusPolicy ? "_(khusus grup ini)_" : "_(default global)_"}\nGunakan: \`${prefix}groupstatus members\`, \`${prefix}groupstatus admins\`, \`${prefix}groupstatus off\`, atau \`${prefix}groupstatus reset\`.`
      );
      return;
    }
    if (sub === "reset" || sub === "default") {
      db.upsertChatSettings(msg.chatJid, { groupStatusPolicy: null });
      await reply(
        `🔄 Kebijakan Story Grup dikembalikan ke default global: \`${config.defaultGroupStatusPolicy}\`.`
      );
      return;
    }
    const mapped = sub === "off" ? "disabled" : sub;
    if (!["members", "admins", "disabled"].includes(mapped)) {
      await reply(`ℹ️ Pilihan tidak valid. Gunakan: \`members\`, \`admins\`, \`off\`, atau \`reset\`.`);
      return;
    }
    db.upsertChatSettings(msg.chatJid, { groupStatusPolicy: mapped });
    await reply(`✅ Kebijakan Story Grup untuk chat ini diubah ke *${mapped}*.`);
    return;
  }

  if (command === "memory") {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();

    if (sub === "list") {
      const items = db.listChatMemories(msg.chatJid, { limit: 40 });
      if (items.length === 0) {
        await reply(`🧠 Belum ada memori tersimpan untuk chat ini.`);
        return;
      }
      const lines = [`*🧠 Memori Tersimpan di Chat Ini (${items.length}/${config.maxMemoriesPerChat}):*`];
      for (const m of items) {
        const lock = m.protected ? "🔒 " : "";
        const trigs = m.triggers.length > 0 ? ` _(${m.triggers.slice(0, 3).join(", ")})_` : "";
        lines.push(`• ${lock}\`${m.key}\` [${m.category}]${trigs}\n  ${m.content}`);
      }
      await reply(lines.join("\n"));
      return;
    }

    if (sub === "clear") {
      if (!msg.isOwner) {
        await reply(`🔒 Hanya Owner Bot yang dapat menjalankan \`${prefix}memory clear\`.`);
        return;
      }
      const removed = db.clearChatMemories(msg.chatJid);
      await reply(`🧹 *${removed} memori di chat ini telah dihapus bersih.*`);
      return;
    }

    if (sub === "del" || sub === "delete" || sub === "rm") {
      if (!msg.isOwner) {
        await reply(`🔒 Untuk menghapus memori tertentu, kamu bisa langsung minta AI (mis. \`!agent lupakan ...\`) atau minta Owner.`);
        return;
      }
      const target = parts.slice(1).join(" ").trim();
      if (!target) {
        await reply(`ℹ️ Sertakan key atau ID memori, contoh: \`${prefix}memory del person:andri\`.`);
        return;
      }
      const isNum = /^\d+$/.test(target);
      const deleted = db.deleteChatMemory({
        chatJid: msg.chatJid,
        key: isNum ? null : target.toLowerCase(),
        id: isNum ? Number(target) : null
      });
      await reply(deleted ? `✅ Memori \`${target}\` berhasil dihapus.` : `ℹ️ Memori \`${target}\` tidak ditemukan di chat ini.`);
      return;
    }

    await reply(
      `ℹ️ Penggunaan: \`${prefix}memory list\`${msg.isOwner ? `, \`${prefix}memory del <key|id>\`, atau \`${prefix}memory clear\`` : ""}.`
    );
    return;
  }

  if (command === "schedules") {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || "list").toLowerCase();

    if (sub === "cancel" || sub === "del") {
      const targetId = parts[1];
      if (!targetId) {
        await reply(`ℹ️ Sertakan ID jadwal, contoh: \`${prefix}schedules cancel sch_xxxx\`.`);
        return;
      }
      const existing = db.getScheduledMessage(targetId);
      if (!existing || existing.chatJid !== msg.chatJid || existing.status !== "pending") {
        await reply(`ℹ️ Jadwal \`${targetId}\` tidak ditemukan atau sudah tidak aktif di chat ini.`);
        return;
      }
      const isCreator =
        existing.createdByJid === String(msg.senderJid || "").toLowerCase() ||
        existing.createdByJid === String(msg.senderLid || "").toLowerCase();
      if (!msg.isOwner && !isCreator) {
        await reply(`🔒 Hanya pembuat jadwal atau Owner yang bisa membatalkan jadwal \`${targetId}\`.`);
        return;
      }
      db.cancelScheduledMessage(targetId, msg.chatJid);
      await reply(`🛑 Pengingat \`${targetId}\` telah dibatalkan.`);
      return;
    }

    const items = db.listScheduledMessages(msg.chatJid, { status: "pending", limit: 20 });
    if (items.length === 0) {
      await reply(`⏰ Belum ada pengingat terjadwal aktif di chat ini.`);
      return;
    }
    const lines = [`*⏰ Pengingat Terjadwal Aktif (${items.length}):*`];
    for (const s of items) {
      const when = new Date(s.runAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
      const rec = s.recurrence !== "once" ? ` _(${s.recurrence})_` : "";
      lines.push(`• \`${s.id}\` — *${when} WIB*${rec}\n  "${s.text.slice(0, 100)}"`);
    }
    await reply(lines.join("\n"));
    return;
  }

  if (command === "trigger") {
    await handleTriggerCommand({ args, prefix, msg, db, gatewayCall, reply });
    return;
  }

  if (command === "flush") {
    const disposedStandby = agyPool.disposeStandby();
    await new Promise((r) => setTimeout(r, 400));
    const activeIds = sessionManager.getActiveConversationIds();
    const stats = historyCleaner.flushAll({ excludeConversationIds: activeIds });
    if (!sessionManager.isPaused()) agyPool.prewarm("both");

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

    if (route.action === "ignore") return;

    if (route.action === "command") {
      await handleBuiltinCommand(msg, route);
      return;
    }

    if (route.action === "reject_owner_only") {
      gatewayCall("send_reaction", {
        to: msg.chatJid,
        messageId: msg.id,
        key: msg.key,
        emoji: "🔒"
      }).catch(() => {});
      return;
    }

    if (route.action === "expired_once") {
      // One-shot ❌ reaction (router already atomically unbound all listeners for this session!)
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
      const waitSec = sessionManager.checkCooldown(msg.senderJid, msg.isOwner);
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
        ownerOnly: route.ownerOnly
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
    const prunedRaw = db.pruneOldRawPayloads();
    const activeIds = sessionManager.getActiveConversationIds();
    const pruned =
      config.cleanupAgyHistory && config.agyHistoryMode === "auto"
        ? historyCleaner.pruneExpired({ excludeConversationIds: activeIds })
        : { prunedCount: 0 };
    const staleDirs = historyCleaner.cleanupStaleSessionDirs(sessionManager.getActiveSandboxDirs());

    if (gcCount > 0 || prunedRaw > 0 || pruned.prunedCount > 0 || staleDirs > 0) {
      logger.info(
        { gcExpired: gcCount, prunedRawPayloads: prunedRaw, prunedAgy: pruned.prunedCount, staleSandboxDirs: staleDirs },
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
  ipcClient.close();
  await sessionManager.shutdownAll();
  await bridgeServer.close();
  db.close();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

(async () => {
  // Startup cleanup of stale sandbox/sessions dirs left over from previous crash
  historyCleaner.cleanupStaleSessionDirs([]);
  await bridgeServer.start();
  scheduler.start();
  ipcClient.start();
  logger.info(
    {
      bridgePort: config.internalBridgePort,
      ipcSocket: config.ipcSocketPath,
      defaultModel: config.defaultModel,
      sessionTtlMs: config.sessionTtlMs
    },
    "[agent-daemon] Started 24/7 (waiting for wa-gateway connection)"
  );
})().catch((err) => {
  logger.fatal({ err }, "[agent-daemon] Fatal startup error");
  process.exit(1);
});
