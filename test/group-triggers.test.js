import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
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

test("renderGroupTriggerMessage formats placeholders and deduplicates mentions", () => {
  const { text, mentions } = renderGroupTriggerMessage({
    template: "Selamat datang {mention} di *{group}* ({action})!",
    groupName: "Mabar Santai",
    action: "add",
    participants: [
      { jid: "628111111111@s.whatsapp.net" },
      { jid: "628222222222@s.whatsapp.net" },
      { jid: "628111111111@s.whatsapp.net" }
    ]
  });

  assert.equal(
    text,
    "Selamat datang @628111111111 @628222222222 di *Mabar Santai* (masuk)!"
  );
  assert.deepEqual(mentions, [
    "628111111111@s.whatsapp.net",
    "628222222222@s.whatsapp.net"
  ]);
});

test("handleGroupParticipantsUpdate dispatches welcome/goodbye, skips bot self-remove and muted chats", async () => {
  const db = new BotDatabase(":memory:");
  const groupJid = "group1@g.us";
  const sent = [];

  const gatewayCall = async (method, params) => {
    if (method === "group_info") {
      return { subject: "Grup Test" };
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
      participants: [{ jid: "62812345@s.whatsapp.net" }]
    },
    { db, gatewayCall, getBotIdentities: () => ["62899999@s.whatsapp.net"] }
  );
  assert.equal(resAdd.dispatched, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "Welcome @62812345 ke Grup Test!");
  assert.deepEqual(sent[0].mentions, ["62812345@s.whatsapp.net"]);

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
});

test("handleTriggerCommand enforces Group Admin/Owner RBAC and routes !trigger", async () => {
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
  const gatewayCall = async (method) => {
    if (method === "group_info") {
      return {
        participants: [
          { id: "628111@s.whatsapp.net", admin: null },
          { id: "628222@s.whatsapp.net", admin: "admin" }
        ]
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
});
