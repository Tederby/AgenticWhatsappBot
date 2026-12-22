import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";

test("BridgeServer enforces Bearer tokens, chat isolation, and path traversal boundaries", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-sec-"));
  const cfg = loadConfig({}, tmpRoot);
  const sandboxA = path.join(cfg.sessionsDir, "ses_a");
  const evilDir = path.join(tmpRoot, "sandbox_evil");
  fs.mkdirSync(sandboxA, { recursive: true });
  fs.mkdirSync(evilDir, { recursive: true });
  fs.writeFileSync(path.join(sandboxA, "ok.txt"), "hello");
  fs.writeFileSync(path.join(evilDir, "leak.txt"), "secret");

  const db = new BotDatabase(":memory:");
  db.insertMessage({
    id: "m1",
    chatJid: "groupA@g.us",
    senderName: "Budi",
    text: "Diskusi Vocaloid seru",
    timestamp: Date.now()
  });
  db.insertMessage({
    id: "m2",
    chatJid: "groupB@g.us",
    senderName: "Rahasia",
    text: "Pesan rahasia grup lain Vocaloid",
    timestamp: Date.now()
  });

  const sentCalls = [];
  const bridge = new BridgeServer({
    config: cfg,
    db,
    gatewayCall: async (method, params) => {
      sentCalls.push({ method, params });
      return { ok: true, messageId: "out_1" };
    }
  });

  const port = await bridge.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Missing token -> 401
    const rNoAuth = await fetch(`${baseUrl}/status`);
    assert.equal(rNoAuth.status, 401);

    // 2. Unbound standby token -> 403
    bridge.registerToken("tok_standby", { bound: false });
    const rUnbound = await fetch(`${baseUrl}/status`, {
      headers: { Authorization: "Bearer tok_standby" }
    });
    assert.equal(rUnbound.status, 403);

    // 3. Sandboxed token locked to groupA@g.us
    bridge.bindToken("tok_groupA", {
      sessionId: "ses_a",
      chatJid: "groupA@g.us",
      isOwner: false,
      isElevated: false,
      sandboxDir: sandboxA
    });

    // Cross-chat send -> 403
    const rCrossChat = await fetch(`${baseUrl}/send-message`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({ to: "groupB@g.us", text: "hack" })
    });
    assert.equal(rCrossChat.status, 403);

    // Path prefix bypass (`sandbox_evil/leak.txt`) -> 403
    const rEvilPath = await fetch(`${baseUrl}/send-media`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({ to: "groupA@g.us", filePath: path.join(evilDir, "leak.txt") })
    });
    assert.equal(rEvilPath.status, 403);

    // Legitimate send inside own chat + sandbox -> 200 (including gifPlayback passthrough)
    const rOwnMedia = await fetch(`${baseUrl}/send-media`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({ to: "groupA@g.us", filePath: path.join(sandboxA, "ok.txt"), gifPlayback: true })
    });
    assert.equal(rOwnMedia.status, 200);
    const lastSendMedia = [...sentCalls].reverse().find((c) => c.method === "send_media");
    assert.equal(lastSendMedia?.params?.gifPlayback, true);

    // /send-album enforces chat scope, path boundary, and allows valid sandbox album -> 200
    const rAlbumCross = await fetch(`${baseUrl}/send-album`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "groupB@g.us",
        items: [path.join(sandboxA, "ok.txt"), path.join(sandboxA, "ok.txt")]
      })
    });
    assert.equal(rAlbumCross.status, 403);

    const rAlbumEvil = await fetch(`${baseUrl}/send-album`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "groupA@g.us",
        items: [path.join(sandboxA, "ok.txt"), path.join(evilDir, "leak.txt")]
      })
    });
    assert.equal(rAlbumEvil.status, 403);

    const rAlbumOwn = await fetch(`${baseUrl}/send-album`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "groupA@g.us",
        items: [path.join(sandboxA, "ok.txt"), { filePath: path.join(sandboxA, "ok.txt"), caption: "Two" }],
        caption: "One"
      })
    });
    assert.equal(rAlbumOwn.status, 200);

    // Symlink inside sandbox pointing outside -> 403
    const symlinkEscape = path.join(sandboxA, "escape.txt");
    fs.symlinkSync(path.join(evilDir, "leak.txt"), symlinkEscape);
    const rSymlinkEscape = await fetch(`${baseUrl}/send-media`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({ to: "groupA@g.us", filePath: symlinkEscape })
    });
    assert.equal(rSymlinkEscape.status, 403);

    // DM @lid <-> @s.whatsapp.net equivalence allows wa_get_media for the same DM chat
    db.upsertLidPair("999111222@lid", "6281234567890@s.whatsapp.net");
    db.insertMessage({
      id: "dm_media_1",
      chatJid: "999111222@lid",
      senderName: "Teman",
      text: "",
      mediaType: "sticker",
      timestamp: Date.now()
    });
    bridge.bindToken("tok_dm_pn", {
      sessionId: "ses_dm",
      chatJid: "6281234567890@s.whatsapp.net",
      isOwner: false,
      isElevated: false,
      sandboxDir: sandboxA
    });
    const rDmGetMedia = await fetch(`${baseUrl}/get-media`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_dm_pn", "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: "dm_media_1" })
    });
    assert.equal(rDmGetMedia.status, 200);

    // Search messages even if requesting groupB is forced to groupA!
    const rSearch = await fetch(`${baseUrl}/search-messages`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({ chatJid: "groupB@g.us", query: "Vocaloid" })
    });
    assert.equal(rSearch.status, 200);
    const searchJson = await rSearch.json();
    assert.equal(searchJson.chatJid, "groupA@g.us");
    assert.equal(searchJson.count, 1);
    assert.equal(searchJson.messages[0].id, "m1");

    // Disabled token (during micro-summary) blocks outbound writes -> 403
    bridge.setTokenDisabled("tok_groupA", true);
    const rDisabled = await fetch(`${baseUrl}/send-message`, {
      method: "POST",
      headers: { Authorization: "Bearer tok_groupA", "Content-Type": "application/json" },
      body: JSON.stringify({ to: "groupA@g.us", text: "should not send" })
    });
    assert.equal(rDisabled.status, 403);
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
