import { fetchSourceItems } from "./feed-fetcher.js";
import {
  applyBurstProtection,
  computeNextAnnouncerRunAt,
  evaluateTargetCooldown,
  getQuietHoursWakeTime,
  isInQuietHours,
  resolveOnDemandTargets
} from "./policy.js";

const PENDING_DISAMBIGUATION_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * 24/7 Autonomous & On-Demand Announcer Engine running inside `agent-daemon`.
 *
 * Responsibilities:
 * - Scheduled Trigger execution (WIB daily/weekly/interval) with Quiet Hours & per-target Cooldown
 * - Lightweight Web/Feed Watcher polling (ZERO LLM calls when no new items; mandatory baseline seeding,
 *   burst protection, Quiet Hours queueing, per-target cooldown)
 * - On-Demand `!announce` handling with 4-step multi-target resolution & 1x brief disambiguation
 * - Channel Admin Invite (`newsletter.admin_invite`) handler: auto-accept attempt + fallback Owner DM alert
 *   + periodic verification via `newsletterMetadata('jid', jid)` -> `viewer_metadata.role === ADMIN|OWNER`
 */
export class AnnouncerEngine {
  constructor({
    config,
    db,
    gatewayCall,
    publisher,
    ownerAlerts = null,
    isPausedFn = () => false,
    fetchSourceFn = fetchSourceItems,
    logger = console,
    tickIntervalMs = 30000
  }) {
    this.config = config;
    this.db = db;
    this.gatewayCall = gatewayCall;
    this.publisher = publisher;
    this.ownerAlerts = ownerAlerts;
    this.isPausedFn = isPausedFn;
    this.fetchSourceFn = fetchSourceFn;
    this.logger = logger;
    this.tickIntervalMs = tickIntervalMs;

    this._timer = null;
    this._ticking = false;
    this._runningJobs = new Set();
    this._lastChannelVerifyAt = 0;

    // Pending 1x disambiguation state for `!announce`: key = `${chatJid}::${senderJid}`
    this._pendingDisambiguations = new Map();
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.tickIntervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Scans & updates a user's savedata targets (`announcer_targets`):
   * - Groups/Communities where user is admin (matched via PN & LID)
   * - Verified WhatsApp Channels (and refreshes any `pending_accept` channels via `newsletter_metadata`)
   * - For Bot Owner: also discovers channels where the bot account is already OWNER/ADMIN via `newsletter_list_subscribed`
   */
  async scanAndSyncUserTargets({ userJid, userLid = null, isOwner = false }) {
    const normOwner = String(userJid || userLid || "").trim().toLowerCase();
    if (!normOwner) throw new Error("Missing userJid for target scan");

    const scanRes = await this.gatewayCall(
      "scan_user_admin_groups",
      { userJid, userLid },
      25000
    );
    const groups = Array.isArray(scanRes?.data?.groups) ? scanRes.data.groups : [];
    const presentGroupJids = [];

    for (const g of groups) {
      presentGroupJids.push(g.targetJid);
      this.db.upsertAnnouncerTarget({
        ownerJid: normOwner,
        ownerLid: userLid,
        targetJid: g.targetJid,
        targetType: g.targetType || (g.isCommunityAnnounce ? "community_announce" : "group"),
        name: g.name || g.targetJid,
        isAnnouncementOnly: Boolean(g.isAnnouncementOnly),
        botIsAdmin: Boolean(g.botIsAdmin),
        userIsAdmin: true,
        verificationStatus: g.botIsAdmin ? "verified" : "needs_bot_admin",
        metadata: {
          size: g.size,
          userRole: g.userRole,
          botRole: g.botRole,
          isCommunity: g.isCommunity,
          linkedParent: g.linkedParent
        }
      });
    }

    this.db.markMissingGroupTargetsRevoked([userJid, userLid], presentGroupJids);

    // Refresh any existing channel targets belonging to this user
    const existingTargets = this.db.listAnnouncerTargets([userJid, userLid], {
      includePending: true,
      includeRevoked: false
    });
    for (const t of existingTargets) {
      if (t.targetType !== "channel") continue;
      await this._verifyChannelTarget(t);
    }

    // For Owner Bot: also auto-import channels where the bot account itself is OWNER or ADMIN
    if (isOwner) {
      try {
        const subRes = await this.gatewayCall("newsletter_list_subscribed", {}, 15000);
        const channels = Array.isArray(subRes?.data?.channels) ? subRes.data.channels : [];
        for (const ch of channels) {
          if (!ch?.id || !ch.isAdmin) continue;
          this.db.upsertAnnouncerTarget({
            ownerJid: normOwner,
            ownerLid: userLid,
            targetJid: ch.id,
            targetType: "channel",
            name: ch.name || ch.id,
            botIsAdmin: true,
            userIsAdmin: true,
            verificationStatus: "verified",
            metadata: {
              role: ch.role,
              subscribers: ch.subscribers,
              invite: ch.invite
            }
          });
        }
      } catch (err) {
        this.logger.warn?.({ err: err?.message }, "[announcer] newsletter_list_subscribed scan warning");
      }
    }

    return this.db.listAnnouncerTargets([userJid, userLid], {
      includePending: true,
      includeRevoked: false
    });
  }

  async _verifyChannelTarget(target) {
    try {
      const metaRes = await this.gatewayCall("newsletter_metadata", { jid: target.targetJid }, 12000);
      const info = metaRes?.data;
      if (metaRes?.ok && info?.isAdmin) {
        this.db.setAnnouncerTargetVerification(target.targetJid, {
          verificationStatus: "verified",
          botIsAdmin: true,
          name: info.name || target.name
        });
        return { verified: true, info };
      }
    } catch {}
    return { verified: false, info: null };
  }

  /**
   * Handles incoming `newsletter.admin_invite` event from `wa-gateway`:
   * 1. Records the invite sender as the verified legitimate owner of that Channel in `announcer_targets`.
   * 2. Attempts programmatic auto-accept via `newsletter_accept_admin_invite`.
   * 3. If WhatsApp accepts -> marks `verified` and notifies sender.
   * 4. If WhatsApp rejects/requires primary phone tap -> saves as `pending_accept`, notifies Owner Bot DM
   *    to tap "Terima", and verifies automatically via `newsletterMetadata` polling!
   */
  async handleChannelAdminInvite(payload) {
    if (!payload?.newsletterJid) return { ok: false, reason: "missing_newsletter_jid" };
    const senderJid = String(payload.senderJid || payload.senderLid || "").trim().toLowerCase();
    const newsletterJid = String(payload.newsletterJid).trim().toLowerCase();
    const newsletterName = String(payload.newsletterName || newsletterJid).trim();

    if (!senderJid) return { ok: false, reason: "missing_sender" };

    // Attempt auto-accept via gateway
    let acceptRes = null;
    try {
      const rpc = await this.gatewayCall("newsletter_accept_admin_invite", { newsletterJid }, 15000);
      acceptRes = rpc?.data || null;
    } catch (err) {
      acceptRes = { accepted: false, verifiedAdmin: false, reason: err?.message || String(err) };
    }

    const verified = Boolean(acceptRes?.verifiedAdmin);
    const saved = this.db.upsertAnnouncerTarget({
      ownerJid: senderJid,
      ownerLid: payload.senderLid || null,
      targetJid: newsletterJid,
      targetType: "channel",
      name: acceptRes?.metadata?.name || newsletterName,
      botIsAdmin: verified,
      userIsAdmin: true,
      verificationStatus: verified ? "verified" : "pending_accept",
      inviteSenderJid: senderJid,
      inviteExpiresAt: payload.inviteExpiration || null,
      metadata: {
        role: acceptRes?.role || (verified ? "ADMIN" : "PENDING"),
        caption: payload.caption || null
      }
    });

    if (verified) {
      await this.gatewayCall("send_message", {
        to: payload.chatJid || senderJid,
        text: `✅ *Undangan Admin Channel Diterima & Terverifikasi!*\n• *Channel:* ${saved.name}\n• *JID:* \`${newsletterJid}\`\n• *Status:* Siap dipakai di \`!announcer\` maupun \`!announce\`.`
      }).catch(() => {});
      return { ok: true, mode: "auto_accepted", target: saved };
    }

    // Fallback: Notify Owner Bot to tap "Terima" on bot phone + confirm receipt to invite sender
    const ownerDm = this.config?.ownerJids?.[0] || this.config?.ownerLids?.[0] || null;
    if (ownerDm) {
      await this.gatewayCall("send_message", {
        to: ownerDm,
        text: [
          `📢 *Channel Admin Invite Diterima (Perlu Klik "Terima" di HP Bot)*`,
          `• *Channel:* ${newsletterName} (\`${newsletterJid}\`)`,
          `• *Pengirim (Pemilik Sah):* ${payload.senderName || senderJid} (\`${senderJid}\`)`,
          `• *Status Auto-Accept:* ${acceptRes?.reason || "WhatsApp mewajibkan konfirmasi di HP utama bot."}`,
          ``,
          `Silakan buka chat undangan di HP bot dan klik *"Terima"*. Bot akan otomatis memverifikasi status admin Channel ini.`
        ].join("\n")
      }).catch(() => {});
    }

    if (payload.chatJid && payload.chatJid !== ownerDm) {
      await this.gatewayCall("send_message", {
        to: payload.chatJid,
        text: [
          `📩 *Undangan Admin Channel Tercatat!*`,
          `• *Channel:* ${newsletterName}`,
          `• *Status:* Menunggu Owner Bot mengklik *"Terima"* di HP bot (WhatsApp tidak mengizinkan auto-accept dari linked device).`,
          `Setelah diklik, Channel otomatis terverifikasi ke akunmu dan siap dipakai di \`!announcer\`.`
        ].join("\n")
      }).catch(() => {});
    }

    return { ok: true, mode: "pending_owner_tap", target: saved };
  }

  /**
   * 24/7 periodic tick:
   * 1. Verifies any `pending_accept` channels (every 2 minutes)
   * 2. Executes due `scheduled` and `watcher` announcer jobs
   */
  async tick(nowMs = Date.now()) {
    if (this._ticking || this.isPausedFn()) {
      return { processed: 0, skippedPaused: this.isPausedFn() };
    }
    this._ticking = true;
    let processed = 0;

    try {
      // 1. Periodic verification of pending Channel Admin Invites (every 2 min)
      if (nowMs - this._lastChannelVerifyAt >= 120000) {
        this._lastChannelVerifyAt = nowMs;
        const pendingChannels = this.db.listPendingChannelTargets();
        for (const ch of pendingChannels) {
          if (this.isPausedFn()) break;
          const v = await this._verifyChannelTarget(ch);
          if (v.verified && ch.ownerJid) {
            await this.gatewayCall("send_message", {
              to: ch.ownerJid,
              text: `✅ *Channel Terverifikasi!* Bot sekarang sudah menjadi admin di *${v.info?.name || ch.name}* (\`${ch.targetJid}\`). Siap diatur lewat \`!announcer\`!`
            }).catch(() => {});
          }
        }
      }

      // 2. Process due active scheduled & watcher jobs
      const dueJobs = this.db.listDueAnnouncerJobs(nowMs, 10);
      for (const job of dueJobs) {
        if (this.isPausedFn()) break;
        if (this._runningJobs.has(job.id)) continue;

        this._runningJobs.add(job.id);
        try {
          if (job.triggerType === "scheduled") {
            await this._processScheduledJob(job, nowMs);
            processed++;
          } else if (job.triggerType === "watcher") {
            await this._processWatcherJob(job, nowMs);
            processed++;
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.error?.({ jobId: job.id, err: errMsg }, "[announcer] Job tick error");
          const fallbackNext = computeNextAnnouncerRunAt(job, nowMs);
          this.db.updateAnnouncerJobRuntimeState(job.id, {
            nextRunAt: fallbackNext,
            lastError: errMsg
          });
        } finally {
          this._runningJobs.delete(job.id);
        }
      }
    } finally {
      this._ticking = false;
    }

    return { processed, skippedPaused: false };
  }

  _checkTargetsCooldown(job, nowMs) {
    const cooldownMinutes = Number(job.cooldownMinutes ?? this.config.announcerDefaultCooldownMinutes ?? 30);
    let maxReadyAt = nowMs;
    const readyTargets = [];
    for (const t of job.targets || []) {
      const lastTs = this.db.getLastPublishTimestampForTarget(t.targetJid);
      const cd = evaluateTargetCooldown({ lastPublishTs: lastTs, cooldownMinutes, nowMs });
      if (cd.onCooldown) {
        if (cd.readyAt > maxReadyAt) maxReadyAt = cd.readyAt;
      } else {
        readyTargets.push(t);
      }
    }
    return {
      readyTargets,
      allOnCooldown: readyTargets.length === 0,
      nextReadyAt: maxReadyAt
    };
  }

  async _processScheduledJob(job, nowMs) {
    // Quiet Hours check: defer cleanly until wake-up time
    if (isInQuietHours(job.quietHours, nowMs)) {
      const wakeAt = getQuietHoursWakeTime(job.quietHours, nowMs);
      this.db.updateAnnouncerJobRuntimeState(job.id, { nextRunAt: wakeAt });
      this.logger.info?.({ jobId: job.id, wakeAt }, "[announcer] Scheduled job deferred for Quiet Hours");
      return { action: "deferred_quiet_hours", wakeAt };
    }

    // Per-target cooldown check
    const cdCheck = this._checkTargetsCooldown(job, nowMs);
    if (cdCheck.allOnCooldown) {
      this.db.updateAnnouncerJobRuntimeState(job.id, { nextRunAt: cdCheck.nextReadyAt });
      this.logger.info?.({ jobId: job.id, nextReadyAt: cdCheck.nextReadyAt }, "[announcer] Scheduled job deferred for cooldown");
      return { action: "deferred_cooldown", nextReadyAt: cdCheck.nextReadyAt };
    }

    const nextRunAt = computeNextAnnouncerRunAt(job, nowMs);
    const res = await this.publisher.runEphemeralPublish({
      triggerType: "scheduled",
      job,
      targets: cdCheck.readyTargets,
      creatorJid: job.creatorJid,
      creatorLid: job.creatorLid,
      creatorName: job.creatorName,
      deliveryMode: job.deliveryMode || "mirror",
      allowMedia: job.allowMedia !== false,
      autoPauseJobOnAdminRevoke: true
    });

    if (!res.pausedForAdminRevoke) {
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        nextRunAt,
        lastRunAt: nowMs,
        lastError: res.ok ? null : res.error || "publish_failed"
      });
    }
    return { action: res.ok ? "published" : "failed", result: res };
  }

  /**
   * Lightweight Node.js Web/Feed Watcher:
   * - Fetches RSS/Atom/JSON/HTML directly without invoking any LLM.
   * - Performs mandatory baseline seeding on first run (`seeded !== true`) so old articles are NEVER spammed.
   * - Queues newly found items during Quiet Hours or Cooldown until wake/ready time.
   * - Applies Burst Protection (merge into digest or cap per cycle).
   * - Spawns ephemeral `gemini-4-hydrogen-medium` ONLY when genuine new items are ready to publish!
   */
  async _processWatcherJob(job, nowMs) {
    const wc = job.watcherConfig || {};
    const urls = Array.isArray(wc.urls) ? wc.urls.filter(Boolean) : [];
    const nextPollAt = computeNextAnnouncerRunAt(job, nowMs);

    if (urls.length === 0) {
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        nextRunAt: nextPollAt,
        lastError: "Tidak ada URL sumber pada watcher."
      });
      return { action: "no_urls" };
    }

    // 1. Poll all configured sources purely in Node.js (ZERO LLM!)
    const fetchedAll = [];
    const fetchErrors = [];
    for (const url of urls) {
      const res = await this.fetchSourceFn(url);
      if (res.ok && Array.isArray(res.items)) {
        fetchedAll.push(...res.items);
      } else if (!res.ok) {
        fetchErrors.push(`${url}: ${res.error || "fetch_failed"}`);
      }
    }

    // 2. Mandatory Baseline Seeding on first activation (never spam old news!)
    if (!wc.seeded) {
      const primaryTarget = job.targets?.[0]?.targetJid || "baseline@announcer";
      let seededCount = 0;
      for (const it of fetchedAll) {
        if (!it?.itemKey) continue;
        if (!this.db.hasAnnouncerHistoryItemKey({ jobId: job.id, itemKey: it.itemKey })) {
          this.db.recordAnnouncerHistory({
            jobId: job.id,
            targetJid: primaryTarget,
            triggerType: "baseline",
            sourceUrl: it.link || it.sourceUrl || null,
            itemKey: it.itemKey,
            title: it.title || null,
            summary: it.summary || it.title || "(baseline seed)",
            createdAt: nowMs
          });
          seededCount++;
        }
      }
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        watcherConfig: { ...wc, seeded: true, seededAt: nowMs, seededCount },
        nextRunAt: nextPollAt,
        lastRunAt: nowMs,
        lastError: fetchErrors.length > 0 && fetchedAll.length === 0 ? fetchErrors.join("; ") : null
      });
      this.logger.info?.({ jobId: job.id, seededCount }, "[announcer-watcher] Baseline seeded without LLM call");
      return { action: "baseline_seeded", seededCount };
    }

    // 3. Deduplicate newly discovered items against `announcer_history` + existing `pendingQueue`
    const existingQueue = Array.isArray(job.pendingQueue) ? [...job.pendingQueue] : [];
    const queuedKeys = new Set(existingQueue.map((q) => q.itemKey).filter(Boolean));
    const newlyDiscovered = [];

    for (const it of fetchedAll) {
      if (!it?.itemKey) continue;
      if (queuedKeys.has(it.itemKey)) continue;
      const alreadySeen = this.db.hasAnnouncerHistoryItemKey({ jobId: job.id, itemKey: it.itemKey });
      if (!alreadySeen) {
        newlyDiscovered.push(it);
        queuedKeys.add(it.itemKey);
      }
    }

    const combinedQueue = [...existingQueue, ...newlyDiscovered];

    // Zero new items -> ZERO LLM calls!
    if (combinedQueue.length === 0) {
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        nextRunAt: nextPollAt,
        lastRunAt: nowMs,
        lastError: fetchErrors.length > 0 ? fetchErrors.join("; ") : null
      });
      return { action: "no_updates", llmCalled: false };
    }

    // 4. Quiet Hours: hold/queue items cleanly until wake-up time (ZERO LLM during sleep hours!)
    if (isInQuietHours(job.quietHours, nowMs)) {
      const wakeAt = getQuietHoursWakeTime(job.quietHours, nowMs);
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        pendingQueue: combinedQueue.slice(0, 20),
        nextRunAt: Math.min(nextPollAt, wakeAt),
        lastRunAt: nowMs
      });
      this.logger.info?.(
        { jobId: job.id, queued: combinedQueue.length, wakeAt },
        "[announcer-watcher] Held new items during Quiet Hours"
      );
      return { action: "queued_quiet_hours", queuedCount: combinedQueue.length, wakeAt, llmCalled: false };
    }

    // 5. Per-target Cooldown check
    const cdCheck = this._checkTargetsCooldown(job, nowMs);
    if (cdCheck.allOnCooldown) {
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        pendingQueue: combinedQueue.slice(0, 20),
        nextRunAt: Math.min(nextPollAt, cdCheck.nextReadyAt),
        lastRunAt: nowMs
      });
      this.logger.info?.(
        { jobId: job.id, queued: combinedQueue.length, readyAt: cdCheck.nextReadyAt },
        "[announcer-watcher] Held new items during target cooldown"
      );
      return { action: "queued_cooldown", queuedCount: combinedQueue.length, llmCalled: false };
    }

    // 6. Burst Protection (merge into digest or cap per cycle)
    const burst = applyBurstProtection(combinedQueue, {
      maxPostsPerCycle: wc.maxPostsPerCycle ?? 1,
      digestOnBurst: wc.digestOnBurst !== false
    });

    const pubRes = await this.publisher.runEphemeralPublish({
      triggerType: "watcher",
      job,
      targets: cdCheck.readyTargets,
      creatorJid: job.creatorJid,
      creatorLid: job.creatorLid,
      creatorName: job.creatorName,
      deliveryMode: job.deliveryMode || "mirror",
      watcherItems: burst.publishItems,
      burstMode: burst.mode,
      allowMedia: job.allowMedia !== false,
      autoPauseJobOnAdminRevoke: true
    });

    if (!pubRes.pausedForAdminRevoke) {
      this.db.updateAnnouncerJobRuntimeState(job.id, {
        pendingQueue: pubRes.ok ? burst.deferredItems : combinedQueue.slice(0, 20),
        nextRunAt: nextPollAt,
        lastRunAt: nowMs,
        lastError: pubRes.ok ? null : pubRes.error || "watcher_publish_failed"
      });
    }

    return {
      action: pubRes.ok ? "published" : "failed",
      burstMode: burst.mode,
      publishedItemCount: burst.publishItems.length,
      llmCalled: true,
      result: pubRes
    };
  }

  // ---------------------------------------------------------------------------
  // On-Demand Publisher (`!announce`) with 4-Step Multi-Target Resolution
  // ---------------------------------------------------------------------------
  _disambiguationKey(chatJid, senderJid) {
    return `${String(chatJid || "").toLowerCase()}::${String(senderJid || "").toLowerCase()}`;
  }

  hasPendingDisambiguation(chatJid, senderJid) {
    const key = this._disambiguationKey(chatJid, senderJid);
    const entry = this._pendingDisambiguations.get(key);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      this._pendingDisambiguations.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Handles the user's 1x reply selecting a target when `!announce` was ambiguous.
   */
  async handleDisambiguationReply(msg) {
    const key = this._disambiguationKey(msg.chatJid, msg.senderJid);
    const pending = this._pendingDisambiguations.get(key);
    if (!pending) return { handled: false };
    if (Date.now() > pending.expiresAt) {
      this._pendingDisambiguations.delete(key);
      return { handled: false };
    }

    const answer = String(msg.text || "").trim();
    if (!answer) return { handled: false };
    if (/^(batal|cancel|gak jadi|tidak)$/i.test(answer)) {
      this._pendingDisambiguations.delete(key);
      await this.gatewayCall("send_message", {
        to: msg.chatJid,
        text: "🚫 Pengiriman `!announce` dibatalkan.",
        quoteMessageId: msg.id
      }).catch(() => {});
      return { handled: true };
    }

    let chosen = [];
    if (/^(semua|all)$/i.test(answer)) {
      chosen = pending.candidates;
    } else if (/^\d+(?:\s*,\s*\d+)*$/.test(answer)) {
      const nums = answer.split(",").map((n) => Number.parseInt(n.trim(), 10));
      for (const n of nums) {
        if (n >= 1 && n <= pending.candidates.length) {
          chosen.push(pending.candidates[n - 1]);
        }
      }
    } else {
      const low = answer.toLowerCase();
      chosen = pending.candidates.filter(
        (c) =>
          (c.alias && c.alias.toLowerCase() === low) ||
          (c.name && c.name.toLowerCase().includes(low)) ||
          c.targetJid.toLowerCase() === low
      );
    }

    if (chosen.length === 0) {
      await this.gatewayCall("send_message", {
        to: msg.chatJid,
        text: `ℹ️ Pilihan tidak dikenali. Balas dengan nomor (mis. \`1\`), alias/nama target, \`semua\`, atau \`batal\`.`,
        quoteMessageId: msg.id
      }).catch(() => {});
      return { handled: true };
    }

    this._pendingDisambiguations.delete(key);
    return this._executeOnDemandPublish({
      msg: pending.originalMsg,
      promptText: pending.promptText,
      selectedTargets: chosen,
      replyToMsgId: msg.id
    });
  }

  /**
   * Entry point for `!announce <prompt>` (with optional image attachment / quote / link).
   */
  async handleOnDemandAnnounce(msg, { promptText = "", isOwner = false } = {}) {
    const cleanPrompt = String(promptText || "").trim();
    if (!cleanPrompt && !msg.media && !msg.quoted) {
      await this.gatewayCall("send_message", {
        to: msg.chatJid,
        text: `📢 *Penggunaan \`!announce\`*:\nTulis topik/link atau lampirkan gambar/quote pesan.\nContoh: \`!announce Tolong buatkan info rilis episode terbaru anime ini\``,
        quoteMessageId: msg.id
      }).catch(() => {});
      return { ok: false, reason: "empty_prompt" };
    }

    // Load targets from savedata first; scan only if empty
    let targets = this.db.listAnnouncerTargets([msg.senderJid, msg.senderLid], {
      includePending: false,
      includeRevoked: false
    });
    if (targets.length === 0) {
      targets = await this.scanAndSyncUserTargets({
        userJid: msg.senderJid,
        userLid: msg.senderLid,
        isOwner
      });
    }

    const resolution = resolveOnDemandTargets({
      targets,
      promptText: cleanPrompt,
      currentChatJid: msg.chatJid,
      isGroup: Boolean(msg.isGroup)
    });

    if (resolution.status === "none") {
      await this.gatewayCall("send_message", {
        to: msg.chatJid,
        text: `ℹ️ Belum ada target Grup/Channel terverifikasi tempat kamu & bot sama-sama admin.\nBuka \`!announcer\` dulu untuk scan/verifikasi target.`,
        quoteMessageId: msg.id
      }).catch(() => {});
      return { ok: false, reason: "no_verified_targets" };
    }

    if (resolution.status === "ambiguous") {
      const key = this._disambiguationKey(msg.chatJid, msg.senderJid);
      this._pendingDisambiguations.set(key, {
        originalMsg: msg,
        promptText: cleanPrompt,
        candidates: resolution.candidates,
        expiresAt: Date.now() + PENDING_DISAMBIGUATION_TTL_MS
      });

      const listLines = resolution.candidates.map((c, idx) => {
        const icon = c.targetType === "channel" ? "📣" : "👥";
        const aliasTag = c.alias ? ` _(alias: ${c.alias})_` : "";
        return `${idx + 1}. ${icon} *${c.name}*${aliasTag}`;
      });
      await this.gatewayCall("send_message", {
        to: msg.chatJid,
        text: [
          `📢 *Mau diterbitkan ke target mana?*`,
          ...listLines,
          ``,
          `_Balas nomor (mis. \`1\` atau \`1,2\`), nama/alias target, \`semua\`, atau \`batal\`._`
        ].join("\n"),
        quoteMessageId: msg.id
      }).catch(() => {});
      return { ok: true, status: "awaiting_target_choice" };
    }

    return this._executeOnDemandPublish({
      msg,
      promptText: cleanPrompt,
      selectedTargets: resolution.targets,
      replyToMsgId: msg.id
    });
  }

  async _executeOnDemandPublish({ msg, promptText, selectedTargets, replyToMsgId }) {
    // React with ⏳ while ephemeral publisher researches & writes
    this.gatewayCall("send_reaction", {
      to: msg.chatJid,
      messageId: replyToMsgId || msg.id,
      key: msg.key,
      emoji: "⏳"
    }).catch(() => {});

    // Pick best matching on-demand persona profile (or any active job for the chosen target)
    const userJobs = this.db.listAnnouncerJobsByCreator([msg.senderJid, msg.senderLid], {
      includeDraft: false
    });
    const selectedSet = new Set(selectedTargets.map((t) => t.targetJid.toLowerCase()));
    const matchedProfile =
      userJobs.find(
        (j) =>
          j.triggerType === "ondemand_profile" &&
          j.targets.some((t) => selectedSet.has(String(t.targetJid || "").toLowerCase()))
      ) ||
      userJobs.find((j) => j.triggerType === "ondemand_profile") ||
      userJobs.find((j) =>
        j.targets.some((t) => selectedSet.has(String(t.targetJid || "").toLowerCase()))
      ) ||
      null;

    // Lazy download attached & quoted media if present
    let attachedMediaData = null;
    if (msg.media) {
      try {
        const dl = await this.gatewayCall("download_media", { messageId: msg.id }, 45000);
        if (dl?.ok && dl.data) attachedMediaData = dl.data;
      } catch {}
    }

    let quotedMediaData = null;
    if (msg.quoted?.id && msg.quoted?.hasMedia) {
      try {
        const dl = await this.gatewayCall("download_media", { messageId: msg.quoted.id }, 45000);
        if (dl?.ok && dl.data) quotedMediaData = dl.data;
      } catch {}
    }

    const res = await this.publisher.runEphemeralPublish({
      triggerType: "ondemand",
      job: matchedProfile,
      targets: selectedTargets,
      creatorJid: msg.senderJid,
      creatorLid: msg.senderLid,
      creatorName: msg.senderName,
      deliveryMode: matchedProfile?.deliveryMode || "mirror",
      onDemandPrompt: promptText,
      attachedMediaData,
      quoted: msg.quoted || null,
      quotedMediaData,
      allowMedia: matchedProfile ? matchedProfile.allowMedia !== false : true,
      autoPauseJobOnAdminRevoke: false
    });

    if (res.ok && res.deliveries?.length > 0) {
      this.gatewayCall("send_reaction", {
        to: msg.chatJid,
        messageId: replyToMsgId || msg.id,
        key: msg.key,
        emoji: "✅"
      }).catch(() => {});

      const targetNames = selectedTargets
        .filter((t) => res.deliveries.some((d) => d.targetJid === t.targetJid.toLowerCase()))
        .map((t) => `*${t.name}*`)
        .join(", ");
      const sameTarget = selectedTargets.length === 1 && selectedTargets[0].targetJid.toLowerCase() === String(msg.chatJid).toLowerCase();
      if (!sameTarget) {
        await this.gatewayCall("send_message", {
          to: msg.chatJid,
          text: `📢 *Berhasil diterbitkan ke:* ${targetNames}`,
          quoteMessageId: replyToMsgId || msg.id
        }).catch(() => {});
      }
      return { ok: true, deliveries: res.deliveries };
    }

    this.gatewayCall("send_reaction", {
      to: msg.chatJid,
      messageId: replyToMsgId || msg.id,
      key: msg.key,
      emoji: "❌"
    }).catch(() => {});

    await this.gatewayCall("send_message", {
      to: msg.chatJid,
      text: `❌ *Gagal menerbitkan pengumuman:* ${res.error || "Terjadi kendala saat publish."}`,
      quoteMessageId: replyToMsgId || msg.id
    }).catch(() => {});
    return { ok: false, error: res.error };
  }
}

export default AnnouncerEngine;
