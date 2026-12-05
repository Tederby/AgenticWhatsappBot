import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { evaluateGroupRoles } from "../src/gateway/actions.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";

test("evaluateGroupRoles strictly separates Bot Owner vs WhatsApp Group Admin", () => {
  const groupMetadata = {
    id: "123456@g.us",
    subject: "Grup Uji",
    participants: [
      { id: "628111@s.whatsapp.net", lid: "111@lid", admin: "superadmin" },
      { id: "628222@s.whatsapp.net", lid: "222@lid", admin: "admin" }, // Bot in dedicated mode
      { id: "628333@s.whatsapp.net", lid: "333@lid", admin: null },    // Bot Owner, NOT group admin!
      { id: "628444@s.whatsapp.net", lid: "444@lid", admin: "admin" }  // Another group admin
    ]
  };

  // Case 1: Dedicated mode where Bot is Admin, but Bot Owner (628333) is NOT group admin -> FALSE!
  const ownerNotAdmin = evaluateGroupRoles(groupMetadata, {
    senderIds: ["628333@s.whatsapp.net", "333@lid"],
    botIds: ["628222@s.whatsapp.net", "222@lid"]
  });
  assert.equal(ownerNotAdmin.senderIsGroupAdmin, false);
  assert.equal(ownerNotAdmin.senderRole, "member");
  assert.equal(ownerNotAdmin.botIsGroupAdmin, true);
  assert.deepEqual(ownerNotAdmin.superadminIds.sort(), ["111@lid", "628111@s.whatsapp.net"]);

  // Case 2: Group Admin (628444) in same group -> TRUE!
  const realGroupAdmin = evaluateGroupRoles(groupMetadata, {
    senderIds: ["444@lid"],
    botIds: ["628222@s.whatsapp.net"]
  });
  assert.equal(realGroupAdmin.senderIsGroupAdmin, true);
  assert.equal(realGroupAdmin.senderRole, "admin");
  assert.equal(realGroupAdmin.botIsGroupAdmin, true);

  // Case 3: Self mode where Bot == Owner (628222) and is admin -> TRUE!
  const selfAdmin = evaluateGroupRoles(groupMetadata, {
    senderIds: ["628222@s.whatsapp.net"],
    botIds: ["628222@s.whatsapp.net"]
  });
  assert.equal(selfAdmin.senderIsGroupAdmin, true);
  assert.equal(selfAdmin.botIsGroupAdmin, true);
});

test("BridgeServer enforces per-turn Group Admin RBAC (blocks non-admin Owner, blocks collaborative reply hijack) & native WA routes", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rbac-bridge-"));
  const cfg = loadConfig({}, tmpRoot);
  const sandboxDir = path.join(cfg.sessionsDir, "ses_rbac");
  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.mkdirSync(cfg.tempMediaDir, { recursive: true });
  const fakePp = path.join(cfg.tempMediaDir, "pp_test.jpg");
  fs.writeFileSync(fakePp, "fake-pp-jpg");

  const db = new BotDatabase(":memory:");
  const rpcCalls = [];

  // Mock group_roles based on senderJid
  const mockRolesBySender = {
    "owner_not_admin@s.whatsapp.net": {
      senderRole: "member",
      senderIsMember: true,
      senderIsGroupAdmin: false,
      botRole: "admin",
      botIsGroupAdmin: true,
      isAnnouncementOnly: false,
      isCommunityAnnounce: false,
      linkedParent: "community_parent@g.us",
      superadminIds: ["creator@s.whatsapp.net"]
    },
    "real_admin@s.whatsapp.net": {
      senderRole: "admin",
      senderIsMember: true,
      senderIsGroupAdmin: true,
      botRole: "admin",
      botIsGroupAdmin: true,
      isAnnouncementOnly: false,
      isCommunityAnnounce: false,
      linkedParent: "community_parent@g.us",
      superadminIds: ["creator@s.whatsapp.net"]
    },
    "admin_bot_not_admin@s.whatsapp.net": {
      senderRole: "admin",
      senderIsMember: true,
      senderIsGroupAdmin: true,
      botRole: "member",
      botIsGroupAdmin: false,
      isAnnouncementOnly: false,
      isCommunityAnnounce: false,
      superadminIds: ["creator@s.whatsapp.net"]
    },
    "regular_member@s.whatsapp.net": {
      senderRole: "member",
      senderIsMember: true,
      senderIsGroupAdmin: false,
      botRole: "admin",
      botIsGroupAdmin: true,
      isAnnouncementOnly: false,
      isCommunityAnnounce: false,
      linkedParent: "community_parent@g.us",
      superadminIds: ["creator@s.whatsapp.net"]
    },
    "member_in_announce@s.whatsapp.net": {
      senderRole: "member",
      senderIsMember: true,
      senderIsGroupAdmin: false,
      botRole: "admin",
      botIsGroupAdmin: true,
      isAnnouncementOnly: true,
      isCommunityAnnounce: false,
      superadminIds: ["creator@s.whatsapp.net"]
    }
  };

  const bridge = new BridgeServer({
    config: cfg,
    db,
    gatewayCall: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "group_roles") {
        return { ok: true, data: mockRolesBySender[params.senderJid] };
      }
      if (method === "get_profile_picture") {
        return {
          ok: true,
          data: {
            jid: "628111@s.whatsapp.net",
            hasProfilePicture: true,
            absolutePath: fakePp,
            filePath: path.relative(tmpRoot, fakePp)
          }
        };
      }
      return { ok: true, messageId: `wa_${rpcCalls.length}` };
    }
  });

  const port = await bridge.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = "tok_group_rbac";
  bridge.bindToken(token, {
    sessionId: "ses_rbac",
    chatJid: "group1@g.us",
    isOwner: true, // Even an elevated Owner session must respect Group Admin RBAC!
    isElevated: true,
    sandboxDir
  });

  const post = (endpoint, body) =>
    fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });

  try {
    // 1. Bot Owner who is NOT a group admin -> DENIED 403 on wa_group_admin & pin!
    //    (Group Status is open to all members by default, including Community sub-groups!)
    bridge.setTokenTurnSender("tok_group_rbac", { senderJid: "owner_not_admin@s.whatsapp.net", isOwner: true });
    assert.equal(
      (await post("/group-admin", { groupJid: "group1@g.us", action: "remove", participants: ["628999"] })).status,
      403
    );
    assert.equal(
      (await post("/group-admin", { groupJid: "group1@g.us", action: "list_join_requests" })).status,
      403
    );
    assert.equal(
      (await post("/pin-message", { to: "group1@g.us", messageId: "m1" })).status,
      403
    );
    assert.equal(
      (await post("/send-group-status", { to: "group1@g.us", text: "Story dari member/owner di sub-grup komunitas" })).status,
      200
    );

    // 2. Regular member in Community sub-group -> ALLOWED 200 on /send-group-status, then cooldown 429 on immediate spam!
    bridge.setTokenTurnSender(token, { senderJid: "regular_member@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/send-group-status", { to: "group1@g.us", text: "Story member biasa" })).status,
      200
    );
    assert.equal(
      (await post("/send-group-status", { to: "group1@g.us", text: "Spam story langsung" })).status,
      429
    );

    // 2b. Announcement-only group blocks regular member from posting story -> 403
    bridge.setTokenTurnSender(token, { senderJid: "member_in_announce@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/send-group-status", { to: "group1@g.us", text: "Story di grup announcement" })).status,
      403
    );

    // 2c. When chat policy is switched to 'admins' or 'disabled', non-admin is blocked -> 403
    db.upsertChatSettings("group1@g.us", { groupStatusPolicy: "admins" });
    bridge.setTokenTurnSender(token, { senderJid: "owner_not_admin@s.whatsapp.net", isOwner: true });
    assert.equal(
      (await post("/send-group-status", { to: "group1@g.us", text: "Blocked by admins policy" })).status,
      403
    );
    db.upsertChatSettings("group1@g.us", { groupStatusPolicy: "members" });

    // 2d. Cross-group status: non-owner (even Group Admin of group1) -> DENIED 403!
    bridge.setTokenTurnSender(token, { senderJid: "real_admin@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/send-group-status", { to: "group2@g.us", text: "Cross group story by non-owner" })).status,
      403
    );

    // 2e. Cross-group status: verified Owner on elevated session -> ALLOWED 200 (when policy & roles permit)!
    bridge.setTokenTurnSender(token, { senderJid: "real_admin@s.whatsapp.net", isOwner: true });
    assert.equal(
      (await post("/send-group-status", { to: "group2@g.us", text: "Cross group story by Owner" })).status,
      200
    );

    // 3. Real Group Admin (Turn 1) -> ALLOWED 200 on wa_group_admin (incl. join requests), group status, and pin!
    bridge.setTokenTurnSender(token, { senderJid: "real_admin@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/group-admin", { groupJid: "group1@g.us", action: "update_subject", subject: "Judul Baru" })).status,
      200
    );
    assert.equal(
      (await post("/group-admin", { groupJid: "group1@g.us", action: "list_join_requests" })).status,
      200
    );
    assert.equal(
      (await post("/send-group-status", { to: "group1@g.us", text: "Pengumuman resmi grup!" })).status,
      200
    );
    assert.equal(
      (await post("/pin-message", { to: "group1@g.us", messageId: "m1", durationSeconds: 86400 })).status,
      200
    );

    // 3. Cross-group moderation attempt by Admin of group1 targeting group2 -> DENIED 403!
    assert.equal(
      (await post("/group-admin", { groupJid: "group2@g.us", action: "update_subject", subject: "Hack" })).status,
      403
    );

    // 4. Collaborative thread hijack: Regular member replies on Turn 2 of same session -> DENIED 403!
    bridge.setTokenTurnSender(token, { senderJid: "regular_member@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/group-admin", { groupJid: "group1@g.us", action: "remove", participants: ["628999"] })).status,
      403
    );

    // 5. Real Group Admin, but Bot is NOT admin -> DENIED 403!
    bridge.setTokenTurnSender(token, { senderJid: "admin_bot_not_admin@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/group-admin", { groupJid: "group1@g.us", action: "remove", participants: ["628999"] })).status,
      403
    );

    // 6. Native WA tools (event, location, contact, profile picture staging) work cleanly for regular members!
    bridge.setTokenTurnSender(token, { senderJid: "regular_member@s.whatsapp.net", isOwner: false });
    assert.equal(
      (await post("/send-event", { to: "group1@g.us", name: "Mabar", startDate: "2026-11-27T20:00:00+07:00" })).status,
      200
    );
    assert.equal(
      (await post("/send-location", { to: "group1@g.us", latitude: -6.175, longitude: 106.827, name: "Monas" })).status,
      200
    );
    assert.equal(
      (await post("/send-contact", { to: "group1@g.us", fullName: "Darurat", phone: "628123456789" })).status,
      200
    );
    const ppRes = await post("/get-profile-picture", { target: "628111" });
    assert.equal(ppRes.status, 200);
    const ppJson = await ppRes.json();
    assert.equal(ppJson.data.relativeSandboxPath, "inbox/pp_test.jpg");
    assert.equal(fs.existsSync(ppJson.data.filePath), true);
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
