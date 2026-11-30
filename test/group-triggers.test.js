import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { JidResolver } from "../src/gateway/jid-resolver.js";
import { createGatewayActions, resolveMentionsList } from "../src/gateway/actions.js";
import { routeIncomingMessage } from "../src/agent-daemon/router.js";
import {
  renderGroupTriggerMessage,
  handleGroupParticipantsUpdate,
  handleTriggerCommand
} from "../src/agent-daemon/group-triggers.js";

test("BotDatabase group_triggers CRUD preserves fields across partial updates", () => {
  const db = new BotDatabase(":memory:");
  const groupJid = "123456@g.us";

  assert.equal(db.getGroupTrigger(groupJid), null);

  const created = db.setGroupTrigger(groupJid, {
    welcomeEnabled: true,
    welcomeTemplate: "Halo {mention} di {group}!",
    updatedBy: "owner@s.whatsapp.net"
  });
  assert.equal(created.welcomeEnabled, true);
  assert.equal(created.welcomeTemplate, "Halo {mention} di {group}!");
  assert.equal(created.goodbyeEnabled, false);
  assert.equal(created.goodbyeTemplate, "");

  const updated = db.setGroupTrigger(groupJid, {
    goodbyeEnabled: true,
    goodbyeTemplate: "Dadah {mention}!",
    updatedBy: "admin@s.whatsapp.net"
  });
  assert.equal(updated.welcomeEnabled, true);
  assert.equal(updated.welcomeTemplate, "Halo {mention} di {group}!");
  assert.equal(updated.goodbyeEnabled, true);
  assert.equal(updated.goodbyeTemplate, "Dadah {mention}!");

  assert.equal(db.deleteGroupTrigger(groupJid), true);
  assert.equal(db.getGroupTrigger(groupJid), null);
});

test("renderGroupTriggerMessage formats placeholders, handles $ in groupName, strips device suffix and deduplicates mentions", () => {
  const { text, mentions } = renderGroupTriggerMessage({
    template: "Selamat datang {mention} di *{group}* ({action})!",
    groupName: "Mabar $& Santai $$100",
    action: "add",
    participants: [
      { jid: "628111111111:2@s.whatsapp.net" },
      { jid: "62881010345744@s.whatsapp.net" },
      { jid: "628111111111@s.whatsapp.net" }
    ]
  });

  assert.equal(
    text,
    "Selamat datang @628111111111 @62881010345744 di *Mabar $& Santai $$100* (masuk)!"
  );
  assert.deepEqual(mentions, [
    "628111111111@s.whatsapp.net",
    "62881010345744@s.whatsapp.net"
  ]);
});

test("resolveMentionsList prevents @Unknown User by honoring explicit JIDs and resolver for 14-digit PNs & 12-13 digit LIDs", async () => {
  // 14-digit Indonesian phone numbers MUST NOT get a fabricated @lid appended
  assert.deepEqual(
    resolveMentionsList("Welcome @62881010345744!!", ["62881010345744@s.whatsapp.net"]),
    ["62881010345744@s.whatsapp.net"]
  );
  assert.deepEqual(
    resolveMentionsList("Welcome @62856091178819!!", ["62856091178819@s.whatsapp.net"]),
    ["62856091178819@s.whatsapp.net"]
  );

  // 12-13 digit LIDs MUST NOT get a fabricated @s.whatsapp.net appended
  assert.deepEqual(
    resolveMentionsList("Welcome @6713788895365!!", ["6713788895365@lid"]),
    ["6713788895365@lid"]
  );
  assert.deepEqual(
    resolveMentionsList("Welcome @123456789012!!", ["123456789012@lid"]),
    ["123456789012@lid"]
  );

  // Text-only mentions backed by JidResolver (no explicit mentions array)
  const db = new BotDatabase(":memory:");
  const resolver = new JidResolver({ db });
  resolver.learnPair("62881010345744@s.whatsapp.net", "60761221161093@lid");
  resolver.learnPair("6285609117881@s.whatsapp.net", "6713788895365@lid");

  assert.deepEqual(
    resolveMentionsList("Halo @62881010345744 dan @6713788895365!", [], resolver),
    ["62881010345744@s.whatsapp.net", "6713788895365@lid"]
  );

  // End-to-end gateway send_message verification
  const sentPayloads = [];
  const fakeSock = {
    user: { id: "628111111111@s.whatsapp.net" },
    sendMessage: async (to, content) => {
      sentPayloads.push({ to, content });
      return { key: { remoteJid: to, fromMe: true, id: "MSG_1" }, message: { conversation: content.text } };
    }
  };
  const handleRpc = createGatewayActions({
    getSock: () => fakeSock,
    getState: () => ({ state: "connected" }),
    db,
    resolver,
    presenceManager: { acquire() {}, release() {} },
    config: { rootDir: "/tmp" },
    messageStore: new Map(),
    recordSentMessageId() {},
    recordMessage() {}
  });

  await handleRpc("send_message", {
    to: "group1@g.us",
    text: "Welcome @62881010345744!!",
    mentions: ["62881010345744@s.whatsapp.net"]
  });
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0].content.mentions, ["62881010345744@s.whatsapp.net"]);
  db.close();
});

test("handleGroupParticipantsUpdate dispatches welcome/goodbye with real group_info contract, skips bot self-add/remove and muted chats", async () => {
  const db = new BotDatabase(":memory:");
  const groupJid = "group1@g.us";
  const sent = [];

  const gatewayCall = async (method, params) => {
    if (method === "group_info") {
      assert.equal(params.groupJid, groupJid, "group_info must receive groupJid param");
      return { ok: true, data: { subject: "Grup Test" } };
    }
    if (method === "send_message") {
      sent.push(params);
      return { ok: true };
    }
    return {};
  };

  db.setGroupTrigger(groupJid, {
    welcomeEnabled: true,
    welcomeTemplate: "Welcome {mention} ke {group}!",
    goodbyeEnabled: true,
    goodbyeTemplate: "Bye {mention}!"
  });

  const resAdd = await handleGroupParticipantsUpdate(
    {
      groupJid,
      action: "add",
      participants: [{ jid: "62881010345744@s.whatsapp.net", pn: "62881010345744@s.whatsapp.net", lid: "60761221161093@lid" }]
    },
    { db, gatewayCall, getBotIdentities: () => ["62899999@s.whatsapp.net"] }
  );
  assert.equal(resAdd.dispatched, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "Welcome @62881010345744 ke Grup Test!");
  assert.deepEqual(sent[0].mentions, ["62881010345744@s.whatsapp.net"]);

  // Bot itself added -> should not welcome itself
  const resBotAdd = await handleGroupParticipantsUpdate(
    {
      groupJid,
      action: "add",
      participants: [{ jid: "62899999:1@s.whatsapp.net" }]
    },
    { db, gatewayCall, getBotIdentities: () => ["62899999@s.whatsapp.net"] }
  );
  assert.equal(resBotAdd.dispatched, false);
  assert.equal(resBotAdd.reason, "no_eligible_participants");
  assert.equal(sent.length, 1);

  // Bot itself removed -> should not attempt send_message
  const resBotRemove = await handleGroupParticipantsUpdate(
    {
      groupJid,
      action: "remove",
      participants: [{ jid: "62899999:1@s.whatsapp.net" }]
    },
    { db, gatewayCall, getBotIdentities: () => ["62899999@s.whatsapp.net"] }
  );
  assert.equal(resBotRemove.dispatched, false);
  assert.equal(resBotRemove.reason, "no_eligible_participants");
  assert.equal(sent.length, 1);

  // Regular member removed -> sends goodbye
  const resMemberRemove = await handleGroupParticipantsUpdate(
    {
      groupJid,
      action: "remove",
      participants: [{ jid: "62812345@s.whatsapp.net" }]
    },
    { db, gatewayCall, getBotIdentities: () => ["62899999@s.whatsapp.net"] }
  );
  assert.equal(resMemberRemove.dispatched, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, "Bye @62812345!");

  // Muted chat -> skipped
  db.upsertChatSettings(groupJid, { muted: true });
  const resMuted = await handleGroupParticipantsUpdate(
    {
      groupJid,
      action: "add",
      participants: [{ jid: "62877777@s.whatsapp.net" }]
    },
    { db, gatewayCall, getBotIdentities: () => ["62899999@s.whatsapp.net"] }
  );
  assert.equal(resMuted.dispatched, false);
  assert.equal(resMuted.reason, "chat_muted");
  db.close();
});

test("handleTriggerCommand enforces Group Admin/Owner RBAC via group_roles, ignores blocked users, and routes !trigger", async () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig();
  const groupJid = "group2@g.us";

  const route = routeIncomingMessage(
    {
      chatJid: groupJid,
      senderJid: "628111@s.whatsapp.net",
      isGroup: true,
      isOwner: false,
      text: "!trigger welcome Halo {mention}!"
    },
    { config: cfg, db }
  );
  assert.equal(route.action, "command");
  assert.equal(route.command, "trigger");

  const replies = [];
  const reply = async (t) => replies.push(t);
  const gatewayCall = async (method, params) => {
    if (method === "group_roles") {
      assert.equal(params.groupJid, groupJid, "group_roles must receive groupJid param");
      return {
        ok: true,
        data: {
          senderIsGroupAdmin: params.senderJid === "628222@s.whatsapp.net"
        }
      };
    }
    return {};
  };

  // Non-admin rejected
  await handleTriggerCommand({
    args: "welcome Halo {mention}!",
    prefix: "!",
    msg: { chatJid: groupJid, senderJid: "628111@s.whatsapp.net", isGroup: true, isOwner: false },
    db,
    gatewayCall,
    reply
  });
  assert.match(replies[0], /Hanya Admin Grup/);
  assert.equal(db.getGroupTrigger(groupJid), null);

  // Blocked user silently ignored (no reply)
  db.blockUser("628333@s.whatsapp.net", "spam");
  await handleTriggerCommand({
    args: "status",
    prefix: "!",
    msg: { chatJid: groupJid, senderJid: "628333@s.whatsapp.net", isGroup: true, isOwner: false },
    db,
    gatewayCall,
    reply
  });
  assert.equal(replies.length, 1);

  // Group Admin allowed
  await handleTriggerCommand({
    args: "welcome Halo {mention}!",
    prefix: "!",
    msg: { chatJid: groupJid, senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false },
    db,
    gatewayCall,
    reply
  });
  assert.match(replies[1], /disimpan & diaktifkan/);
  assert.equal(db.getGroupTrigger(groupJid)?.welcomeTemplate, "Halo {mention}!");
  db.close();
});
