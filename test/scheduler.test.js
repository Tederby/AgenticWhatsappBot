import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { MessageScheduler } from "../src/agent-daemon/scheduler.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";

test("MessageScheduler dispatches one-shot & recurring schedules and stays pause-safe when offline", async () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({ MAX_SCHEDULES_PER_USER: "2", MAX_SCHEDULES_PER_CHAT: "5" });
  const dispatched = [];
  let paused = true;

  const scheduler = new MessageScheduler({
    db,
    config: cfg,
    gatewayCall: async (method, params) => {
      dispatched.push({ method, params });
      return { ok: true, messageId: `sent_${dispatched.length}` };
    },
    isPausedFn: () => paused
  });

  const now = Date.now();
  const s1 = scheduler.schedule({
    chatJid: "group1@g.us",
    createdByJid: "u1@s.whatsapp.net",
    text: "Waktunya mabar!",
    delaySeconds: 20,
    recurrence: "once"
  });
  assert.equal(s1.ok, true);

  const s2 = scheduler.schedule({
    chatJid: "group1@g.us",
    createdByJid: "u1@s.whatsapp.net",
    text: "Standup harian!",
    delaySeconds: 25,
    recurrence: "daily"
  });
  assert.equal(s2.ok, true);

  // Per-user quota (2) reached -> 429
  const s3 = scheduler.schedule({
    chatJid: "group1@g.us",
    createdByJid: "u1@s.whatsapp.net",
    text: "Ke-3 melebihi kuota",
    delaySeconds: 30
  });
  assert.equal(s3.ok, false);
  assert.equal(s3.status, 429);

  // While paused, due schedules must NOT be lost or dispatched prematurely
  const tickPaused = await scheduler.tick(now + 60000);
  assert.equal(tickPaused.skippedPaused, true);
  assert.equal(dispatched.length, 0);

  // Once unpaused, due schedules fire immediately!
  paused = false;
  const tickLive = await scheduler.tick(now + 60000);
  assert.equal(tickLive.dispatched, 2);
  assert.equal(dispatched.length, 2);

  // One-shot is marked 'sent', daily stays 'pending' shifted forward by >= 24h
  assert.equal(db.getScheduledMessage(s1.schedule.id).status, "sent");
  const s2After = db.getScheduledMessage(s2.schedule.id);
  assert.equal(s2After.status, "pending");
  assert.ok(s2After.runAt > now + 23 * 3600 * 1000);

  db.close();
});

test("BridgeServer schedule routes enforce chat isolation & creator/admin cancel permissions", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sch-bridge-"));
  const cfg = loadConfig({}, tmpRoot);
  const db = new BotDatabase(":memory:");

  const bridge = new BridgeServer({
    config: cfg,
    db,
    gatewayCall: async (method, params) => {
      if (method === "group_roles") {
        return { ok: true, data: { senderIsGroupAdmin: params.senderJid === "admin@s.whatsapp.net" } };
      }
      return { ok: true };
    }
  });

  const port = await bridge.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  bridge.bindToken("tok_g1", { sessionId: "s1", chatJid: "group1@g.us", isOwner: false, isElevated: false });

  const post = (url, body) =>
    fetch(`${baseUrl}${url}`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_g1", "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });

  try {
    // Cross-chat schedule -> 403
    bridge.setTokenTurnSender("tok_g1", { senderJid: "u1@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/schedule-message", { to: "group2@g.us", text: "hack", delaySeconds: 60 })).status,
      403
    );

    // Valid schedule in own chat -> 200
    const createdRes = await post("/schedule-message", {
      to: "group1@g.us",
      text: "Jangan lupa kumpul tugas",
      delaySeconds: 120
    });
    assert.equal(createdRes.status, 200);
    const createdJson = await createdRes.json();
    const schId = createdJson.schedule.id;

    // Another regular member CANNOT cancel u1's schedule -> 403
    bridge.setTokenTurnSender("tok_g1", { senderJid: "u2@s.whatsapp.net", isOwner: false });
    assert.equal((await post("/cancel-schedule", { scheduleId: schId })).status, 403);

    // Group Admin CAN cancel -> 200
    bridge.setTokenTurnSender("tok_g1", { senderJid: "admin@s.whatsapp.net", isOwner: false });
    assert.equal((await post("/cancel-schedule", { scheduleId: schId })).status, 200);
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
