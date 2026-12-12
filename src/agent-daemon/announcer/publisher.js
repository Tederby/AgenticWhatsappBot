import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stageMediaIntoSandbox } from "../session-manager.js";

/**
 * Validates live WhatsApp admin permissions right before publishing.
 * - For Groups (`@g.us`): BOTH the bot AND the job creator must currently be WhatsApp Group Admins.
 * - For Channels (`@newsletter`): Bot must currently hold `ADMIN` or `OWNER` viewer_metadata.role.
 */
export async function validateRuntimeTargetAdmin({
  target,
  creatorJid,
  creatorLid = null,
  gatewayCall
}) {
  const targetJid = String(target?.targetJid || target || "").trim().toLowerCase();
  if (!targetJid) {
    return { ok: false, reason: "Target JID kosong." };
  }

  if (targetJid.endsWith("@newsletter")) {
    try {
      const res = await gatewayCall("newsletter_metadata", { jid: targetJid }, 15000);
      const info = res?.data || null;
      if (!res?.ok || !info) {
        return {
          ok: false,
          reason: `Metadata Channel '${targetJid}' tidak dapat diverifikasi (${res?.error || "not found"}).`
        };
      }
      if (!info.isAdmin) {
        return {
          ok: false,
          reason: `Hak akses admin bot pada Channel '${info.name || targetJid}' telah dicabut (role saat ini: ${info.role}).`
        };
      }
      return { ok: true, targetJid, name: info.name || target?.name || targetJid, role: info.role };
    } catch (err) {
      return {
        ok: false,
        reason: `Gagal memverifikasi status admin Channel '${targetJid}': ${err?.message || err}`
      };
    }
  }

  if (targetJid.endsWith("@g.us")) {
    try {
      const res = await gatewayCall(
        "group_roles",
        {
          groupJid: targetJid,
          senderJid: creatorJid,
          senderLid: creatorLid,
          forceRefresh: true
        },
        15000
      );
      const roles = res?.data || null;
      if (!res?.ok || !roles) {
        return { ok: false, reason: `Gagal mengambil metadata grup '${targetJid}'.` };
      }
      if (!roles.botIsGroupAdmin) {
        return {
          ok: false,
          reason: `Bot bukan lagi admin di grup '${roles.subject || targetJid}'.`
        };
      }
      if (!roles.senderIsGroupAdmin) {
        return {
          ok: false,
          reason: `Pembuat job (${creatorJid}) bukan lagi admin di grup '${roles.subject || targetJid}'.`
        };
      }
      return {
        ok: true,
        targetJid,
        name: roles.subject || target?.name || targetJid,
        botRole: roles.botRole,
        senderRole: roles.senderRole
      };
    } catch (err) {
      return {
        ok: false,
        reason: `Gagal memverifikasi admin grup '${targetJid}': ${err?.message || err}`
      };
    }
  }

  return { ok: false, reason: `Tipe target tidak didukung untuk Announcer: '${targetJid}'.` };
}

/**
 * Delivers an announcement message (text or image+caption) to a single target,
 * automatically falling back to text if `@newsletter` media upload fails.
 * Never binds message IDs to any interactive chat session and never adds session footers.
 */
export async function deliverAnnouncementToTarget({
  gatewayCall,
  db,
  targetJid,
  text,
  filePath = null,
  jobId = null,
  triggerType = "scheduled",
  sourceUrl = null,
  itemKey = null,
  title = null,
  logger = console
}) {
  const cleanText = String(text || "").trim();
  const normTarget = String(targetJid || "").trim().toLowerCase();
  if (!normTarget) throw new Error("Missing targetJid");
  if (!cleanText && !filePath) throw new Error("Announcement text or filePath is required");

  let sentResult = null;
  let sentWithMedia = false;
  let mediaFallbackUsed = false;

  if (filePath && fs.existsSync(filePath)) {
    try {
      sentResult = await gatewayCall(
        "send_media",
        {
          to: normTarget,
          filePath,
          caption: cleanText || undefined
        },
        55000
      );
      sentWithMedia = true;
    } catch (err) {
      if (normTarget.endsWith("@newsletter") && cleanText) {
        logger.warn?.(
          { targetJid: normTarget, err: err?.message || String(err) },
          "[announcer-publisher] Newsletter media upload failed; falling back to text-only broadcast"
        );
        sentResult = await gatewayCall("send_message", {
          to: normTarget,
          text: cleanText
        });
        sentWithMedia = false;
        mediaFallbackUsed = true;
      } else {
        throw err;
      }
    }
  } else {
    sentResult = await gatewayCall("send_message", {
      to: normTarget,
      text: cleanText
    });
  }

  const messageId =
    sentResult?.messageId ||
    (Array.isArray(sentResult?.messageIds) ? sentResult.messageIds[sentResult.messageIds.length - 1] : null);

  db?.recordAnnouncerHistory({
    jobId,
    targetJid: normTarget,
    triggerType,
    sourceUrl,
    itemKey,
    title: title || cleanText.split("\n")[0]?.slice(0, 120) || null,
    summary: cleanText.slice(0, 600),
    messageId,
    hasMedia: sentWithMedia
  });

  return {
    ok: true,
    targetJid: normTarget,
    messageId,
    hasMedia: sentWithMedia,
    mediaFallbackUsed
  };
}

export function buildRuntimePublishPrompt({
  triggerType = "scheduled",
  job = null,
  targets = [],
  deliveryMode = "mirror",
  watcherItems = [],
  burstMode = "single",
  onDemandPrompt = "",
  attachedMedia = null,
  quoted = null,
  quotedMedia = null,
  historyByTarget = {},
  allowMedia = true,
  sandboxDir = ""
}) {
  const lines = [
    `[AGENTIC ANNOUNCER — EPHEMERAL RUNTIME PUBLISHER]`,
    `- Waktu Server Saat Ini (WIB): ${new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB`,
    `- Trigger: ${triggerType}`,
    `- Mode Pengiriman: ${deliveryMode} (${deliveryMode === "adaptive" ? "1x riset, gaya diadaptasi per target" : "1x riset, teks seragam ke semua target"})`,
    `- Media Diizinkan: ${allowMedia ? "Ya (opsional, pakai wa_announcer_download_image jika ingin menyertakan gambar dari URL)" : "Tidak (teks saja)"}`,
    `- Sandbox Ephemeral: ${sandboxDir}`
  ];

  lines.push(``);
  lines.push(`[DAFTAR TARGET TERVERIFIKASI]`);
  for (const t of targets) {
    const label = t.alias ? `${t.name} (alias: ${t.alias})` : t.name || t.targetJid;
    const override = t.personaOverride ? ` | Adaptasi gaya khusus: ${t.personaOverride}` : "";
    lines.push(`- ${label} -> \`${t.targetJid}\` [${t.targetType || (t.targetJid.endsWith("@newsletter") ? "channel" : "group")}]${override}`);
  }

  if (job?.personaPrompt) {
    lines.push(``);
    lines.push(`[PERSONA & GAYA BAHASA WAJIB]`);
    lines.push(job.personaPrompt);
  }

  if (Array.isArray(job?.styleExamples) && job.styleExamples.length > 0) {
    lines.push(``);
    lines.push(`[CONTOH GAYA TULISAN USER (ACUAN NADA, BUKAN TEMPLATE KAKU)]`);
    for (let i = 0; i < job.styleExamples.length; i++) {
      lines.push(`Contoh ${i + 1}:`);
      lines.push(`"""${String(job.styleExamples[i]).trim()}"""`);
    }
  }

  if (job?.topicInstructions) {
    lines.push(``);
    lines.push(`[INSTRUKSI TOPIK & SUMBER]`);
    lines.push(job.topicInstructions);
  }

  if (triggerType === "watcher" && watcherItems.length > 0) {
    lines.push(``);
    lines.push(
      `[ITEM BARU TERDETEKSI DARI WEB/FEED WATCHER — Mode: ${burstMode === "digest" ? "DIGEST GABUNGAN" : "REGULAR"}]`
    );
    for (let i = 0; i < watcherItems.length; i++) {
      const it = watcherItems[i];
      lines.push(`${i + 1}. Judul: ${it.title}`);
      if (it.link) lines.push(`   Link: ${it.link}`);
      if (it.publishedAt) lines.push(`   Terbit: ${it.publishedAt}`);
      if (it.summary) lines.push(`   Ringkasan: ${it.summary}`);
      if (it.imageUrl) lines.push(`   Gambar: ${it.imageUrl}`);
    }
  }

  if (triggerType === "ondemand") {
    lines.push(``);
    lines.push(`[PERMINTAAN ON-DEMAND (!announce)]`);
    lines.push(`"""${onDemandPrompt || "(lihat lampiran/quote)"}"""`);
    if (attachedMedia) {
      lines.push(
        `- Lampiran Media User: ${attachedMedia.mediaType} (${attachedMedia.mimetype}, path: ${attachedMedia.filePath}) — gunakan read_file pada path ini untuk mengidentifikasi/menganalisis gambar atau file tersebut!`
      );
    }
    if (quoted) {
      lines.push(`- Pesan Di-Quote: """${quoted.text || "(media)"}"""`);
      if (quotedMedia) {
        lines.push(
          `- Media Di-Quote: ${quotedMedia.mediaType} (${quotedMedia.mimetype}, path: ${quotedMedia.filePath}) — gunakan read_file untuk melihatnya!`
        );
      }
    }
  }

  // Inject recent post history per target for anti-repetition
  const targetKeys = Object.keys(historyByTarget || {});
  if (targetKeys.length > 0) {
    lines.push(``);
    lines.push(`[RIWAYAT POST TERAKHIR (ANTI-REPETISI — JANGAN ULANGI TOPIK ATAU KALIMAT PEMBUKA YANG SAMA)]`);
    for (const tJid of targetKeys) {
      const hist = historyByTarget[tJid] || [];
      if (hist.length === 0) continue;
      lines.push(`Target ${tJid}:`);
      for (const h of hist.slice(0, 6)) {
        const dt = new Date(h.createdAt).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
        lines.push(`- [${dt}] ${h.title ? `${h.title} — ` : ""}${String(h.summary || "").replace(/\s+/g, " ").slice(0, 140)}`);
      }
    }
  }

  lines.push(``);
  lines.push(`[ATURAN PENERBITAN RUNTIME — WAJIB DIIKUTI]`);
  lines.push(`1. Tulis pesan yang terasa 100% natural "seakan user sendiri yang mengetik" sesuai persona & contoh gaya. Hindari intro robotik seperti "Halo semuanya! Berikut berita hari ini:" kecuali diminta persona.`);
  lines.push(`2. Gunakan format WhatsApp (*bold*, _italic_). JANGAN pernah menambahkan footer sesi "> Balas chat ini..." atau embel-embel meta AI.`);
  lines.push(`3. Lakukan riset web bila diperlukan (search_web) untuk memastikan fakta akurat dan terbaru. JANGAN mengarang berita atau link palsu.`);
  if (deliveryMode === "adaptive" && targets.length > 1) {
    lines.push(`4. Mode ADAPTIVE: Lakukan riset 1x saja, lalu panggil tool \`wa_announcer_publish\` TERPISAH untuk setiap target dengan teks yang disesuaikan ke gaya masing-masing target.`);
  } else {
    lines.push(`4. Panggil tool \`wa_announcer_publish\` dengan \`targetJids: ${JSON.stringify(targets.map((t) => t.targetJid))}\` dan teks pengumuman final (plus \`filePath\` opsional jika melampirkan gambar).`);
  }
  lines.push(`5. Setelah \`wa_announcer_publish\` sukses, selesaikan giliran dengan ringkasan 1 baris saja (tidak perlu memanggil tool lain).`);

  return lines.join("\n");
}

/**
 * Ephemeral stateless publisher powered by `gemini-4-hydrogen-medium`.
 * Spawns a throwaway `agy` worker, runs 1 turn, guarantees cleanup of worker + sandbox + agy brain history.
 */
export class AnnouncerPublisher {
  constructor({ config, db, agyPool, bridgeServer, historyCleaner, gatewayCall, logger = console }) {
    this.config = config;
    this.db = db;
    this.agyPool = agyPool;
    this.bridgeServer = bridgeServer;
    this.historyCleaner = historyCleaner;
    this.gatewayCall = gatewayCall;
    this.logger = logger;
  }

  /**
   * Publishes a scheduled/watcher job or on-demand announcement using an ephemeral `agy` worker.
   */
  async runEphemeralPublish({
    triggerType = "scheduled",
    job = null,
    targets = [],
    creatorJid,
    creatorLid = null,
    creatorName = null,
    deliveryMode = "mirror",
    watcherItems = [],
    burstMode = "single",
    onDemandPrompt = "",
    attachedMediaData = null,
    quoted = null,
    quotedMediaData = null,
    allowMedia = true,
    autoPauseJobOnAdminRevoke = true
  }) {
    if (!Array.isArray(targets) || targets.length === 0) {
      return { ok: false, error: "Tidak ada target yang ditentukan." };
    }

    // 1. Runtime Admin Validation BEFORE spawning any LLM!
    const validTargets = [];
    const revokedTargets = [];
    for (const t of targets) {
      const check = await validateRuntimeTargetAdmin({
        target: t,
        creatorJid,
        creatorLid,
        gatewayCall: this.gatewayCall
      });
      if (check.ok) {
        validTargets.push({ ...t, name: check.name || t.name });
      } else {
        revokedTargets.push({ target: t, reason: check.reason });
      }
    }

    if (revokedTargets.length > 0 && autoPauseJobOnAdminRevoke && job?.id) {
      const reasons = revokedTargets.map((r) => `• ${r.target.name || r.target.targetJid}: ${r.reason}`).join("\n");
      this.db.setAnnouncerJobStatus(job.id, "paused", {
        lastError: revokedTargets.map((r) => r.reason).join("; ")
      });
      for (const rev of revokedTargets) {
        this.db.setAnnouncerTargetVerification(rev.target.targetJid, {
          verificationStatus: "revoked",
          botIsAdmin: false
        });
      }
      if (creatorJid) {
        await this.gatewayCall("send_message", {
          to: creatorJid,
          text: [
            `⚠️ *Announcer Job Di-Pause Otomatis*`,
            `• *Job:* ${job.title} (\`${job.id}\`)`,
            `• *Alasan:* Validasi admin gagal sebelum terbit:`,
            reasons,
            ``,
            `_Perbaiki status admin terlebih dahulu lalu aktifkan kembali lewat \`!announcer\`._`
          ].join("\n")
        }).catch(() => {});
      }
      if (validTargets.length === 0) {
        return {
          ok: false,
          pausedForAdminRevoke: true,
          error: revokedTargets.map((r) => r.reason).join("; ")
        };
      }
    }

    if (validTargets.length === 0) {
      return {
        ok: false,
        error: revokedTargets.map((r) => r.reason).join("; ") || "Validasi admin target gagal."
      };
    }

    // 2. Gather recent history per target for anti-repetition
    const historyByTarget = {};
    for (const t of validTargets) {
      historyByTarget[t.targetJid] = this.db.getRecentAnnouncerHistory(t.targetJid, {
        limit: 6,
        excludeBaseline: true
      });
    }

    // 3. Spawn ephemeral throwaway agy process (gemini-4-hydrogen-medium, announcer_runtime)
    const runId = `annrun_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const sandboxDir = path.join(this.config.announcerRuntimeDir, runId);
    fs.mkdirSync(sandboxDir, { recursive: true });

    const attachedMedia = attachedMediaData
      ? stageMediaIntoSandbox(attachedMediaData, sandboxDir, this.config.rootDir)
      : null;
    const quotedMedia = quotedMediaData
      ? stageMediaIntoSandbox(quotedMediaData, sandboxDir, this.config.rootDir)
      : null;

    const publishedDeliveries = [];
    const allowedTargetJids = validTargets.map((t) => String(t.targetJid).toLowerCase());
    const primaryItem = watcherItems[0] || null;

    const proc = this.agyPool.spawnEphemeral({
      sessionId: runId,
      chatJid: validTargets[0].targetJid,
      sessionTier: "announcer_runtime",
      model: this.config.announcerPublishModel || "gemini-4-hydrogen-medium",
      effort: null,
      sandboxDir,
      announcerContext: {
        jobId: job?.id || null,
        triggerType,
        allowedTargetJids,
        allowMedia: Boolean(allowMedia),
        sourceUrl: primaryItem?.link || primaryItem?.sourceUrl || null,
        itemKey: primaryItem?.itemKey || null,
        title: primaryItem?.title || null,
        onDelivered: (delivery) => publishedDeliveries.push(delivery)
      }
    });

    this.bridgeServer.setTokenTurnSender(proc.processToken, {
      senderJid: creatorJid,
      senderLid: creatorLid,
      senderName: creatorName || "Announcer Runtime",
      isOwner: false,
      isMod: false,
      botRole: "user",
      modScope: null
    });

    try {
      const prompt = buildRuntimePublishPrompt({
        triggerType,
        job,
        targets: validTargets,
        deliveryMode,
        watcherItems,
        burstMode,
        onDemandPrompt,
        attachedMedia,
        quoted,
        quotedMedia,
        historyByTarget,
        allowMedia,
        sandboxDir
      });

      const timeoutMs = Math.min(this.config.sandboxedTurnTimeoutMs || 900000, 300000);
      const res = await proc.sendTurn(prompt, {
        timeoutMs,
        inactivityTimeoutMs: 120000
      });

      // Fallback: if model wrote clean broadcast text directly to stdout without invoking wa_announcer_publish
      const cleanStdout = String(res?.stdout || "").trim();
      if (
        res?.ok &&
        publishedDeliveries.length === 0 &&
        cleanStdout &&
        !/^(SKIP|NO_UPDATE|TIDAK_ADA_UPDATE)\b/i.test(cleanStdout)
      ) {
        for (const t of validTargets) {
          const delivered = await deliverAnnouncementToTarget({
            gatewayCall: this.gatewayCall,
            db: this.db,
            targetJid: t.targetJid,
            text: cleanStdout,
            jobId: job?.id || null,
            triggerType,
            sourceUrl: primaryItem?.link || primaryItem?.sourceUrl || null,
            itemKey: primaryItem?.itemKey || null,
            title: primaryItem?.title || null,
            logger: this.logger
          });
          publishedDeliveries.push(delivered);
        }
      }

      if (!res?.ok && publishedDeliveries.length === 0) {
        return {
          ok: false,
          error: res?.stderr || (res?.timedOut ? "Ephemeral publisher timeout." : "Ephemeral publisher gagal.")
        };
      }

      // Record all watcher item keys into announcer_history for every published target so burst/digest items never re-trigger
      if (triggerType === "watcher" && watcherItems.length > 0 && publishedDeliveries.length > 0) {
        const deliveredJids = [...new Set(publishedDeliveries.map((d) => d.targetJid))];
        for (const tJid of deliveredJids) {
          for (const it of watcherItems) {
            if (!it?.itemKey) continue;
            if (!this.db.hasAnnouncerHistoryItemKey({ jobId: job?.id, targetJid: tJid, itemKey: it.itemKey })) {
              this.db.recordAnnouncerHistory({
                jobId: job?.id || null,
                targetJid: tJid,
                triggerType: "watcher",
                sourceUrl: it.link || it.sourceUrl || null,
                itemKey: it.itemKey,
                title: it.title || null,
                summary: it.summary || it.title || "(watcher item)"
              });
            }
          }
        }
      }

      return {
        ok: true,
        deliveries: publishedDeliveries,
        revokedTargets
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        deliveries: publishedDeliveries
      };
    } finally {
      const convId = proc.conversationId;
      this.bridgeServer.setTokenTurnSender(proc.processToken, null);
      this.bridgeServer.revokeToken(proc.processToken);
      proc.dispose();

      setTimeout(() => {
        this.historyCleaner?.cleanupSandboxDir?.(sandboxDir);
        if (convId && this.config.cleanupAgyHistory && this.config.agyHistoryMode === "auto") {
          this.historyCleaner?.deleteConversationArtifacts?.(convId);
        }
      }, 1500).unref?.();
    }
  }
}

export default AnnouncerPublisher;
