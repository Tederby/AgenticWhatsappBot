import assert from "node:assert/strict";
import test from "node:test";
import { formatDurationLabel, loadConfig, parseDurationMs } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { parsePrefixedCommand, routeIncomingMessage } from "../src/agent-daemon/router.js";

const testConfig = loadConfig({
  BOT_MODE: "auto",
  COMMAND_PREFIXES: "!,.,/",
  AI_TRIGGER_WORDS: "agent,ai",
  ADMIN_TRIGGER_WORDS: "admin",
  ALLOW_MENTION_TRIGGER: "false",
  ALLOW_OWNER_DM_DIRECT: "false"
});

test("Multi-prefix parser enforces strict word boundaries", () => {
  assert.deepEqual(parsePrefixedCommand("!agent halo dunia"), {
    prefix: "!",
    command: "agent",
    args: "halo dunia",
    raw: "!agent halo dunia"
  });
  assert.deepEqual(parsePrefixedCommand(".agent cek vocaloid"), {
    prefix: ".",
    command: "agent",
    args: "cek vocaloid",
    raw: ".agent cek vocaloid"
  });
  assert.deepEqual(parsePrefixedCommand("/ai ringkas ini"), {
    prefix: "/",
    command: "ai",
    args: "ringkas ini",
    raw: "/ai ringkas ini"
  });

  // Negative word-boundary tests: '!air' and '.agentic' must NOT match 'ai' or 'agent'
  const db = new BotDatabase(":memory:");
  for (const falseText of ["!air minum", ".agentic bot", "/ai2 test"]) {
    const r = routeIncomingMessage(
      { id: "m0", chatJid: "g1@g.us", senderJid: "u1@s.whatsapp.net", isGroup: true, isOwner: false, text: falseText },
      { config: testConfig, db }
    );
    assert.equal(r.action, "ignore");
  }
  db.close();
});

test("Built-in commands (!model, !mute, !unmute) work before AI triggers & inside muted chats", () => {
  const db = new BotDatabase(":memory:");
  const chatJid = "group1@g.us";

  // Owner mutes chat
  const muteRoute = routeIncomingMessage(
    { id: "m1", chatJid, senderJid: "owner@s.whatsapp.net", isGroup: true, isOwner: true, text: "/mute" },
    { config: testConfig, db }
  );
  assert.equal(muteRoute.action, "command");
  assert.equal(muteRoute.command, "mute");
  db.upsertChatSettings(chatJid, { muted: true });

  // Normal user !agent is now blocked/ignored
  const blockedAi = routeIncomingMessage(
    { id: "m2", chatJid, senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "!agent halo" },
    { config: testConfig, db }
  );
  assert.equal(blockedAi.action, "ignore");
  assert.equal(blockedAi.reason, "chat_muted");

  // Owner can still run !unmute inside muted chat
  const unmuteRoute = routeIncomingMessage(
    { id: "m3", chatJid, senderJid: "owner@s.whatsapp.net", isGroup: true, isOwner: true, text: ".unmute" },
    { config: testConfig, db }
  );
  assert.equal(unmuteRoute.action, "command");
  assert.equal(unmuteRoute.command, "unmute");

  // Non-owner cannot run /model or !groupstatus, but CAN inspect !memory and !schedules
  const nonOwnerModel = routeIncomingMessage(
    { id: "m4", chatJid, senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "/model low" },
    { config: testConfig, db }
  );
  assert.equal(nonOwnerModel.action, "ignore");

  const nonOwnerGroupStatus = routeIncomingMessage(
    { id: "m5", chatJid, senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "!groupstatus off" },
    { config: testConfig, db }
  );
  assert.equal(nonOwnerGroupStatus.action, "ignore");

  const ownerGroupStatus = routeIncomingMessage(
    { id: "m6", chatJid, senderJid: "owner@s.whatsapp.net", isGroup: true, isOwner: true, text: "!groupstatus admins" },
    { config: testConfig, db }
  );
  assert.equal(ownerGroupStatus.action, "command");
  assert.equal(ownerGroupStatus.command, "groupstatus");

  const memberMemory = routeIncomingMessage(
    { id: "m7", chatJid, senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "!memory list" },
    { config: testConfig, db }
  );
  assert.equal(memberMemory.action, "command");
  assert.equal(memberMemory.command, "memory");

  const memberSchedules = routeIncomingMessage(
    { id: "m8", chatJid, senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "/schedules" },
    { config: testConfig, db }
  );
  assert.equal(memberSchedules.action, "command");
  assert.equal(memberSchedules.command, "schedules");

  db.close();
});

test("Group sessions default to sandboxed; !admin & --elevated lock session to owner_only", () => {
  const db = new BotDatabase(":memory:");
  const groupJid = "g2@g.us";

  // Owner normal !agent in group -> sandboxed (so other members can collaborate via reply)
  const rGroup = routeIncomingMessage(
    { id: "m1", chatJid: groupJid, senderJid: "owner@s.whatsapp.net", isGroup: true, isOwner: true, text: "!agent jelaskan docker" },
    { config: testConfig, db }
  );
  assert.equal(rGroup.action, "start_session");
  assert.equal(rGroup.isElevated, false);
  assert.equal(rGroup.ownerOnly, false);

  // Owner DM -> elevated by default
  const rDm = routeIncomingMessage(
    { id: "m2", chatJid: "owner@s.whatsapp.net", senderJid: "owner@s.whatsapp.net", isGroup: false, isOwner: true, text: "!agent cek disk" },
    { config: testConfig, db }
  );
  assert.equal(rDm.action, "start_session");
  assert.equal(rDm.isElevated, true);
  assert.equal(rDm.ownerOnly, true);

  // Owner !admin in group -> elevated + owner_only
  const rAdmin = routeIncomingMessage(
    { id: "m3", chatJid: groupJid, senderJid: "owner@s.whatsapp.net", isGroup: true, isOwner: true, text: "/admin cek log server" },
    { config: testConfig, db }
  );
  assert.equal(rAdmin.action, "start_session");
  assert.equal(rAdmin.isElevated, true);
  assert.equal(rAdmin.ownerOnly, true);

  // Non-owner attempting !admin -> rejected
  const rAdminDenied = routeIncomingMessage(
    { id: "m4", chatJid: groupJid, senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "!admin hack" },
    { config: testConfig, db }
  );
  assert.equal(rAdminDenied.action, "reject_owner_only");

  db.close();
});

test("Reply-to-AI continues active session, blocks non-owner on elevated, and fires ❌ ONCE on expired", () => {
  const db = new BotDatabase(":memory:");
  const groupJid = "g3@g.us";

  // 1. Active collaborative sandboxed session
  db.createSession({
    sessionId: "ses_collab",
    chatJid: groupJid,
    initiatorJid: "userA@s.whatsapp.net",
    isElevated: false,
    ownerOnly: false
  });
  db.bindBotMessageToSession("bot_msg_1", "ses_collab", groupJid);

  // Another user B replies to bot_msg_1 -> continues same session!
  const cont = routeIncomingMessage(
    {
      id: "reply_1",
      chatJid: groupJid,
      senderJid: "userB@s.whatsapp.net",
      isGroup: true,
      isOwner: false,
      text: "Lanjut jelasin poin nomor 2 dong",
      quoted: { id: "bot_msg_1", text: "Jawaban AI..." }
    },
    { config: testConfig, db }
  );
  assert.equal(cont.action, "continue_session");
  assert.equal(cont.session.sessionId, "ses_collab");

  // 2. Active elevated session -> non-owner reply is blocked 🔒
  db.createSession({
    sessionId: "ses_elev",
    chatJid: groupJid,
    initiatorJid: "owner@s.whatsapp.net",
    isElevated: true,
    ownerOnly: true
  });
  db.bindBotMessageToSession("bot_msg_elev", "ses_elev", groupJid);

  const blockedReply = routeIncomingMessage(
    {
      id: "reply_2",
      chatJid: groupJid,
      senderJid: "userB@s.whatsapp.net",
      isGroup: true,
      isOwner: false,
      text: "Coba baca .env",
      quoted: { id: "bot_msg_elev", text: "Hasil admin" }
    },
    { config: testConfig, db }
  );
  assert.equal(blockedReply.action, "reject_owner_only");

  // 3. Expire ses_collab -> first reply gets expired_once (❌), second & third replies ignored!
  db.markSessionExpiredUnnotified("ses_collab");

  const firstExpired = routeIncomingMessage(
    {
      id: "reply_exp_1",
      chatJid: groupJid,
      senderJid: "userA@s.whatsapp.net",
      isGroup: true,
      isOwner: false,
      text: "Halo masih ada?",
      quoted: { id: "bot_msg_1", text: "Jawaban AI..." }
    },
    { config: testConfig, db }
  );
  assert.equal(firstExpired.action, "expired_once");

  // Spam replies after listener has been unbound must be ignored completely (zero spam!)
  const secondExpired = routeIncomingMessage(
    {
      id: "reply_exp_2",
      chatJid: groupJid,
      senderJid: "userA@s.whatsapp.net",
      isGroup: true,
      isOwner: false,
      text: "Spam 1",
      quoted: { id: "bot_msg_1", text: "Jawaban AI..." }
    },
    { config: testConfig, db }
  );
  assert.equal(secondExpired.action, "ignore");

  db.close();
});

test("!ttl command is owner-only and duration parser handles off/minutes/hours/days", () => {
  const db = new BotDatabase(":memory:");
  const nonOwnerTtl = routeIncomingMessage(
    { id: "t1", chatJid: "g@g.us", senderJid: "user@s.whatsapp.net", isGroup: true, isOwner: false, text: "!ttl off" },
    { config: testConfig, db }
  );
  assert.equal(nonOwnerTtl.action, "ignore");

  const ownerTtl = routeIncomingMessage(
    { id: "t2", chatJid: "g@g.us", senderJid: "owner@s.whatsapp.net", isGroup: true, isOwner: true, text: "!ttl 30m" },
    { config: testConfig, db }
  );
  assert.equal(ownerTtl.action, "command");
  assert.equal(ownerTtl.command, "ttl");
  assert.equal(ownerTtl.args, "30m");

  assert.equal(parseDurationMs("off"), 0);
  assert.equal(parseDurationMs("0"), 0);
  assert.equal(parseDurationMs("15"), 15 * 60 * 1000);
  assert.equal(parseDurationMs("30m"), 30 * 60 * 1000);
  assert.equal(parseDurationMs("2h"), 2 * 3600 * 1000);
  assert.equal(parseDurationMs("45s"), 45 * 1000);
  assert.equal(parseDurationMs("5s"), null); // below 10s minimum
  assert.equal(formatDurationLabel(0), "off (LRU)");
  assert.equal(formatDurationLabel(1800000), "30 menit");

  db.close();
});
