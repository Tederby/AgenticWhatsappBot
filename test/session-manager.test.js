import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";
import { AgyHistoryCleaner } from "../src/agent-daemon/history-cleaner.js";
import { SessionManager, stageMediaIntoSandbox } from "../src/agent-daemon/session-manager.js";

test("SessionManager runs parallel !agent sessions, summarizes before TTL purge, and marks expired_unnotified", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ses-mgr-test-"));
  const cfg = loadConfig(
    {
      SESSION_TTL_MS: "10000",
      THINKING_BUBBLE_DELAY_MS: "5000",
      MAX_ACTIVE_SESSIONS: "4",
      AGY_HISTORY_MODE: "auto"
    },
    tmpRoot
  );
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });

  const db = new BotDatabase(":memory:");
  const cleaner = new AgyHistoryCleaner({ db, config: cfg, agyDataDir: path.join(tmpRoot, "agy") });
  const sentMessages = [];
  const gatewayCall = async (method, params) => {
    sentMessages.push({ method, params });
    if (method === "send_message") {
      return { ok: true, messageId: `wa_${sentMessages.length}`, messageIds: [`wa_${sentMessages.length}`] };
    }
    return { ok: true };
  };

  const bridge = new BridgeServer({ config: cfg, db, gatewayCall });

  let concurrentPeak = 0;
  let currentlyRunning = 0;
  let procSeq = 0;

  // Fake AgyPool simulating async stream-json warm processes
  const fakePool = {
    standby: {},
    prewarm() {},
    disposeStandby() {
      return 0;
    },
    getStandbyConversationIds() {
      return [];
    },
    getStats() {
      return { sandboxedStandbyReady: true, elevatedStandbyReady: true };
    },
    claim({ sessionId, chatJid, isOwner, isElevated }) {
      const token = `tok_${++procSeq}`;
      const sandboxDir = path.join(cfg.sessionsDir, sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      bridge.registerToken(token, { bound: false });
      bridge.bindToken(token, { sessionId, chatJid, isOwner, isElevated, sandboxDir });
      return {
        processToken: token,
        sandboxDir,
        conversationId: `conv_${procSeq}`,
        closed: false,
        busy: false,
        async sendTurn(prompt) {
          if (prompt.includes("[INTERNAL SYSTEM SUMMARY")) {
            return {
              ok: true,
              stdout: "Topik: Uji paralel\nRingkasan: - Sesi berjalan paralel dengan lancar.",
              conversationId: `conv_${procSeq}`
            };
          }
          currentlyRunning++;
          if (currentlyRunning > concurrentPeak) concurrentPeak = currentlyRunning;
          await new Promise((r) => setTimeout(r, 70));
          currentlyRunning--;
          return {
            ok: true,
            stdout: `Balasan untuk ${sessionId}`,
            conversationId: `conv_${procSeq}`
          };
        },
        dispose() {
          this.closed = true;
        }
      };
    }
  };

  const mgr = new SessionManager({
    config: cfg,
    db,
    agyPool: fakePool,
    bridgeServer: bridge,
    historyCleaner: cleaner,
    gatewayCall
  });
  mgr.setPaused(false, "connected");

  try {
    // Launch TWO !agent sessions simultaneously in the SAME group!
    const [r1, r2] = await Promise.all([
      mgr.startNewSession(
        { id: "u1", chatJid: "group@g.us", senderJid: "a@s.whatsapp.net", senderName: "Andi", isGroup: true, isOwner: false },
        { promptText: "Tugas A", isElevated: false, ownerOnly: false }
      ),
      mgr.startNewSession(
        { id: "u2", chatJid: "group@g.us", senderJid: "b@s.whatsapp.net", senderName: "Budi", isGroup: true, isOwner: false },
        { promptText: "Tugas B", isElevated: false, ownerOnly: false }
      )
    ]);

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.notEqual(r1.sessionId, r2.sessionId);

    // Wait for both parallel turns to finish
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(concurrentPeak, 2, "Both !agent sessions in the same group must run in parallel");

    // Expire 1-turn session 1 -> captures deterministic 0-token overview & marks expired_unnotified
    await mgr.expireSession(r1.sessionId, { reason: "ttl_idle" });
    assert.equal(db.getSession(r1.sessionId).status, "expired_unnotified");

    const overviewsAfter1 = db.getRecentOverviews("group@g.us", 5);
    assert.equal(overviewsAfter1.length, 1);
    assert.equal(overviewsAfter1[0].topic, "Tugas A");

    // Send a 2nd turn on session 2 -> multi-turn expiry uses warm LLM micro-summary
    const f2 = await mgr.continueSession(
      r2.sessionId,
      { id: "u2_b", chatJid: "group@g.us", senderJid: "b@s.whatsapp.net", senderName: "Budi", isGroup: true, isOwner: false },
      { promptText: "Lanjutan tugas B" }
    );
    assert.equal(f2.ok, true);
    await new Promise((r) => setTimeout(r, 150));

    await mgr.expireSession(r2.sessionId, { reason: "ttl_idle" });
    const overviewsAfter2 = db.getRecentOverviews("group@g.us", 5);
    assert.equal(overviewsAfter2.length, 2);
    assert.ok(overviewsAfter2.some((o) => o.topic === "Uji paralel"));
  } finally {
    await mgr.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("SessionManager queues follow-up replies with 🕒 (max 3) and rejects overflow with 🚫 without interrupting active turn", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ses-queue-test-"));
  const cfg = loadConfig(
    {
      SESSION_TTL_MS: "15000",
      THINKING_BUBBLE_DELAY_MS: "5000",
      MAX_SESSION_QUEUE_SIZE: "3"
    },
    tmpRoot
  );
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });

  const db = new BotDatabase(":memory:");
  const cleaner = new AgyHistoryCleaner({ db, config: cfg, agyDataDir: path.join(tmpRoot, "agy") });
  const reactions = [];
  const processedPrompts = [];

  const gatewayCall = async (method, params) => {
    if (method === "send_reaction") {
      reactions.push({ messageId: params.messageId, emoji: params.emoji });
      return { ok: true };
    }
    if (method === "send_message") {
      return { ok: true, messageId: `wa_${Date.now()}_${Math.random()}`, messageIds: [`wa_${Math.random()}`] };
    }
    return { ok: true };
  };

  const bridge = new BridgeServer({ config: cfg, db, gatewayCall });

  const fakePool = {
    standby: {},
    prewarm() {},
    disposeStandby() { return 0; },
    getStandbyConversationIds() { return []; },
    getStats() { return { sandboxedStandbyReady: true, elevatedStandbyReady: true }; },
    claim({ sessionId, chatJid, isOwner, isElevated }) {
      const token = "tok_q1";
      const sandboxDir = path.join(cfg.sessionsDir, sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      bridge.registerToken(token, { bound: false });
      bridge.bindToken(token, { sessionId, chatJid, isOwner, isElevated, sandboxDir });
      return {
        processToken: token,
        sandboxDir,
        conversationId: "conv_q1",
        closed: false,
        busy: false,
        async sendTurn(prompt) {
          if (prompt.includes("[INTERNAL SYSTEM SUMMARY")) {
            return { ok: true, stdout: "Topik: Test", conversationId: "conv_q1" };
          }
          const m = prompt.match(/(?:Prompt User|Pesan Balasan):\n"""\n([\s\S]*?)\n"""/);
          processedPrompts.push(m ? m[1] : prompt);
          await new Promise((r) => setTimeout(r, 45));
          return { ok: true, stdout: `OK: ${m ? m[1] : ""}`, conversationId: "conv_q1" };
        },
        dispose() { this.closed = true; }
      };
    }
  };

  const mgr = new SessionManager({
    config: cfg,
    db,
    agyPool: fakePool,
    bridgeServer: bridge,
    historyCleaner: cleaner,
    gatewayCall
  });
  mgr.setPaused(false, "connected");

  try {
    const start = await mgr.startNewSession(
      { id: "m0", chatJid: "g@g.us", senderJid: "u1@s.whatsapp.net", senderName: "U1", isGroup: true, isOwner: false },
      { promptText: "Turn 0", isElevated: false, ownerOnly: false }
    );
    // Wait briefly so Turn 0 is actively running (runtime.running === true)
    await new Promise((r) => setTimeout(r, 15));

    // Send 4 follow-up replies while Turn 0 is busy: 3 should queue with 🕒, 4th rejected with 🚫
    const q1 = await mgr.continueSession(start.sessionId, { id: "m1", chatJid: "g@g.us", senderJid: "u1@s.whatsapp.net", isGroup: true, isOwner: false }, { promptText: "Queue 1" });
    const q2 = await mgr.continueSession(start.sessionId, { id: "m2", chatJid: "g@g.us", senderJid: "u2@s.whatsapp.net", isGroup: true, isOwner: false }, { promptText: "Queue 2" });
    const q3 = await mgr.continueSession(start.sessionId, { id: "m3", chatJid: "g@g.us", senderJid: "u1@s.whatsapp.net", isGroup: true, isOwner: false }, { promptText: "Queue 3" });
    const q4 = await mgr.continueSession(start.sessionId, { id: "m4", chatJid: "g@g.us", senderJid: "u2@s.whatsapp.net", isGroup: true, isOwner: false }, { promptText: "Overflow 4" });

    assert.equal(q1.ok, true);
    assert.equal(q1.queued, true);
    assert.equal(q2.ok, true);
    assert.equal(q3.ok, true);
    assert.equal(q4.ok, false);
    assert.equal(q4.reason, "session_queue_full");

    assert.ok(reactions.some((r) => r.messageId === "m1" && r.emoji === "🕒"));
    assert.ok(reactions.some((r) => r.messageId === "m2" && r.emoji === "🕒"));
    assert.ok(reactions.some((r) => r.messageId === "m3" && r.emoji === "🕒"));
    assert.ok(reactions.some((r) => r.messageId === "m4" && r.emoji === "🚫"));

    // Wait for Turn 0 + Queue 1..3 to drain completely in FIFO order
    await new Promise((r) => setTimeout(r, 260));
    assert.deepEqual(processedPrompts, ["Turn 0", "Queue 1", "Queue 2", "Queue 3"]);
  } finally {
    await mgr.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("stageMediaIntoSandbox copies media into session inbox/ for sandboxed agy read_file visibility", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stage-media-test-"));
  const tempMediaDir = path.join(tmpRoot, "temp", "media");
  const sandboxDir = path.join(tmpRoot, "sandbox", "sessions", "ses_media");
  fs.mkdirSync(tempMediaDir, { recursive: true });
  fs.mkdirSync(sandboxDir, { recursive: true });
  const srcFile = path.join(tempMediaDir, "photo.jpg");
  fs.writeFileSync(srcFile, "fake-jpeg-bytes");

  try {
    const staged = stageMediaIntoSandbox(
      { mediaType: "image", mimetype: "image/jpeg", filePath: "temp/media/photo.jpg", fileName: "photo.jpg" },
      sandboxDir,
      tmpRoot
    );
    assert.equal(staged.relativeSandboxPath, "inbox/photo.jpg");
    assert.equal(staged.filePath, path.join(sandboxDir, "inbox", "photo.jpg"));
    assert.equal(fs.existsSync(staged.filePath), true);
    assert.equal(fs.readFileSync(staged.filePath, "utf-8"), "fake-jpeg-bytes");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("SessionManager respects dynamic DB session_ttl_ms=0 (pure LRU, no ttlTimer) and refreshAllTtlTimers()", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ses-ttl-test-"));
  const cfg = loadConfig({ SESSION_TTL_MS: "10000", THINKING_BUBBLE_DELAY_MS: "5000" }, tmpRoot);
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });
  const db = new BotDatabase(":memory:");
  const cleaner = new AgyHistoryCleaner({ db, config: cfg, agyDataDir: path.join(tmpRoot, "agy") });
  const gatewayCall = async (method) =>
    method === "send_message" ? { ok: true, messageId: "m_ttl", messageIds: ["m_ttl"] } : { ok: true };
  const bridge = new BridgeServer({ config: cfg, db, gatewayCall });
  const fakePool = {
    standby: {},
    prewarm() {},
    disposeStandby() { return 0; },
    getStandbyConversationIds() { return []; },
    getStats() { return { sandboxedStandbyReady: true, elevatedStandbyReady: true }; },
    claim({ sessionId, chatJid, isOwner, isElevated }) {
      const token = "tok_ttl";
      const sandboxDir = path.join(cfg.sessionsDir, sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      bridge.registerToken(token, { bound: false });
      bridge.bindToken(token, { sessionId, chatJid, isOwner, isElevated, sandboxDir });
      return {
        processToken: token,
        sandboxDir,
        conversationId: "conv_ttl",
        closed: false,
        busy: false,
        async sendTurn() {
          return { ok: true, stdout: "ok", conversationId: "conv_ttl" };
        },
        dispose() { this.closed = true; }
      };
    }
  };

  const mgr = new SessionManager({
    config: cfg,
    db,
    agyPool: fakePool,
    bridgeServer: bridge,
    historyCleaner: cleaner,
    gatewayCall
  });
  mgr.setPaused(false, "connected");

  try {
    const start = await mgr.startNewSession(
      { id: "u1", chatJid: "g@g.us", senderJid: "a@s.whatsapp.net", isGroup: true, isOwner: true },
      { promptText: "hi", isElevated: false, ownerOnly: false }
    );
    await new Promise((r) => setTimeout(r, 30));
    const rt = mgr.sessions.get(start.sessionId);
    assert.ok(rt.ttlTimer, "Default 10s TTL should arm ttlTimer");

    // Disable TTL live via DB system_settings -> refreshAllTtlTimers clears active timer!
    db.setSystemSetting("session_ttl_ms", "0");
    assert.equal(mgr.getEffectiveSessionTtlMs(), 0);
    mgr.refreshAllTtlTimers();
    assert.equal(rt.ttlTimer, null, "ttlTimer must be cleared when session_ttl_ms=0");
  } finally {
    await mgr.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
