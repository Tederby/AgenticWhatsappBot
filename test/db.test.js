import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BotDatabase, buildSafeFtsQuery } from "../src/shared/db.js";
import {
  importFromMultiFileAuth,
  useSqliteAuthState,
  wipeSqliteAuthStore
} from "../src/gateway/auth-store.js";

test("BotDatabase FTS5 search & pull-based getChatContext (git-log style)", () => {
  const db = new BotDatabase(":memory:");
  const chat = "12345@g.us";
  const baseTs = 1700000000000;

  const sampleMsgs = [
    { id: "m1", senderName: "Andi", text: "Halo semua, ada yang suka lagu Vocaloid?" },
    { id: "m2", senderName: "Budi", text: "Aku suka Hatsune Miku banget!" },
    { id: "m3", senderName: "Citra", text: "Nanti malam mabar yuk" },
    { id: "m4", senderName: "Andi", text: "Btw lagu Vocaloid favoritku World is Mine" },
    { id: "m5", senderName: "Dina", text: "Setuju, klasik banget itu" },
    { id: "m6", senderName: "Budi", text: "Ada link konsernya gak?" },
    { id: "m7", senderName: "Citra", text: "Coba cek di youtube" }
  ];

  sampleMsgs.forEach((m, i) => {
    db.insertMessage({
      id: m.id,
      chatJid: chat,
      senderJid: `6280000${i}@s.whatsapp.net`,
      senderName: m.senderName,
      isGroup: true,
      text: m.text,
      timestamp: baseTs + i * 1000
    });
  });

  // FTS5 keyword search ("Vocaloid")
  const hits = db.searchMessages({ chatJid: chat, query: "Vocaloid" });
  assert.equal(hits.length, 2);
  assert.deepEqual(
    hits.map((h) => h.id),
    ["m1", "m4"]
  );

  // Special punctuation in query must not throw FTS5 syntax error
  assert.equal(buildSafeFtsQuery("vocaloid: (miku)*"), '"vocaloid" AND "miku"');
  const safeHits = db.searchMessages({ chatJid: chat, query: "Hatsune (Miku)!" });
  assert.equal(safeHits.length, 1);
  assert.equal(safeHits[0].id, "m2");

  // Context around quoted message m4 (before: 2, after: 1) -> m2, m3, m4, m5
  const around = db.getChatContext({ chatJid: chat, aroundMessageId: "m4", before: 2, after: 1 });
  assert.deepEqual(
    around.map((m) => m.id),
    ["m2", "m3", "m4", "m5"]
  );

  // Paginate further backward before m2 -> m1
  const older = db.getChatContext({ chatJid: chat, beforeMessageId: "m2", limit: 5 });
  assert.deepEqual(
    older.map((m) => m.id),
    ["m1"]
  );

  // Outbound bot message FTS5 indexing + edit & delete sync (R1)
  db.insertMessage({
    id: "bot_1",
    chatJid: chat,
    senderJid: "bot@s.whatsapp.net",
    senderName: "Bot",
    fromMe: true,
    isGroup: true,
    text: "Resep nasi goreng spesial pakai kecap manis",
    timestamp: baseTs + 8000
  });
  assert.equal(db.searchMessages({ chatJid: chat, query: "nasi goreng" }).length, 1);
  assert.equal(db.updateMessageText("bot_1", "Resep mie goreng spesial"), true);
  assert.equal(db.searchMessages({ chatJid: chat, query: "nasi goreng" }).length, 0);
  assert.equal(db.searchMessages({ chatJid: chat, query: "mie goreng" }).length, 1);
  assert.equal(db.deleteMessageById("bot_1"), true);
  assert.equal(db.searchMessages({ chatJid: chat, query: "mie goreng" }).length, 0);

  db.close();
});

test("BotDatabase independent per-chat model settings & mute policy", () => {
  const db = new BotDatabase(":memory:");
  const groupA = "111@g.us";
  const dmB = "628111@s.whatsapp.net";

  db.upsertChatSettings(groupA, { model: "gemini-4-hydrogen-low", effort: "low", muted: true });
  db.upsertChatSettings(dmB, { model: "gemini-4-hydrogen-high", effort: "high" });

  const cfgA = db.getChatSettings(groupA);
  const cfgB = db.getChatSettings(dmB);

  assert.equal(cfgA.model, "gemini-4-hydrogen-low");
  assert.equal(cfgA.muted, true);
  assert.equal(cfgB.model, "gemini-4-hydrogen-high");
  assert.equal(cfgB.muted, false);

  // Reset groupA model back to default without touching muted flag
  db.upsertChatSettings(groupA, { model: null, effort: null });
  assert.equal(db.getChatSettings(groupA).model, null);
  assert.equal(db.getChatSettings(groupA).muted, true);

  db.close();
});

test("SQLite auth store read/write, legacy import, and overwrite wipe", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-auth-test-"));
  const authDbPath = path.join(tmpDir, "wa-auth.db");
  const legacyDir = path.join(tmpDir, "legacy_auth");
  fs.mkdirSync(legacyDir, { recursive: true });

  try {
    // 1. Create fresh SQLite auth store & persist creds + key
    const handle = await useSqliteAuthState(authDbPath);
    handle.state.creds.me = { id: "6281234567890@s.whatsapp.net", name: "Tester" };
    await handle.saveCreds();
    await handle.state.keys.set({
      "pre-key": {
        "1": { public: Buffer.from("pub1"), private: Buffer.from("priv1") }
      }
    });
    const loaded = await handle.state.keys.get("pre-key", ["1"]);
    assert.equal(Buffer.from(loaded["1"].public).toString(), "pub1");
    handle.close();

    // 2. Wipe for relogin
    const removed = wipeSqliteAuthStore(authDbPath);
    assert.ok(removed >= 1);
    assert.equal(fs.existsSync(authDbPath), false);

    // 3. Test non-destructive import from legacy multi-file directory
    fs.writeFileSync(
      path.join(legacyDir, "creds.json"),
      JSON.stringify({ registered: true, me: { id: "628999@s.whatsapp.net" } })
    );
    fs.writeFileSync(
      path.join(legacyDir, "session-628111-0.json"),
      JSON.stringify({ dummy: true })
    );

    const migrated = importFromMultiFileAuth(legacyDir, authDbPath);
    assert.equal(migrated.imported, true);
    assert.equal(migrated.keysImported, 1);

    const handle2 = await useSqliteAuthState(authDbPath);
    assert.equal(handle2.state.creds.me.id, "628999@s.whatsapp.net");
    // Legacy key with ':' falls back to '-' lookup seamlessly
    const sessionLookup = await handle2.state.keys.get("session", ["628111:0"]);
    assert.deepEqual(sessionLookup["628111:0"], { dummy: true });
    handle2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BotDatabase prunes old raw payloads while preserving FTS5 text, and unifies DM LID/PN recall", () => {
  const db = new BotDatabase(":memory:");
  const now = Date.now();
  const twentyDaysAgo = now - 20 * 24 * 60 * 60 * 1000;

  db.upsertLidPair("777888999@lid", "628777888999@s.whatsapp.net");
  db.insertMessage({
    id: "old_lid_1",
    chatJid: "777888999@lid",
    senderName: "Kazu",
    text: "Jadwal latihan push up malam",
    rawKey: { id: "old_lid_1" },
    rawMsg: { conversation: "Jadwal latihan push up malam" },
    timestamp: twentyDaysAgo
  });
  db.insertMessage({
    id: "new_pn_2",
    chatJid: "628777888999@s.whatsapp.net",
    senderName: "Kazu",
    text: "Besok lanjut pull up ya",
    rawKey: { id: "new_pn_2" },
    rawMsg: { conversation: "Besok lanjut pull up ya" },
    timestamp: now
  });

  // Prune raw payloads older than 14 days
  const pruned = db.pruneOldRawPayloads(14 * 24 * 60 * 60 * 1000);
  assert.equal(pruned, 1);
  assert.equal(db.getMessageById("old_lid_1").rawMsg ?? null, null);
  assert.ok(db.getMessageById("new_pn_2").rawMsg);

  // Unified DM recall using PN fetches BOTH the LID and PN messages!
  const ctx = db.getChatContext({ chatJid: "628777888999@s.whatsapp.net", limit: 10 });
  assert.deepEqual(ctx.map((m) => m.id), ["old_lid_1", "new_pn_2"]);

  // Unified FTS5 search still finds pruned old message text across LID/PN!
  const hits = db.searchMessages({ chatJid: "628777888999@s.whatsapp.net", query: "push up" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "old_lid_1");

  db.close();
});
