import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";
import { AgyHistoryCleaner } from "../src/agent-daemon/history-cleaner.js";
import { SessionManager } from "../src/agent-daemon/session-manager.js";
import { PlaywrightLazyProxy } from "../src/agent-daemon/playwright-proxy.js";

test("SessionManager Warm -> Cold -> Resume (--resume) -> Fallback -> Cold Expiry + Global Queue + Total Cap", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "warm-cold-test-"));
  const cfg = loadConfig(
    {
      SESSION_TTL_MS: "600000",
      COLD_SESSION_TTL_MS: "60000",
      MAX_ACTIVE_SESSIONS: "2",
      MAX_TOTAL_SESSIONS: "3",
      OWNER_RESERVED_SESSION_SLOTS: "0",
      PREWARM_SANDBOXED: "false",
      PREWARM_OWNER: "false",
      THINKING_BUBBLE_DELAY_MS: "5000"
    },
    tmpRoot
  );
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });

  const db = new BotDatabase(":memory:");
  const cleaner = new AgyHistoryCleaner({ db, config: cfg, agyDataDir: path.join(tmpRoot, "agy") });
  const reactions = [];
  const gatewayCall = async (method, params) => {
    if (method === "send_reaction") reactions.push({ id: params.messageId, emoji: params.emoji });
    if (method === "send_message") return { ok: true, messageId: `wa_${Date.now()}_${Math.random()}`, messageIds: [`wa_${Math.random()}`] };
    return { ok: true };
  };
  const bridge = new BridgeServer({ config: cfg, db, gatewayCall });

  const claims = [];
  let holdResolvers = [];
  let failNextResume = false;
  let seq = 0;

  const fakePool = {
    standby: {},
    prewarm() {},
    disposeStandby() { return 0; },
    getStandbyConversationIds() { return []; },
    getStats() { return { sandboxedStandbyReady: false, modStandbyReady: false, elevatedStandbyReady: false }; },
    claim({ sessionId, chatJid, isOwner, isElevated, resumeConversationId, existingSandboxDir }) {
      const id = ++seq;
      const token = `tok_${id}`;
      const sandboxDir = existingSandboxDir || path.join(cfg.sessionsDir, sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      bridge.registerToken(token, { bound: false });
      bridge.bindToken(token, { sessionId, chatJid, isOwner, isElevated, sandboxDir });
      claims.push({ sessionId, resumeConversationId, sandboxDir });

      const shouldFailResume = Boolean(resumeConversationId && failNextResume);
      if (shouldFailResume) failNextResume = false;

      return {
        processToken: token,
        sandboxDir,
        conversationId: resumeConversationId || `conv_${id}`,
        closed: false,
        busy: false,
        preserveHistoryOnDispose: false,
        async sendTurn(prompt) {
          if (shouldFailResume) {
            throw new Error("Simulated --resume failure");
          }
          if (prompt.includes("HOLD_TURN")) {
            await new Promise((r) => holdResolvers.push(r));
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          return { ok: true, stdout: `Reply ${id}`, conversationId: resumeConversationId || `conv_${id}` };
        },
        dispose({ preserveHistory = false } = {}) {
          this.preserveHistoryOnDispose = preserveHistory;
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
    // 1. Start 2 Warm sessions (fills MAX_ACTIVE_SESSIONS = 2)
    const s1 = await mgr.startNewSession(
      { id: "m1", chatJid: "g1@g.us", senderJid: "u1@s.whatsapp.net", senderName: "U1", isGroup: true },
      { promptText: "HOLD_TURN 1" }
    );
    const s2 = await mgr.startNewSession(
      { id: "m2", chatJid: "g2@g.us", senderJid: "u2@s.whatsapp.net", senderName: "U2", isGroup: true },
      { promptText: "HOLD_TURN 2" }
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mgr.sessions.size, 2);

    // 2. 3rd session while both Warm are running -> Global Queue with 🕒 reaction!
    const s3 = await mgr.startNewSession(
      { id: "m3", chatJid: "g3@g.us", senderJid: "u3@s.whatsapp.net", senderName: "U3", isGroup: true },
      { promptText: "Quick 3" }
    );
    assert.equal(s3.ok, true);
    assert.equal(s3.queued, true);
    assert.equal(s3.reason, "global_queue");
    assert.ok(reactions.some((r) => r.id === "m3" && r.emoji === "🕒"));

    // Release both held turns -> Global Queue automatically demotes oldest idle Warm to Cold & runs s3!
    while (holdResolvers.length > 0) holdResolvers.shift()();
    await new Promise((r) => setTimeout(r, 80));

    const stats = mgr.getSessionStats();
    assert.equal(stats.globalQueueCount, 0, "Global queue must drain automatically");
    assert.equal(stats.warmCount, 2, "Warm count stays capped at 2");
    assert.equal(stats.coldCount, 1, "Demoted session moved to Cold (0 MB RAM)");
    assert.equal(db.getSession(s1.sessionId).status, "cold");

    // 3. Resume Cold session s1 -> uses --resume with preserved conversationId & sandboxDir!
    const wake1 = await mgr.continueSession(
      s1.sessionId,
      { id: "m4", chatJid: "g1@g.us", senderJid: "u1@s.whatsapp.net", senderName: "U1", isGroup: true },
      { promptText: "Continue s1" }
    );
    assert.equal(wake1.ok, true);
    assert.equal(wake1.rehydrated, true);
    const resumeClaim = claims.find((c) => c.sessionId === s1.sessionId && c.resumeConversationId);
    assert.ok(resumeClaim, "Waking Cold session must pass resumeConversationId");
    await new Promise((r) => setTimeout(r, 40));

    // 4. Demote s1 to Cold again, simulate --resume failure -> graceful fallback to fresh proc in same sandbox!
    await mgr.demoteToCold(s1.sessionId, { reason: "test_cold" });
    assert.equal(mgr.coldSessions.has(s1.sessionId), true);
    failNextResume = true;
    const wakeFallback = await mgr.continueSession(
      s1.sessionId,
      { id: "m5", chatJid: "g1@g.us", senderJid: "u1@s.whatsapp.net", senderName: "U1", isGroup: true },
      { promptText: "Fallback test" }
    );
    assert.equal(wakeFallback.ok, true);
    await new Promise((r) => setTimeout(r, 50));
    const rt1 = mgr.sessions.get(s1.sessionId);
    assert.ok(rt1 && rt1.turnCount >= 3, "Turn must still succeed via graceful fallback");

    // 5. Enforce MAX_TOTAL_SESSIONS = 3: starting a 4th session evicts oldest Cold session permanently!
    const coldBefore = [...mgr.coldSessions.keys()][0];
    assert.ok(coldBefore);
    const s4 = await mgr.startNewSession(
      { id: "m6", chatJid: "g4@g.us", senderJid: "u4@s.whatsapp.net", senderName: "U4", isGroup: true },
      { promptText: "Session 4" }
    );
    assert.equal(s4.ok, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(mgr.coldSessions.has(coldBefore), false, "Oldest Cold session must be evicted when total cap exceeded");
    assert.equal(db.getSession(coldBefore).status, "expired_unnotified");
  } finally {
    while (holdResolvers.length > 0) holdResolvers.shift()();
    await mgr.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PlaywrightLazyProxy stays Cold (0 MB) on initialize/tools/list, wakes on tools/call, and volatile-kills on idle", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pw-proxy-test-"));
  const cfg = loadConfig(
    {
      PLAYWRIGHT_MCP_PROXY_ENABLED: "true",
      PLAYWRIGHT_MCP_PROXY_PORT: "0", // ephemeral
      PLAYWRIGHT_MCP_INTERNAL_PORT: "0",
      PLAYWRIGHT_MCP_IDLE_TTL_MS: "15000"
    },
    tmpRoot
  );

  // Spin up a tiny mock upstream MCP HTTP server to simulate playwright-mcp
  let upstreamSpawns = 0;
  let upstreamKills = 0;
  let upstreamServer = null;
  let upstreamPort = 0;
  let upstreamSessionCounter = 0;

  const proxy = new PlaywrightLazyProxy({
    config: {
      ...cfg,
      playwrightProxyPort: 0,
      playwrightIdleTtlMs: 120 // 120ms volatile idle TTL for fast unit test!
    },
    spawnUpstreamFn: async (_port, tmpDir) => {
      upstreamSpawns++;
      assert.equal(fs.existsSync(tmpDir), true);
      upstreamServer = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
          if (body.method === "initialize") {
            const sid = `up_${++upstreamSessionCounter}`;
            res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sid });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }));
            return;
          }
          if (body.method === "notifications/initialized") {
            res.writeHead(202);
            res.end();
            return;
          }
          if (body.method === "tools/call") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [{ type: "text", text: `called:${body.params?.name}:sid=${req.headers["mcp-session-id"]}` }]
                }
              })
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
        });
      });
      await new Promise((resolve) => {
        upstreamServer.listen(0, "127.0.0.1", () => {
          upstreamPort = upstreamServer.address().port;
          proxy.internalPort = upstreamPort;
          resolve();
        });
      });
      return {
        pid: 999999, // fake non-existent PID
        killed: false,
        kill() {
          this.killed = true;
          upstreamKills++;
          upstreamServer?.close();
          upstreamServer = null;
        }
      };
    }
  });

  await proxy.start();
  const url = proxy.getProxyUrl();

  try {
    // 1. initialize + tools/list MUST keep upstream COLD (0 spawns!)
    const initRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })
    });
    assert.equal(initRes.status, 200);
    const vSid = initRes.headers.get("mcp-session-id");
    assert.ok(vSid && vSid.startsWith("vpw_"));

    const listRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "mcp-session-id": vSid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    });
    const listJson = await listRes.json();
    assert.ok(Array.isArray(listJson.result.tools) && listJson.result.tools.length > 0);
    assert.equal(upstreamSpawns, 0, "initialize + tools/list must NOT spawn playwright-mcp");
    assert.equal(proxy.getStats().state, "cold");

    // 2. tools/call wakes shared upstream lazily & transparently initializes upstream session
    const callRes = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "mcp-session-id": vSid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "https://example.com" } } })
    });
    const callJson = await callRes.json();
    assert.equal(upstreamSpawns, 1);
    assert.equal(proxy.getStats().state, "warm");
    assert.match(callJson.result.content[0].text, /called:browser_navigate:sid=up_1/);

    // 3. Wait past volatile idle TTL (120ms) -> upstream is killed & state returns to Cold!
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(proxy.getStats().state, "cold", "Must return to Cold after volatile idle TTL");
    assert.ok(upstreamKills >= 1);

    // 4. Subsequent tools/call seamlessly re-wakes upstream for the SAME virtual session!
    const callRes2 = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "mcp-session-id": vSid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_snapshot", arguments: {} } })
    });
    const callJson2 = await callRes2.json();
    assert.equal(upstreamSpawns, 2, "Must cold-start fresh upstream after volatile kill");
    assert.match(callJson2.result.content[0].text, /called:browser_snapshot:sid=up_2/);
  } finally {
    await proxy.stop();
    if (upstreamServer) upstreamServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
