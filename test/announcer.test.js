import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { computeEffectiveTier, isValidWhatsAppJid } from "../src/shared/rbac.js";
import { extractNewsletterAdminInvite } from "../src/gateway/newsletter.js";
import { evaluateToolPolicy } from "../src/agent-daemon/sandbox-guard-hook.js";
import { routeIncomingMessage } from "../src/agent-daemon/router.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";
import { SessionManager } from "../src/agent-daemon/session-manager.js";
import {
  detectAntiBotProtection,
  parseFeedOrHtmlContent,
  validateSafePublicUrl
} from "../src/agent-daemon/announcer/feed-fetcher.js";
import {
  applyBurstProtection,
  computeNextAnnouncerRunAt,
  evaluateTargetCooldown,
  getQuietHoursWakeTime,
  isInQuietHours,
  resolveOnDemandTargets,
  wibToUtcMs
} from "../src/agent-daemon/announcer/policy.js";
import {
  AnnouncerPublisher,
  deliverAnnouncementToTarget
} from "../src/agent-daemon/announcer/publisher.js";
import { AnnouncerEngine } from "../src/agent-daemon/announcer/engine.js";

function makeTestConfig(tmpDir) {
  return loadConfig(
    {
      OWNER_JIDS: "6281111111111@s.whatsapp.net",
      ANNOUNCER_SETUP_MODEL: "gemini-4-neon-medium",
      ANNOUNCER_PUBLISH_MODEL: "gemini-4-hydrogen-medium",
      ANNOUNCER_MAX_JOBS_PER_USER: "2",
      ANNOUNCER_MIN_POLL_INTERVAL_MINUTES: "15",
      ANNOUNCER_DEFAULT_COOLDOWN_MINUTES: "30",
      ANNOUNCER_WORKER_IDLE_REAP_MS: "60000",
      INTERNAL_BRIDGE_PORT: "0"
    },
    tmpDir
  );
}

test("SQLite Announcer schema: savedata targets, Multi-Admin Awareness index, history, and no_ttl setup sessions", () => {
  const db = new BotDatabase(":memory:");
  try {
    db.upsertLidPair("999000111@lid", "6282222222222@s.whatsapp.net");

    // 1. Savedata targets with alias & default flag switching
    const t1 = db.upsertAnnouncerTarget({
      ownerJid: "6282222222222@s.whatsapp.net",
      ownerLid: "999000111@lid",
      targetJid: "12036300001@g.us",
      targetType: "community_announce",
      name: "Komunitas Anime ID",
      alias: "anime",
      isDefault: true,
      botIsAdmin: true,
      userIsAdmin: true,
      verificationStatus: "verified"
    });
    const t2 = db.upsertAnnouncerTarget({
      ownerJid: "6282222222222@s.whatsapp.net",
      targetJid: "12036399999@newsletter",
      targetType: "channel",
      name: "Channel Berita Wibu",
      alias: "ch-wibu",
      isDefault: false,
      botIsAdmin: true,
      userIsAdmin: true,
      verificationStatus: "verified"
    });
    assert.equal(t1.isDefault, true);
    assert.equal(t2.isDefault, false);

    // Lookup via equivalent LID resolves same savedata!
    const byLid = db.listAnnouncerTargets(["999000111@lid"]);
    assert.equal(byLid.length, 2);

    // Changing default clears previous default
    db.updateAnnouncerTargetAliasDefault(["6282222222222@s.whatsapp.net"], t2.targetJid, {
      isDefault: true
    });
    const refreshed1 = db.getAnnouncerTarget("6282222222222@s.whatsapp.net", t1.targetJid);
    const refreshed2 = db.getAnnouncerTarget("6282222222222@s.whatsapp.net", t2.targetJid);
    assert.equal(refreshed1.isDefault, false);
    assert.equal(refreshed2.isDefault, true);

    // 2. Jobs + Multi-Admin Awareness index (`announcer_job_targets`)
    db.saveAnnouncerJob({
      id: "ann_admin1",
      creatorJid: "6282222222222@s.whatsapp.net",
      creatorName: "Admin A",
      title: "Update Anime Pagi",
      status: "draft",
      setupSessionId: "ann_ses_1",
      triggerType: "scheduled",
      deliveryMode: "adaptive",
      targets: [
        { targetJid: t1.targetJid, name: t1.name, personaOverride: "santai" },
        { targetJid: t2.targetJid, name: t2.name, personaOverride: "ringkas" }
      ],
      personaPrompt: "Santai seperti admin asli"
    });

    // Draft jobs are NOT listed as active for other admins yet
    assert.equal(db.listAnnouncerJobsByTarget(t1.targetJid, { statuses: ["active"] }).length, 0);

    // Explicit activation turns draft -> active
    const activated = db.activateDraftAnnouncerJobs({
      setupSessionId: "ann_ses_1",
      computeNextRunFn: () => Date.now() + 60000
    });
    assert.equal(activated.length, 1);
    assert.equal(activated[0].status, "active");

    // Admin B on the same group now sees Admin A's active job via target_jid index!
    const targetJobs = db.listAnnouncerJobsByTarget(t1.targetJid, { statuses: ["active", "paused"] });
    assert.equal(targetJobs.length, 1);
    assert.equal(targetJobs[0].creatorName, "Admin A");

    // 3. History deduplication & anti-repetition recall
    db.recordAnnouncerHistory({
      jobId: "ann_admin1",
      targetJid: t1.targetJid,
      triggerType: "baseline",
      itemKey: "seed_item_1",
      summary: "Old article"
    });
    db.recordAnnouncerHistory({
      jobId: "ann_admin1",
      targetJid: t1.targetJid,
      triggerType: "scheduled",
      itemKey: "post_1",
      title: "Episode Baru Tayang",
      summary: "Episode baru akhirnya rilis malam ini"
    });
    assert.equal(db.hasAnnouncerHistoryItemKey({ jobId: "ann_admin1", itemKey: "seed_item_1" }), true);
    const recentNoBaseline = db.getRecentAnnouncerHistory(t1.targetJid, { excludeBaseline: true });
    assert.equal(recentNoBaseline.length, 1);
    assert.equal(recentNoBaseline[0].title, "Episode Baru Tayang");

    // 4. Persistent `no_ttl = 1` setup sessions survive `expireOrphanedActiveSessions()`
    db.createSession({
      sessionId: "ses_normal_1",
      chatJid: "6282222222222@s.whatsapp.net",
      initiatorJid: "6282222222222@s.whatsapp.net",
      sessionTier: "sandboxed"
    });
    db.createSession({
      sessionId: "ann_setup_1",
      chatJid: "6282222222222@s.whatsapp.net",
      initiatorJid: "6282222222222@s.whatsapp.net",
      sessionTier: "announcer_setup",
      noTtl: true
    });
    const expiredCount = db.expireOrphanedActiveSessions();
    assert.equal(expiredCount, 1);
    assert.equal(db.getSession("ses_normal_1").status, "expired_unnotified");
    assert.equal(db.getSession("ann_setup_1").status, "active");
  } finally {
    db.close();
  }
});

test("Policy Engine: WIB Quiet Hours (overnight), schedule nextRunAt, cooldown, burst protection, and 4-step target resolution", () => {
  // Overnight quiet hours 22:00 -> 06:00 WIB
  const qh = { enabled: true, startHour: 22, startMinute: 0, endHour: 6, endMinute: 0 };
  const at2300 = wibToUtcMs({ year: 2026, month: 11, day: 12, hour: 23, minute: 0 });
  const at0330 = wibToUtcMs({ year: 2026, month: 11, day: 13, hour: 3, minute: 30 });
  const at0800 = wibToUtcMs({ year: 2026, month: 11, day: 13, hour: 8, minute: 0 });

  assert.equal(isInQuietHours(qh, at2300), true);
  assert.equal(isInQuietHours(qh, at0330), true);
  assert.equal(isInQuietHours(qh, at0800), false);

  const wakeFrom2300 = getQuietHoursWakeTime(qh, at2300);
  assert.equal(wakeFrom2300, wibToUtcMs({ year: 2026, month: 11, day: 13, hour: 6, minute: 0 }));
  const wakeFrom0330 = getQuietHoursWakeTime(qh, at0330);
  assert.equal(wakeFrom0330, wibToUtcMs({ year: 2026, month: 11, day: 13, hour: 6, minute: 0 }));

  // Scheduled daily nextRunAt WIB
  const nextDaily = computeNextAnnouncerRunAt(
    { triggerType: "scheduled", scheduleConfig: { kind: "daily", hour: 9, minute: 30 } },
    at0800
  );
  assert.equal(nextDaily, wibToUtcMs({ year: 2026, month: 11, day: 13, hour: 9, minute: 30 }));

  // Cooldown check
  const cdActive = evaluateTargetCooldown({
    lastPublishTs: at0800 - 10 * 60000,
    cooldownMinutes: 30,
    nowMs: at0800
  });
  assert.equal(cdActive.onCooldown, true);
  assert.equal(cdActive.remainingMs, 20 * 60000);

  const cdReady = evaluateTargetCooldown({
    lastPublishTs: at0800 - 35 * 60000,
    cooldownMinutes: 30,
    nowMs: at0800
  });
  assert.equal(cdReady.onCooldown, false);

  // Burst protection (digest vs capped)
  const items = [1, 2, 3, 4].map((i) => ({ itemKey: `k${i}`, title: `News ${i}` }));
  const digest = applyBurstProtection(items, { maxPostsPerCycle: 1, digestOnBurst: true });
  assert.equal(digest.mode, "digest");
  assert.equal(digest.publishItems.length, 4);

  const capped = applyBurstProtection(items, { maxPostsPerCycle: 2, digestOnBurst: false });
  assert.equal(capped.mode, "capped");
  assert.equal(capped.publishItems.length, 2);
  assert.equal(capped.deferredItems.length, 2);

  // 4-step !announce multi-target resolution
  const targets = [
    {
      targetJid: "12036301@g.us",
      name: "Grup Wibu Santai",
      alias: "wibu",
      isDefault: false,
      botIsAdmin: true,
      verificationStatus: "verified"
    },
    {
      targetJid: "12036302@newsletter",
      name: "Channel Berita Tech",
      alias: "tech",
      isDefault: false,
      botIsAdmin: true,
      verificationStatus: "verified"
    }
  ];

  // Step 1: Natural mention by alias in prompt
  const r1 = resolveOnDemandTargets({
    targets,
    promptText: "Tolong share berita anime ini ke wibu",
    currentChatJid: "628222@s.whatsapp.net",
    isGroup: false
  });
  assert.equal(r1.status, "resolved");
  assert.equal(r1.resolutionStep, "prompt_mention");
  assert.equal(r1.targets[0].targetJid, "12036301@g.us");

  // Step 2: Called inside one of the target groups
  const r2 = resolveOnDemandTargets({
    targets,
    promptText: "Buat pengumuman jadwal nobar",
    currentChatJid: "12036301@g.us",
    isGroup: true
  });
  assert.equal(r2.status, "resolved");
  assert.equal(r2.resolutionStep, "current_group");
  assert.equal(r2.targets[0].targetJid, "12036301@g.us");

  // Step 4: Ambiguous from DM when no default is set
  const r4 = resolveOnDemandTargets({
    targets,
    promptText: "Umumkan info rilis baru",
    currentChatJid: "628222@s.whatsapp.net",
    isGroup: false
  });
  assert.equal(r4.status, "ambiguous");
  assert.equal(r4.candidates.length, 2);

  // Step 3: Default target resolves ambiguity automatically
  targets[1].isDefault = true;
  const r3 = resolveOnDemandTargets({
    targets,
    promptText: "Umumkan info rilis baru",
    currentChatJid: "628222@s.whatsapp.net",
    isGroup: false
  });
  assert.equal(r3.status, "resolved");
  assert.equal(r3.resolutionStep, "default_target");
  assert.equal(r3.targets[0].targetJid, "12036302@newsletter");
});

test("Feed fetcher: anti-SSRF blocks private IPs, detects Cloudflare anti-bot, and parses RSS/Atom", async () => {
  const ssrf1 = await validateSafePublicUrl("http://127.0.0.1:39173/status", { resolveDns: false });
  assert.equal(ssrf1.ok, false);
  const ssrf2 = await validateSafePublicUrl("http://169.254.169.254/latest/meta-data", { resolveDns: false });
  assert.equal(ssrf2.ok, false);
  const ssrf3 = await validateSafePublicUrl("http://localhost/admin", { resolveDns: false });
  assert.equal(ssrf3.ok, false);

  const cf = detectAntiBotProtection({
    status: 403,
    headers: { server: "cloudflare", "cf-mitigated": "challenge" },
    body: "<title>Just a moment...</title>"
  });
  assert.equal(cf.blocked, true);
  assert.equal(cf.provider, "Cloudflare");

  const rssXml = `<?xml version="1.0"?>
  <rss version="2.0"><channel><title>Anime Feed</title>
    <item>
      <title><![CDATA[Frieren Season 2 Announced]]></title>
      <link>https://example.com/frieren-s2</link>
      <guid>item-frieren-2</guid>
      <description>Official announcement released today.</description>
    </item>
  </channel></rss>`;
  const parsed = parseFeedOrHtmlContent(rssXml, { sourceUrl: "https://example.com/rss.xml" });
  assert.equal(parsed.format, "rss");
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, "Frieren Season 2 Announced");
});

test("AnnouncerEngine Watcher: baseline seeding (0 LLM), Quiet Hours queue, burst digest, and Channel Admin Invite fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ann-engine-"));
  const cfg = makeTestConfig(tmpDir);
  const db = new BotDatabase(":memory:");
  const sentMessages = [];
  let publishCalls = [];
  let feedItems = [
    { itemKey: "old1", title: "Old News 1", link: "https://example.com/1", summary: "Old 1" },
    { itemKey: "old2", title: "Old News 2", link: "https://example.com/2", summary: "Old 2" }
  ];

  const gatewayCall = async (method, params) => {
    if (method === "send_message") {
      sentMessages.push(params);
      return { ok: true, messageId: `msg_${sentMessages.length}` };
    }
    if (method === "newsletter_accept_admin_invite") {
      return {
        ok: true,
        data: { accepted: false, verifiedAdmin: false, role: "GUEST", reason: "Tap Terima di HP bot" }
      };
    }
    if (method === "newsletter_metadata") {
      return {
        ok: true,
        data: { id: params.jid, name: "Channel Anime", role: "ADMIN", isAdmin: true }
      };
    }
    return { ok: true };
  };

  const mockPublisher = {
    async runEphemeralPublish(opts) {
      publishCalls.push(opts);
      for (const it of opts.watcherItems || []) {
        db.recordAnnouncerHistory({
          jobId: opts.job.id,
          targetJid: opts.targets[0].targetJid,
          triggerType: "watcher",
          itemKey: it.itemKey,
          title: it.title,
          summary: it.summary
        });
      }
      return {
        ok: true,
        deliveries: opts.targets.map((t) => ({ targetJid: t.targetJid, messageId: "pub_1" }))
      };
    }
  };

  const engine = new AnnouncerEngine({
    config: cfg,
    db,
    gatewayCall,
    publisher: mockPublisher,
    isPausedFn: () => false,
    fetchSourceFn: async () => ({ ok: true, items: feedItems })
  });

  try {
    const tJid = "1203630001@g.us";
    const creator = "6283333333333@s.whatsapp.net";
    db.saveAnnouncerJob({
      id: "ann_watch_1",
      creatorJid: creator,
      title: "Anime Watcher",
      status: "active",
      triggerType: "watcher",
      targets: [{ targetJid: tJid, name: "Grup Anime" }],
      watcherConfig: {
        urls: ["https://example.com/rss"],
        pollIntervalMinutes: 15,
        maxPostsPerCycle: 1,
        digestOnBurst: true,
        seeded: false
      },
      quietHours: { enabled: true, startHour: 22, startMinute: 0, endHour: 6, endMinute: 0 },
      cooldownMinutes: 30,
      nextRunAt: 1000
    });

    // 1. First tick -> Baseline seeding ONLY (0 LLM calls!)
    const dayTime = wibToUtcMs({ year: 2026, month: 11, day: 12, hour: 10, minute: 0 });
    await engine.tick(dayTime);
    assert.equal(publishCalls.length, 0);
    assert.equal(db.getAnnouncerJob("ann_watch_1").watcherConfig.seeded, true);
    assert.equal(db.hasAnnouncerHistoryItemKey({ jobId: "ann_watch_1", itemKey: "old1" }), true);

    // 2. Second tick with same items -> 0 LLM calls!
    db.updateAnnouncerJobRuntimeState("ann_watch_1", { nextRunAt: dayTime + 1000 });
    await engine.tick(dayTime + 2000);
    assert.equal(publishCalls.length, 0);

    // 3. New burst items arrive during Quiet Hours (23:00 WIB) -> queued, 0 LLM calls!
    feedItems = [
      ...feedItems,
      { itemKey: "new1", title: "Breaking 1", link: "https://example.com/n1", summary: "New 1" },
      { itemKey: "new2", title: "Breaking 2", link: "https://example.com/n2", summary: "New 2" }
    ];
    const nightTime = wibToUtcMs({ year: 2026, month: 11, day: 12, hour: 23, minute: 0 });
    db.updateAnnouncerJobRuntimeState("ann_watch_1", { nextRunAt: nightTime - 1000 });
    await engine.tick(nightTime);
    assert.equal(publishCalls.length, 0);
    assert.equal(db.getAnnouncerJob("ann_watch_1").pendingQueue.length, 2);

    // 4. Morning wake-up (06:05 WIB) -> fires 1 digest publish call & clears queue!
    const morningTime = wibToUtcMs({ year: 2026, month: 11, day: 13, hour: 6, minute: 5 });
    await engine.tick(morningTime);
    assert.equal(publishCalls.length, 1);
    assert.equal(publishCalls[0].burstMode, "digest");
    assert.equal(publishCalls[0].watcherItems.length, 2);
    assert.equal(db.getAnnouncerJob("ann_watch_1").pendingQueue.length, 0);

    // 5. Channel Admin Invite capture + fallback notification + verification
    const extracted = extractNewsletterAdminInvite({
      newsletterAdminInviteMessage: {
        newsletterJid: "12036388888@newsletter",
        newsletterName: "Channel Anime",
        caption: "Jadi admin ya",
        inviteExpiration: 1800000000
      }
    });
    assert.equal(extracted.newsletterJid, "12036388888@newsletter");

    const invRes = await engine.handleChannelAdminInvite({
      chatJid: "6287749899914@s.whatsapp.net",
      senderJid: "6287749899914@s.whatsapp.net",
      senderName: "Owner 2",
      newsletterJid: extracted.newsletterJid,
      newsletterName: extracted.newsletterName,
      caption: extracted.caption
    });
    assert.equal(invRes.mode, "pending_owner_tap");
    assert.equal(db.getAnnouncerTarget("6287749899914@s.whatsapp.net", extracted.newsletterJid).verificationStatus, "pending_accept");
    assert.ok(sentMessages.some((m) => m.to === cfg.ownerJids[0] && m.text.includes("Terima")));

    // Periodic tick verifies pending channel via newsletter_metadata -> becomes 'verified'!
    engine._lastChannelVerifyAt = 0;
    await engine.tick(morningTime + 130000);
    assert.equal(db.getAnnouncerTarget("6287749899914@s.whatsapp.net", extracted.newsletterJid).verificationStatus, "verified");
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Runtime Publisher: revokes auto-pause job + DM creator, and @newsletter media failure falls back cleanly to text", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ann-pub-"));
  const cfg = makeTestConfig(tmpDir);
  const db = new BotDatabase(":memory:");
  const calls = [];

  const gatewayCall = async (method, params) => {
    calls.push({ method, params });
    if (method === "group_roles") {
      return {
        ok: true,
        data: { subject: "Grup Test", botIsGroupAdmin: false, senderIsGroupAdmin: true, botRole: "member", senderRole: "admin" }
      };
    }
    if (method === "send_media" && String(params.to).endsWith("@newsletter")) {
      throw new Error("Simulated newsletter media upload rejection");
    }
    if (method === "send_message") {
      return { ok: true, messageId: "fb_msg_1" };
    }
    return { ok: true };
  };

  try {
    // 1. Admin revoked -> auto-pause job + DM creator (never spawns agy!)
    db.saveAnnouncerJob({
      id: "ann_revoked",
      creatorJid: "6284444444444@s.whatsapp.net",
      title: "Grup Broadcast",
      status: "active",
      triggerType: "scheduled",
      targets: [{ targetJid: "120363777@g.us", name: "Grup Test" }]
    });

    const pub = new AnnouncerPublisher({
      config: cfg,
      db,
      agyPool: { spawnEphemeral() { throw new Error("Should not spawn agy when admin revoked"); } },
      bridgeServer: {},
      historyCleaner: {},
      gatewayCall
    });

    const res = await pub.runEphemeralPublish({
      triggerType: "scheduled",
      job: db.getAnnouncerJob("ann_revoked"),
      targets: [{ targetJid: "120363777@g.us", name: "Grup Test" }],
      creatorJid: "6284444444444@s.whatsapp.net"
    });
    assert.equal(res.ok, false);
    assert.equal(res.pausedForAdminRevoke, true);
    assert.equal(db.getAnnouncerJob("ann_revoked").status, "paused");
    assert.ok(
      calls.some(
        (c) =>
          c.method === "send_message" &&
          c.params.to === "6284444444444@s.whatsapp.net" &&
          c.params.text.includes("Di-Pause Otomatis")
      )
    );

    // 2. Newsletter media send fails -> graceful text-only fallback & history recorded
    const fakeImg = path.join(tmpDir, "cover.jpg");
    fs.writeFileSync(fakeImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    const delivered = await deliverAnnouncementToTarget({
      gatewayCall,
      db,
      targetJid: "120363999@newsletter",
      text: "Update anime terbaru malam ini!",
      filePath: fakeImg,
      triggerType: "ondemand"
    });
    assert.equal(delivered.ok, true);
    assert.equal(delivered.hasMedia, false);
    assert.equal(delivered.mediaFallbackUsed, true);
    assert.equal(db.getRecentAnnouncerHistory("120363999@newsletter").length, 1);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Security Tier `announcer_setup` & `announcer_runtime`: blocks Bot Kitchen, shell tools, cross-chat sends, unauthorized targets & quotas", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ann-sec-"));
  const cfg = makeTestConfig(tmpDir);
  const db = new BotDatabase(":memory:");

  // 1. RBAC & Hook enforcement
  assert.equal(computeEffectiveTier("announcer_setup", "user"), "announcer_setup");
  assert.equal(computeEffectiveTier("announcer_setup", "owner"), "announcer_setup");
  assert.equal(computeEffectiveTier("announcer_runtime", "user"), "announcer_runtime");
  assert.equal(isValidWhatsAppJid("120363123456@newsletter"), true);

  const setupSandbox = path.join(cfg.announcerSessionsDir, "ann_test_1");
  fs.mkdirSync(setupSandbox, { recursive: true });
  const hookEnv = {
    AGY_SESSION_MODE: "announcer_setup",
    AGY_SANDBOX_DIR: setupSandbox,
    AGY_BOT_ROOT: tmpDir
  };
  const liveSetupPolicy = {
    effectiveTier: "announcer_setup",
    sessionTier: "announcer_setup",
    sandboxDir: setupSandbox,
    botRoot: tmpDir,
    denyBotKitchen: true,
    allowShell: false
  };

  // Shell blocked deterministically
  const shellDeny = evaluateToolPolicy(
    { toolCall: { name: "run_command", args: { CommandLine: "echo hi" } }, cwd: setupSandbox },
    hookEnv,
    liveSetupPolicy
  );
  assert.equal(shellDeny.decision, "deny");

  // Bot kitchen & .env blocked deterministically
  const srcDeny = evaluateToolPolicy(
    { toolCall: { name: "read_file", args: { Path: path.join(tmpDir, "src/shared/db.js") } }, cwd: setupSandbox },
    hookEnv,
    liveSetupPolicy
  );
  assert.equal(srcDeny.decision, "deny");

  const envDeny = evaluateToolPolicy(
    { toolCall: { name: "read_file", args: { Path: path.join(tmpDir, ".env") } }, cwd: setupSandbox },
    hookEnv,
    liveSetupPolicy
  );
  assert.equal(envDeny.decision, "deny");

  // Editing announcer-workspace/AGENTS.md blocked (outside session sandbox)
  const agentsWriteDeny = evaluateToolPolicy(
    {
      toolCall: { name: "write_file", args: { Path: path.join(cfg.announcerWorkspaceDir, "AGENTS.md") } },
      cwd: setupSandbox
    },
    hookEnv,
    liveSetupPolicy
  );
  assert.equal(agentsWriteDeny.decision, "deny");

  // 2. BridgeServer enforcement for `announcer_setup`
  const bridge = new BridgeServer({
    config: cfg,
    db,
    gatewayCall: async () => ({ ok: true, messageId: "m1" })
  });
  const port = await bridge.start(0);

  try {
    const userJid = "6285555555555@s.whatsapp.net";
    const setupToken = "tok_ann_setup_test";
    bridge.registerToken(setupToken, { bound: false });
    bridge.bindToken(setupToken, {
      sessionId: "ann_setup_ses_1",
      chatJid: userJid,
      isOwner: false,
      isElevated: false,
      ownerOnly: false,
      sessionTier: "announcer_setup",
      sandboxDir: setupSandbox
    });
    bridge.setTokenTurnSender(setupToken, {
      senderJid: userJid,
      senderName: "Community Admin",
      isOwner: false,
      botRole: "user"
    });

    const call = async (url, method = "POST", body = null) => {
      const r = await fetch(`http://127.0.0.1:${port}${url}`, {
        method,
        headers: {
          Authorization: `Bearer ${setupToken}`,
          "Content-Type": "application/json"
        },
        body: body ? JSON.stringify(body) : undefined
      });
      return { status: r.status, data: await r.json() };
    };

    // turn-policy reports allowShell: false and denyBotKitchen: true
    const tp = await call("/internal/turn-policy", "GET");
    assert.equal(tp.status, 200);
    assert.equal(tp.data.allowShell, false);
    assert.equal(tp.data.denyBotKitchen, true);

    // Cross-chat send blocked from announcer_setup
    const crossSend = await call("/send-message", "POST", {
      to: "12036399999@g.us",
      text: "Sneaky broadcast"
    });
    assert.equal(crossSend.status, 403);

    // Calling runtime publish endpoint from setup session is blocked!
    const pubDeny = await call("/announcer/publish", "POST", {
      targetJids: ["12036399999@g.us"],
      text: "Bypass"
    });
    assert.equal(pubDeny.status, 403);

    // Saving job targeting an unverified/unowned group is blocked!
    const badJob = await call("/announcer/save-job", "POST", {
      title: "Hijack",
      triggerType: "scheduled",
      targets: [{ targetJid: "12036399999@g.us" }],
      personaPrompt: "test"
    });
    assert.equal(badJob.status, 403);

    // Register user's verified target, then verify draft-only creation, min poll interval & quota cap (2)
    db.upsertAnnouncerTarget({
      ownerJid: userJid,
      targetJid: "12036311111@g.us",
      targetType: "group",
      name: "Grup Resmi",
      botIsAdmin: true,
      userIsAdmin: true,
      verificationStatus: "verified"
    });

    const j1 = await call("/announcer/save-job", "POST", {
      title: "Watcher 1",
      triggerType: "watcher",
      targets: [{ targetJid: "12036311111@g.us" }],
      personaPrompt: "Santai",
      watcherConfig: { urls: ["https://example.com/rss"], pollIntervalMinutes: 1 }
    });
    assert.equal(j1.status, 200);
    assert.equal(j1.data.job.status, "draft");
    // Non-owner min poll interval clamped to 15 min!
    assert.equal(j1.data.job.watcherConfig.pollIntervalMinutes, 15);

    const j2 = await call("/announcer/save-job", "POST", {
      title: "Scheduled 2",
      triggerType: "scheduled",
      targets: [{ targetJid: "12036311111@g.us" }],
      personaPrompt: "Santai"
    });
    assert.equal(j2.status, 200);

    // 3rd job hits non-owner quota (max 2)
    const j3 = await call("/announcer/save-job", "POST", {
      title: "Over Quota",
      triggerType: "scheduled",
      targets: [{ targetJid: "12036311111@g.us" }],
      personaPrompt: "Santai"
    });
    assert.equal(j3.status, 429);
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Router & SessionManager: !announcer setup has no TTL, reaps idle worker, auto-resumes on reply, and separates !aktif vs !end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ann-ses-"));
  const cfg = makeTestConfig(tmpDir);
  const db = new BotDatabase(":memory:");

  try {
    const userJid = "6286666666666@s.whatsapp.net";
    const routeSetup = routeIncomingMessage(
      { chatJid: userJid, senderJid: userJid, text: "!announcer", isGroup: false },
      { config: cfg, db }
    );
    assert.equal(routeSetup.action, "start_session");
    assert.equal(routeSetup.sessionTier, "announcer_setup");

    const routeSave = routeIncomingMessage(
      { chatJid: userJid, senderJid: userJid, text: "!aktif", isGroup: false },
      { config: cfg, db }
    );
    assert.equal(routeSave.action, "command");
    assert.equal(routeSave.command, "aktif");

    const routeOnDemand = routeIncomingMessage(
      { chatJid: userJid, senderJid: userJid, text: "!announce Berita anime baru", isGroup: false },
      { config: cfg, db }
    );
    assert.equal(routeOnDemand.action, "announce_ondemand");
    assert.equal(routeOnDemand.promptText, "Berita anime baru");

    // Mock pool & bridge to test idle worker reap + auto-resume + explicit activation
    const claimedModels = [];
    const mockPool = {
      claim({ sessionId, model }) {
        claimedModels.push(model);
        return {
          processToken: `tok_${sessionId}_${claimedModels.length}`,
          sandboxDir: path.join(cfg.announcerSessionsDir, sessionId),
          conversationId: `conv_${claimedModels.length}`,
          closed: false,
          busy: false,
          async sendTurn() {
            return { ok: true, stdout: "Halo! Yuk atur Announcer kamu." };
          },
          dispose() {
            this.closed = true;
          }
        };
      },
      prewarm() {},
      getStandbyConversationIds() { return []; },
      disposeStandby() {}
    };
    const mockBridge = {
      setTokenFeedback() {},
      setTokenTurnSender() {},
      setTokenDisabled() {},
      revokeToken() {}
    };
    const mockCleaner = {
      cleanupSandboxDir() {},
      deleteConversationArtifacts() {}
    };

    const sm = new SessionManager({
      config: cfg,
      db,
      agyPool: mockPool,
      bridgeServer: mockBridge,
      historyCleaner: mockCleaner,
      gatewayCall: async () => ({ ok: true, messageId: `wa_${Date.now()}` })
    });
    sm.setPaused(false, "test");

    const started = await sm.startNewSession(
      { id: "m1", chatJid: userJid, senderJid: userJid, senderName: "User", isGroup: false },
      { promptText: "", sessionTier: "announcer_setup" }
    );
    assert.equal(started.ok, true);
    assert.equal(claimedModels[0], "gemini-4-neon-medium");

    // Wait briefly for turn 1 to complete
    await new Promise((r) => setTimeout(r, 40));

    // Demote idle worker from RAM -> SQLite session transitions to `cold` (0 MB RAM, resumable)!
    const reaped = await sm.reapIdlePersistentWorker(started.sessionId);
    assert.equal(reaped, true);
    assert.equal(sm.sessions.has(started.sessionId), false);
    assert.equal(sm.coldSessions.has(started.sessionId), true);
    assert.equal(db.getSession(started.sessionId).status, "cold");

    // User replies -> auto-rehydrates seamlessly!
    const resumed = await sm.continueSession(
      started.sessionId,
      { id: "m2", chatJid: userJid, senderJid: userJid, senderName: "User", isGroup: false },
      { promptText: "Gaya santai ya" }
    );
    assert.equal(resumed.ok, true);
    assert.equal(resumed.rehydrated, true);
    assert.equal(claimedModels[1], "gemini-4-neon-medium");

    await new Promise((r) => setTimeout(r, 40));

    // Save a draft job tied to this session
    db.saveAnnouncerJob({
      id: "ann_draft_1",
      creatorJid: userJid,
      title: "Draft Berita",
      status: "draft",
      setupSessionId: started.sessionId,
      triggerType: "scheduled",
      targets: [{ targetJid: "120363111@g.us", name: "Grup 1" }]
    });

    // Closing with activate=false (!end) does NOT activate draft
    await sm.closeAnnouncerSetupSession({
      sessionId: started.sessionId,
      senderJid: userJid,
      chatJid: userJid,
      activate: false
    });
    assert.equal(db.getAnnouncerJob("ann_draft_1").status, "draft");

    // Closing with activate=true (!announcer-save / !aktif) activates draft!
    const activatedRes = await sm.closeAnnouncerSetupSession({
      senderJid: userJid,
      chatJid: userJid,
      activate: true
    });
    assert.equal(activatedRes.activatedJobs.length, 1);
    assert.equal(db.getAnnouncerJob("ann_draft_1").status, "active");
    assert.ok(db.getAnnouncerJob("ann_draft_1").nextRunAt > Date.now());
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
