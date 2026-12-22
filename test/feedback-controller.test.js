import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BotDatabase } from "../src/shared/db.js";
import { PresenceManager } from "../src/gateway/presence.js";
import {
  buildUpdatedTextProtoMessage,
  createGatewayActions,
  resolveRetryMessage,
  splitLongMessage
} from "../src/gateway/actions.js";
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

test("TurnFeedbackController edits thinking bubble on text-only output & DELETES bubble on media upload", async () => {
  const db = new BotDatabase(":memory:");
  db.createSession({
    sessionId: "ses_fb",
    chatJid: "g1@g.us",
    initiatorJid: "u1@s.whatsapp.net"
  });

  // Case 1: Slow text-only output -> edit bubble into final answer + footer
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

  const editCall = calls1.find((c) => c.method === "edit_message");
  assert.ok(editCall, "Should edit thinking bubble in place for text-only output");
  assert.ok(editCall.params.text.includes("Ini jawabannya!"));
  assert.ok(editCall.params.text.includes(NORMAL_SESSION_FOOTER));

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
  const retryCache = new Map();
  const removedRetryIds = [];
  let seq = 1;

  const fakeSock = {
    user: { id: "628111111111@s.whatsapp.net" },
    messageRetryManager: {
      addRecentMessage(to, id, message) {
        retryCache.set(`${to}:${id}`, message);
      },
      removeRecentMessage(id) {
        removedRetryIds.push(id);
        for (const k of [...retryCache.keys()]) {
          if (k.endsWith(`:${id}`)) retryCache.delete(k);
        }
      }
    },
    sendMessage: async (to, content, options = {}) => {
      const id = `PROTO_${seq++}`;
      const message = content.edit
        ? { protocolMessage: { type: 14, key: content.edit, editedMessage: { conversation: content.text } } }
        : content.delete
        ? { protocolMessage: { type: 0, key: content.delete } }
        : options?.quoted
        ? {
            extendedTextMessage: {
              text: content.text,
              contextInfo: {
                stanzaId: options.quoted.key.id,
                participant: options.quoted.key.participant,
                quotedMessage: options.quoted.message
              }
            },
            messageContextInfo: { messageSecret: "secret-123" }
          }
        : { conversation: content.text, messageContextInfo: { messageSecret: "secret-123" } };
      retryCache.set(`${to}:${id}`, message);
      return {
        key: { remoteJid: to, fromMe: true, id },
        message
      };
    }
  };

  // Seed quoted trigger message so the thinking bubble carries contextInfo
  messageStore.set("TRIG_1", {
    key: { remoteJid: "g1@g.us", fromMe: false, id: "TRIG_1", participant: "u1@lid" },
    message: { conversation: ".ai halo" }
  });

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

  // 1. Send ephemeral thinking bubble (PROTO_1) quoting TRIG_1
  const bubble = await handleRpc("send_message", {
    to: "g1@g.us",
    text: "🧠 *Sedang berpikir...*",
    quoteMessageId: "TRIG_1",
    ephemeral: true
  });
  assert.equal(bubble.messageId, "PROTO_1");
  assert.ok(messageStore.has("PROTO_1"));
  assert.equal(retryCache.get("g1@g.us:PROTO_1")?.extendedTextMessage?.text, "🧠 *Sedang berpikir...*");

  // 2. Edit bubble -> produces PROTO_2 protocolMessage which MUST be cached for getMessage retry,
  //    AND updates PROTO_1 in messageStore, Baileys messageRetryManager, and DB while preserving quote + messageSecret.
  const editRes = await handleRpc("edit_message", {
    to: "g1@g.us",
    messageId: "PROTO_1",
    text: "Jawaban final",
    promoteToIndexed: true
  });
  assert.equal(editRes.ok, true);
  assert.ok(sentIds.has("PROTO_2"), "edit protocolMessage id must be recorded in sentIds");
  assert.ok(messageStore.has("PROTO_2"), "edit protocolMessage must be cached in messageStore for Signal retries");
  assert.equal(messageStore.get("PROTO_1")?.message?.extendedTextMessage?.text, "Jawaban final");
  assert.equal(messageStore.get("PROTO_1")?.message?.extendedTextMessage?.contextInfo?.stanzaId, "TRIG_1");
  assert.equal(messageStore.get("PROTO_1")?.message?.messageContextInfo?.messageSecret, "secret-123");
  assert.equal(db.getMessageById("PROTO_1")?.rawMsg?.extendedTextMessage?.text, "Jawaban final");
  assert.equal(db.getMessageById("PROTO_1")?.rawMsg?.extendedTextMessage?.contextInfo?.stanzaId, "TRIG_1");
  assert.equal(retryCache.get("g1@g.us:PROTO_1")?.extendedTextMessage?.text, "Jawaban final");

  // 3. Delete bubble -> produces PROTO_3 protocolMessage AND purges PROTO_1 from messageStore, retry cache, and DB
  const delRes = await handleRpc("delete_message", {
    to: "g1@g.us",
    messageId: "PROTO_1"
  });
  assert.equal(delRes.ok, true);
  assert.ok(sentIds.has("PROTO_3"), "delete protocolMessage id must be recorded in sentIds");
  assert.ok(messageStore.has("PROTO_3"), "delete protocolMessage must be cached in messageStore for Signal retries");
  assert.equal(messageStore.has("PROTO_1"), false, "deleted target message must be purged from messageStore");
  assert.equal(retryCache.has("g1@g.us:PROTO_1"), false, "deleted target message must be purged from Baileys retry cache");
  assert.ok(removedRetryIds.includes("PROTO_1"));
  assert.equal(db.getMessageById("PROTO_1"), null, "deleted target message must be removed from DB");

  db.close();
});

test("resolveRetryMessage enforces fromMe, TTL age cap, and defensive rawMsg text sync", () => {
  const db = new BotDatabase(":memory:");
  const messageStore = new Map();
  const now = 1_800_000_000_000;

  // 1. Fresh bot message in DB whose rawMsg still has stale placeholder -> defensively synced to final text
  db.insertMessage({
    id: "BOT_STALE_FRESH",
    chatJid: "g1@g.us",
    senderJid: "bot@s.whatsapp.net",
    fromMe: true,
    isGroup: true,
    text: "Jawaban final FLAC",
    rawKey: { remoteJid: "g1@g.us", fromMe: true, id: "BOT_STALE_FRESH" },
    rawMsg: {
      extendedTextMessage: {
        text: "🧠 *Sedang berpikir...*",
        contextInfo: { stanzaId: "USER_Q1", participant: "u1@lid" }
      },
      messageContextInfo: { messageSecret: "sec-fresh" }
    },
    timestamp: now - 60_000
  });

  // 2. Old bot message (> 24h) -> MUST NOT be returned for Signal retry
  db.insertMessage({
    id: "BOT_OLD_2D",
    chatJid: "g1@g.us",
    senderJid: "bot@s.whatsapp.net",
    fromMe: true,
    isGroup: true,
    text: "Jawaban 2 hari lalu",
    rawKey: { remoteJid: "g1@g.us", fromMe: true, id: "BOT_OLD_2D" },
    rawMsg: { conversation: "Jawaban 2 hari lalu" },
    timestamp: now - 48 * 60 * 60 * 1000
  });

  // 3. Inbound user message (fromMe=false) -> MUST NOT be returned
  db.insertMessage({
    id: "INBOUND_1",
    chatJid: "g1@g.us",
    senderJid: "u1@s.whatsapp.net",
    fromMe: false,
    isGroup: true,
    text: "Halo",
    rawKey: { remoteJid: "g1@g.us", fromMe: false, id: "INBOUND_1" },
    rawMsg: { conversation: "Halo" },
    timestamp: now - 10_000
  });

  const synced = resolveRetryMessage({ key: { id: "BOT_STALE_FRESH" }, messageStore, db, now });
  assert.equal(synced?.extendedTextMessage?.text, "Jawaban final FLAC");
  assert.equal(synced?.extendedTextMessage?.contextInfo?.stanzaId, "USER_Q1");
  assert.equal(synced?.messageContextInfo?.messageSecret, "sec-fresh");

  assert.equal(resolveRetryMessage({ key: { id: "BOT_OLD_2D" }, messageStore, db, now }), undefined);
  assert.equal(resolveRetryMessage({ key: { id: "INBOUND_1" }, messageStore, db, now }), undefined);

  // 4. Plain non-quoted text edit cleans stale mentionedJid when mentions are removed
  const plainEdited = buildUpdatedTextProtoMessage(
    { extendedTextMessage: { text: "@123 hi", contextInfo: { mentionedJid: ["123@s.whatsapp.net"] } } },
    "Hello everyone",
    []
  );
  assert.deepEqual(plainEdited, { conversation: "Hello everyone" });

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

test("createGatewayActions send_album sends parent album + child media with albumParentKey and validates inputs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "act-album-"));
  const img1 = path.join(tmpDir, "photo1.jpg");
  const vid1 = path.join(tmpDir, "clip1.mp4");
  const pdf1 = path.join(tmpDir, "doc.pdf");
  fs.writeFileSync(img1, Buffer.from("fake-jpg-1"));
  fs.writeFileSync(vid1, Buffer.from("fake-mp4-1"));
  fs.writeFileSync(pdf1, Buffer.from("fake-pdf"));

  const sentPackets = [];
  const recordedIds = [];
  const handleRpc = createGatewayActions({
    getSock: () => ({
      user: { id: "bot@s.whatsapp.net" },
      sendMessage: async (jid, content, opts) => {
        const id = `ALB_${sentPackets.length + 1}`;
        sentPackets.push({ jid, content, opts, id });
        return { key: { remoteJid: jid, fromMe: true, id } };
      }
    }),
    getState: () => ({ state: "connected" }),
    db: null,
    resolver: null,
    presenceManager: { acquire() {}, release() {} },
    config: { rootDir: tmpDir, tempMediaDir: tmpDir },
    messageStore: new Map(),
    recordSentMessageId: (id) => recordedIds.push(id),
    recordMessage: () => {}
  });

  try {
    await assert.rejects(
      () => handleRpc("send_album", { to: "g@g.us", items: [img1] }),
      /2-30/
    );

    await assert.rejects(
      () => handleRpc("send_album", { to: "g@g.us", items: [img1, pdf1] }),
      /bukan gambar\/video/i
    );
    assert.equal(sentPackets.length, 0);

    const res = await handleRpc("send_album", {
      to: "g@g.us",
      items: [img1, { filePath: vid1, caption: "Video klip" }],
      caption: "Album utama"
    });

    assert.equal(res.ok, true);
    assert.equal(res.albumMessageId, "ALB_1");
    assert.deepEqual(res.itemMessageIds, ["ALB_2", "ALB_3"]);
    assert.equal(res.expectedImageCount, 1);
    assert.equal(res.expectedVideoCount, 1);
    assert.equal(res.sentCount, 2);

    assert.equal(sentPackets.length, 3);
    assert.deepEqual(sentPackets[0].content, {
      album: { expectedImageCount: 1, expectedVideoCount: 1 }
    });
    assert.ok(Buffer.isBuffer(sentPackets[1].content.image));
    assert.equal(sentPackets[1].content.caption, "Album utama");
    assert.deepEqual(sentPackets[1].content.albumParentKey, {
      remoteJid: "g@g.us",
      fromMe: true,
      id: "ALB_1"
    });
    assert.ok(Buffer.isBuffer(sentPackets[2].content.video));
    assert.equal(sentPackets[2].content.caption, "Video klip");
    assert.deepEqual(sentPackets[2].content.albumParentKey, {
      remoteJid: "g@g.us",
      fromMe: true,
      id: "ALB_1"
    });
    assert.deepEqual(recordedIds, ["ALB_1", "ALB_2", "ALB_3"]);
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

test("createGatewayActions send_media supports gifPlayback for MP4 and auto-converts .gif files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "act-gif-"));
  const mp4File = path.join(tmpDir, "clip.mp4");
  const gifFile = path.join(tmpDir, "anim.gif");
  const pngFile = path.join(tmpDir, "still.png");
  fs.writeFileSync(mp4File, Buffer.from("fake-mp4-bytes"));
  fs.writeFileSync(pngFile, Buffer.from("fake-png-bytes"));
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", "testsrc=duration=0.5:size=97x65:rate=8", gifFile],
    { stdio: "pipe" }
  );

  const sentPackets = [];
  const handleRpc = createGatewayActions({
    getSock: () => ({
      user: { id: "bot@s.whatsapp.net" },
      sendMessage: async (jid, content, opts) => {
        const id = `GIF_${sentPackets.length + 1}`;
        sentPackets.push({ jid, content, opts, id });
        return { key: { remoteJid: jid, fromMe: true, id } };
      }
    }),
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
    // 1. MP4 with gifPlayback: true sends video payload with gifPlayback: true directly
    const rMp4Gif = await handleRpc("send_media", {
      to: "g@g.us",
      filePath: mp4File,
      caption: "Loop MP4",
      gifPlayback: true
    });
    assert.equal(rMp4Gif.ok, true);
    assert.equal(rMp4Gif.mimetype, "video/mp4");
    assert.equal(rMp4Gif.gifPlayback, true);
    assert.equal(sentPackets[0].content.gifPlayback, true);
    assert.equal(sentPackets[0].content.mimetype, "video/mp4");
    assert.equal(sentPackets[0].content.caption, "Loop MP4");
    assert.deepEqual(sentPackets[0].content.video, Buffer.from("fake-mp4-bytes"));

    // 2. MP4 without gifPlayback sends normal video without gifPlayback flag
    const rMp4Normal = await handleRpc("send_media", {
      to: "g@g.us",
      filePath: mp4File
    });
    assert.equal(rMp4Normal.gifPlayback, undefined);
    assert.equal(sentPackets[1].content.gifPlayback, undefined);
    assert.ok(Buffer.isBuffer(sentPackets[1].content.video));

    // 3. .gif without asDocument/gifPlayback auto-converts to MP4 with gifPlayback: true
    const rGifAuto = await handleRpc("send_media", {
      to: "g@g.us",
      filePath: gifFile,
      caption: "Auto GIF"
    });
    assert.equal(rGifAuto.ok, true);
    assert.equal(rGifAuto.mimetype, "video/mp4");
    assert.equal(rGifAuto.gifPlayback, true);
    assert.equal(sentPackets[2].content.gifPlayback, true);
    assert.equal(sentPackets[2].content.mimetype, "video/mp4");
    assert.equal(sentPackets[2].content.video.subarray(4, 8).toString("ascii"), "ftyp");

    // 4. .gif with explicit gifPlayback: false sends static image/gif
    const rGifStatic = await handleRpc("send_media", {
      to: "g@g.us",
      filePath: gifFile,
      gifPlayback: false
    });
    assert.equal(rGifStatic.mimetype, "image/gif");
    assert.equal(rGifStatic.gifPlayback, undefined);
    assert.ok(Buffer.isBuffer(sentPackets[3].content.image));

    // 5. .gif with asDocument: true sends lossless raw .gif document
    const rGifDoc = await handleRpc("send_media", {
      to: "g@g.us",
      filePath: gifFile,
      asDocument: true
    });
    assert.equal(rGifDoc.mimetype, "image/gif");
    assert.equal(rGifDoc.gifPlayback, undefined);
    assert.ok(Buffer.isBuffer(sentPackets[4].content.document));

    // 6. Static PNG with gifPlayback: true is rejected clearly
    await assert.rejects(
      () => handleRpc("send_media", { to: "g@g.us", filePath: pngFile, gifPlayback: true }),
      /gifPlayback hanya didukung/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
