import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BotDatabase } from "../src/shared/db.js";
import { PresenceManager } from "../src/gateway/presence.js";
import { createGatewayActions, splitLongMessage } from "../src/gateway/actions.js";
import {
  ELEVATED_SESSION_FOOTER,
  NORMAL_SESSION_FOOTER,
  SHARED_ELEVATED_SESSION_FOOTER,
  TurnFeedbackController,
  appendSessionFooter,
  getSessionFooter
} from "../src/agent-daemon/feedback-controller.js";

test("PresenceManager ref-counts per turnId so parallel turns never kill each other's typing", () => {
  const emitted = [];
  const pm = new PresenceManager((jid, presence) => emitted.push({ jid, presence }), {
    heartbeatMs: 60000
  });

  pm.acquire("g1@g.us", "turn_1", "composing");
  pm.acquire("g1@g.us", "turn_2", "composing");
  // Releasing turn_1 MUST NOT send paused while turn_2 is still active
  pm.release("g1@g.us", "turn_1");
  assert.equal(emitted.filter((e) => e.presence === "paused").length, 0);

  // Releasing turn_2 finally sends paused
  pm.release("g1@g.us", "turn_2");
  assert.equal(emitted.filter((e) => e.presence === "paused").length, 1);
  pm.clearAll();
});

test("splitLongMessage chunks cleanly and balances code fences", () => {
  const block = "```js\n" + "console.log('line');\n".repeat(120) + "```";
  const chunks = splitLongMessage(block, 500);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) {
    const fences = (c.match(/```/g) || []).length;
    assert.equal(fences % 2, 0, "Each chunk must have balanced code fences");
  }
});

test("TurnFeedbackController deletes thinking bubble & sends fresh reply on text-only output & media upload", async () => {
  const db = new BotDatabase(":memory:");
  db.createSession({
    sessionId: "ses_fb",
    chatJid: "g1@g.us",
    initiatorJid: "u1@s.whatsapp.net"
  });

  // Case 1: Slow text-only output -> delete temporary thinking bubble & send fresh final answer + footer
  const calls1 = [];
  let seq = 1;
  const gateway1 = async (method, params) => {
    calls1.push({ method, params });
    if (method === "send_message") return { ok: true, messageId: `bot_${seq++}` };
    return { ok: true };
  };

  const fb1 = new TurnFeedbackController({
    gatewayCall: gateway1,
    db,
    config: { enableLiveStatusBubble: true, thinkingBubbleDelayMs: 20, statusEditThrottleMs: 10 },
    chatJid: "g1@g.us",
    triggerMsgId: "u_msg_1",
    sessionId: "ses_fb",
    turnId: "t1",
    isElevated: false
  });
  await fb1.start();
  await new Promise((r) => setTimeout(r, 40)); // Wait for thinking bubble
  await fb1.finish({ ok: true, stdout: "Ini jawabannya!" });

  const deleteCall1 = calls1.find((c) => c.method === "delete_message");
  assert.ok(deleteCall1, "Should delete temporary thinking bubble before sending final reply");
  assert.equal(deleteCall1.params.messageId, "bot_1");
  const finalSend1 = calls1.filter((c) => c.method === "send_message").pop();
  assert.ok(finalSend1, "Should send fresh final answer");
  assert.ok(finalSend1.params.text.includes("Ini jawabannya!"));
  assert.ok(finalSend1.params.text.includes(NORMAL_SESSION_FOOTER));
  assert.equal(db.findSessionByBotMessageId("bot_2")?.sessionId, "ses_fb");

  // Case 2: Media upload -> DELETE temporary thinking bubble cleanly (no edit-to-file crash!)
  const calls2 = [];
  const gateway2 = async (method, params) => {
    calls2.push({ method, params });
    if (method === "send_message") return { ok: true, messageId: `bot_${seq++}` };
    return { ok: true };
  };

  const fb2 = new TurnFeedbackController({
    gatewayCall: gateway2,
    db,
    config: { enableLiveStatusBubble: true, thinkingBubbleDelayMs: 20, statusEditThrottleMs: 10 },
    chatJid: "g1@g.us",
    triggerMsgId: "u_msg_2",
    sessionId: "ses_fb",
    turnId: "t2",
    isElevated: false
  });
  await fb2.start();
  await new Promise((r) => setTimeout(r, 40));
  fb2.recordOutbound("media_msg_99", { kind: "media" });
  await fb2.finish({ ok: true, stdout: "" });

  const deleteCall = calls2.find((c) => c.method === "delete_message");
  assert.ok(deleteCall, "Must DELETE temporary thinking bubble when media was sent");
  assert.equal(db.findSessionByBotMessageId("media_msg_99")?.sessionId, "ses_fb");

  db.close();
});

test("createGatewayActions caches edit_message and delete_message protocol packets for Signal retries", async () => {
  const db = new BotDatabase(":memory:");
  const messageStore = new Map();
  const sentIds = new Set();
  let seq = 1;

  const fakeSock = {
    user: { id: "628111111111@s.whatsapp.net" },
    sendMessage: async (to, content) => {
      const id = `PROTO_${seq++}`;
      return {
        key: { remoteJid: to, fromMe: true, id },
        message: content.edit
          ? { protocolMessage: { type: 14, key: content.edit, editedMessage: { conversation: content.text } } }
          : content.delete
          ? { protocolMessage: { type: 0, key: content.delete } }
          : { conversation: content.text }
      };
    }
  };

  const handleRpc = createGatewayActions({
    getSock: () => fakeSock,
    getState: () => ({ state: "connected" }),
    db,
    resolver: null,
    presenceManager: { acquire() {}, release() {} },
    config: { rootDir: "/tmp" },
    messageStore,
    recordSentMessageId: (id) => sentIds.add(id),
    recordMessage: (id, msg) => messageStore.set(id, msg)
  });

  // 1. Send ephemeral thinking bubble (PROTO_1)
  const bubble = await handleRpc("send_message", {
    to: "g1@g.us",
    text: "🧠 *Sedang berpikir...*",
    ephemeral: true
  });
  assert.equal(bubble.messageId, "PROTO_1");
  assert.ok(messageStore.has("PROTO_1"));

  // 2. Edit bubble -> produces PROTO_2 protocolMessage which MUST be cached for getMessage retry,
  //    AND updates PROTO_1's cached/DB rawMsg so getMessage() never re-sends pre-edit text.
  const editRes = await handleRpc("edit_message", {
    to: "g1@g.us",
    messageId: "PROTO_1",
    text: "Jawaban final",
    promoteToIndexed: true
  });
  assert.equal(editRes.ok, true);
  assert.ok(sentIds.has("PROTO_2"), "edit protocolMessage id must be recorded in sentIds");
  assert.ok(messageStore.has("PROTO_2"), "edit protocolMessage must be cached in messageStore for Signal retries");
  assert.equal(messageStore.get("PROTO_1")?.message?.conversation, "Jawaban final");
  assert.equal(db.getMessageById("PROTO_1")?.rawMsg?.conversation, "Jawaban final");

  // 3. Delete bubble -> produces PROTO_3 protocolMessage which MUST also be cached
  const delRes = await handleRpc("delete_message", {
    to: "g1@g.us",
    messageId: "PROTO_1"
  });
  assert.equal(delRes.ok, true);
  assert.ok(sentIds.has("PROTO_3"), "delete protocolMessage id must be recorded in sentIds");
  assert.ok(messageStore.has("PROTO_3"), "delete protocolMessage must be cached in messageStore for Signal retries");

  db.close();
});

test("TurnFeedbackController distinguishes inactivity watchdog timeout vs hard cap timeout", async () => {
  const sent = [];
  const gatewayCall = async (method, params) => {
    sent.push({ method, params });
    return { ok: true, messageId: `m_${sent.length}` };
  };

  const fbInactivity = new TurnFeedbackController({
    gatewayCall,
    db: null,
    config: { enableLiveStatusBubble: false },
    chatJid: "g1@g.us",
    triggerMsgId: "u1",
    sessionId: "s1",
    turnId: "t_inact",
    timeoutMs: 900000,
    inactivityTimeoutMs: 300000
  });
  await fbInactivity.finish({ ok: false, timedOut: true, timeoutReason: "inactivity", errorMessage: "interrupted" });
  const inactMsg = sent.find((c) => c.method === "send_message");
  assert.ok(inactMsg.params.text.includes("Tidak Ada Progres"));
  assert.ok(inactMsg.params.text.includes("300 detik"));

  const sent2 = [];
  const fbHard = new TurnFeedbackController({
    gatewayCall: async (method, params) => {
      sent2.push({ method, params });
      return { ok: true, messageId: `m_${sent2.length}` };
    },
    db: null,
    config: { enableLiveStatusBubble: false },
    chatJid: "g1@g.us",
    triggerMsgId: "u2",
    sessionId: "s1",
    turnId: "t_hard",
    timeoutMs: 1800000,
    inactivityTimeoutMs: 300000
  });
  await fbHard.finish({ ok: false, timedOut: true, timeoutReason: "hard_cap", errorMessage: "interrupted" });
  const hardMsg = sent2.find((c) => c.method === "send_message");
  assert.ok(hardMsg.params.text.includes("30 menit"));
});

test("createGatewayActions rejects empty (0-byte) files on send_media and send_sticker", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "act-guard-"));
  const emptyFile = path.join(tmpDir, "empty.pdf");
  fs.writeFileSync(emptyFile, "");

  const handleRpc = createGatewayActions({
    getSock: () => ({ user: { id: "bot@s.whatsapp.net" }, sendMessage: async () => ({ key: { id: "x" } }) }),
    getState: () => ({ state: "connected" }),
    db: null,
    resolver: null,
    presenceManager: { acquire() {}, release() {} },
    config: { rootDir: tmpDir, tempMediaDir: tmpDir },
    messageStore: new Map(),
    recordSentMessageId: () => {},
    recordMessage: () => {}
  });

  try {
    await assert.rejects(
      () => handleRpc("send_media", { to: "g@g.us", filePath: emptyFile }),
      /empty \(0 bytes\)/i
    );
    await assert.rejects(
      () => handleRpc("send_sticker", { to: "g@g.us", filePath: emptyFile }),
      /empty \(0 bytes\)/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Session footers distinguish sandboxed, owner-only elevated (🔒), and shared elevated (🔓)", async () => {
  assert.equal(getSessionFooter(false, false), NORMAL_SESSION_FOOTER);
  assert.equal(getSessionFooter(true, true), ELEVATED_SESSION_FOOTER);
  assert.equal(getSessionFooter(true), ELEVATED_SESSION_FOOTER);
  assert.equal(getSessionFooter(true, false), SHARED_ELEVATED_SESSION_FOOTER);

  const once = appendSessionFooter("Halo", true, false);
  assert.ok(once.includes(SHARED_ELEVATED_SESSION_FOOTER));
  assert.equal(appendSessionFooter(once, true, false), once);

  const sent = [];
  const fb = new TurnFeedbackController({
    gatewayCall: async (method, params) => {
      sent.push({ method, params });
      return { ok: true, messageId: `m_${sent.length}` };
    },
    db: null,
    config: { enableLiveStatusBubble: false },
    chatJid: "g1@g.us",
    triggerMsgId: "u_shared",
    sessionId: "ses_shared",
    turnId: "t_shared",
    isElevated: true,
    ownerOnly: false
  });
  await fb.finish({ ok: true, stdout: "Sesi terbuka siap!" });
  const reply = sent.find((c) => c.method === "send_message");
  assert.ok(reply.params.text.includes(SHARED_ELEVATED_SESSION_FOOTER));
});
