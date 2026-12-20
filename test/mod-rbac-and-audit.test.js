import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import {
  computeEffectiveTier,
  extractChatFlag,
  resolveExplicitOrCurrentChat,
  resolveSenderRole
} from "../src/shared/rbac.js";
import { routeIncomingMessage } from "../src/agent-daemon/router.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";
import { evaluateToolPolicy } from "../src/agent-daemon/sandbox-guard-hook.js";
import { buildScrubbedWorkerEnv } from "../src/agent-daemon/agy-pool.js";
import { MessageScheduler } from "../src/agent-daemon/scheduler.js";
import { OwnerAlertNotifier } from "../src/agent-daemon/owner-alerts.js";
import { SessionManager } from "../src/agent-daemon/session-manager.js";
import { handleTriggerCommand } from "../src/agent-daemon/group-triggers.js";
import { createGatewayActions } from "../src/gateway/actions.js";

test("RBAC Mod Bot routing: !eai allowed as mod_shared, !admin/!sudo/!sadmin/--elevated DENIED, and blocked/muted enforced", () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({
    OWNER_JIDS: "628111@s.whatsapp.net",
    COMMAND_PREFIXES: "!,.,/",
    AI_TRIGGER_WORDS: "agent,ai",
    ADMIN_TRIGGER_WORDS: "admin",
    SHARED_ADMIN_TRIGGER_WORDS: "eai,eagent,sadmin,sudo",
    MOD_TRIGGER_WORDS: "eai,eagent"
  });

  db.upsertLidPair("777000@lid", "628222@s.whatsapp.net");
  db.upsertBotRole({
    userJid: "628222@s.whatsapp.net",
    role: "mod",
    scopeType: "chats",
    allowedChats: ["groupA@g.us"],
    addedBy: "628111@s.whatsapp.net"
  });

  // Mod recognized via LID equivalence!
  const modRole = resolveSenderRole({ senderJid: "777000@lid" }, { config: cfg, db });
  assert.equal(modRole.role, "mod");
  assert.equal(modRole.isMod, true);
  assert.equal(modRole.scopeType, "chats");

  // 1. Mod CAN start !eai and !eagent inside allowed group -> mod_shared
  for (const txt of ["!eai bantu cek", ".eagent bantu moderasi"]) {
    const r = routeIncomingMessage(
      { id: "m1", chatJid: "groupA@g.us", senderJid: "777000@lid", isGroup: true, isOwner: false, text: txt },
      { config: cfg, db }
    );
    assert.equal(r.action, "start_session");
    assert.equal(r.sessionTier, "mod_shared");
    assert.equal(r.ownerOnly, false);
  }

  // 2. Mod CANNOT start !eai outside their assigned chat scope -> reject_owner_only
  const outScope = routeIncomingMessage(
    { id: "m2", chatJid: "groupB@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: "!eai coba" },
    { config: cfg, db }
  );
  assert.equal(outScope.action, "reject_owner_only");
  assert.equal(outScope.reason, "mod_out_of_scope");

  // 3. Mod CANNOT use !admin, !sadmin, !sudo, or !agent --elevated anywhere -> reject_owner_only
  for (const deniedTxt of ["!admin cek dapur", "!sadmin hack", "!sudo ls", "!agent --elevated hack"]) {
    const r = routeIncomingMessage(
      { id: "m3", chatJid: "groupA@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: deniedTxt },
      { config: cfg, db }
    );
    assert.equal(r.action, "reject_owner_only", `Expected Mod denied for ${deniedTxt}`);
  }

  // 4. Mod built-in commands: allowed for mute/blockuser/chats/status/audit; DENIED for model/ttl/access/flush/mod/alerts
  for (const okCmd of ["!mute", "!unmute", "!blockuser 628999", "!chats", "!groups", "!status", "!audit"]) {
    const r = routeIncomingMessage(
      { id: "m4", chatJid: "groupA@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: okCmd },
      { config: cfg, db }
    );
    assert.equal(r.action, "command", `Expected Mod allowed command: ${okCmd}`);
  }
  for (const ownerCmd of ["!model low", "!ttl 30m", "!access whitelist", "!flush", "!mod list", "!alerts off"]) {
    const r = routeIncomingMessage(
      { id: "m5", chatJid: "groupA@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: ownerCmd },
      { config: cfg, db }
    );
    assert.equal(r.action, "ignore", `Expected Owner-only command ignored for Mod: ${ownerCmd}`);
  }

  // 5. Cross-chat reply to bound session is IGNORED (CRIT-03 fix)
  db.createSession({
    sessionId: "ses_dm_owner",
    chatJid: "628111@s.whatsapp.net",
    initiatorJid: "628111@s.whatsapp.net",
    isOwnerInitiator: true,
    isElevated: true,
    ownerOnly: false,
    sessionTier: "owner_shared"
  });
  db.bindBotMessageToSession("msg_broadcast_1", "ses_dm_owner", "628111@s.whatsapp.net");
  const hijackAttempt = routeIncomingMessage(
    {
      id: "r_hijack",
      chatJid: "groupA@g.us",
      senderJid: "628999@s.whatsapp.net",
      isGroup: true,
      isOwner: false,
      text: "hijack session",
      quoted: { id: "msg_broadcast_1" }
    },
    { config: cfg, db }
  );
  assert.equal(hijackAttempt.action, "ignore");
  assert.equal(hijackAttempt.reason, "cross_chat_session_mismatch");

  // 6. Blocked user via LID cannot bypass via PN on built-in commands like !help or !memory (MED-02 + MED-03)
  db.upsertLidPair("888000@lid", "628333@s.whatsapp.net");
  db.blockUser("888000@lid", "spam");
  const blockedHelp = routeIncomingMessage(
    { id: "m6", chatJid: "groupA@g.us", senderJid: "628333@s.whatsapp.net", isGroup: true, isOwner: false, text: "!help" },
    { config: cfg, db }
  );
  assert.equal(blockedHelp.action, "ignore");
  assert.equal(blockedHelp.reason, "user_blocked");

  // 7. Chat flag & target validation stops `!mute berisik` corruption (HIGH-02)
  assert.equal(resolveExplicitOrCurrentChat("berisik", "groupA@g.us").invalidArg, "berisik");
  assert.equal(resolveExplicitOrCurrentChat("groupB@g.us", "groupA@g.us").targetChatJid, "groupb@g.us");
  assert.equal(extractChatFlag("--chat groupB@g.us list").targetChatJid, "groupb@g.us");
  assert.equal(extractChatFlag("--chat groupB@g.us list").restArgs, "list");
  assert.equal(extractChatFlag("--chat notajid list").invalidChatArg, "notajid");

  db.close();
});

test("Deterministic PreToolUse Hook blocks Bot Kitchen for Mod & User, allows outside RO, and locks down non-owner turns in owner_shared (!eai)", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hook-rbac-"));
  const botRoot = path.join(tmpRoot, "AgenticWhatsappBot");
  const sandboxDir = path.join(botRoot, "sandbox", "sessions", "ses_mod1");
  const outsideDir = path.join(tmpRoot, "public_notes");

  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.mkdirSync(path.join(botRoot, "src", "agent-daemon"), { recursive: true });
  fs.mkdirSync(path.join(botRoot, ".agents", "rules"), { recursive: true });
  fs.mkdirSync(path.join(botRoot, "data"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(botRoot, "src", "agent-daemon", "router.js"), "// kitchen");
  fs.writeFileSync(path.join(botRoot, ".agents", "hooks.json"), "{}");
  fs.writeFileSync(path.join(botRoot, "AGENTS.md"), "# agents");
  fs.writeFileSync(path.join(botRoot, "package.json"), "{}");
  fs.writeFileSync(path.join(botRoot, ".env"), "SECRET=1");
  fs.writeFileSync(path.join(outsideDir, "readme.txt"), "hello outside world");

  const modEnv = {
    AGY_SESSION_MODE: "mod_elevated",
    AGY_SANDBOX_DIR: sandboxDir,
    AGY_BOT_ROOT: botRoot,
    AGY_RO_MODE: "broad",
    HOME: "/root"
  };

  try {
    // 1. Mod Bot CAN read files outside sandbox (non-kitchen, non-secret)!
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxDir, toolCall: { name: "read_file", args: { Path: path.join(outsideDir, "readme.txt") } } },
        modEnv
      ).decision,
      "allow"
    );

    // 2. Mod Bot CAN write inside own sandboxDir
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxDir, toolCall: { name: "write_file", args: { Path: path.join(sandboxDir, "report.txt") } } },
        modEnv
      ).decision,
      "allow"
    );

    // 3. Mod Bot is 100% DENIED from reading or writing ANY Bot Kitchen / secret path!
    for (const kitchenPath of [
      path.join(botRoot, "src", "agent-daemon", "router.js"),
      path.join(botRoot, ".agents", "hooks.json"),
      path.join(botRoot, "AGENTS.md"),
      path.join(botRoot, "package.json"),
      path.join(botRoot, ".env"),
      path.join(botRoot, "data", "bot.db"),
      botRoot
    ]) {
      assert.equal(
        evaluateToolPolicy(
          { cwd: sandboxDir, toolCall: { name: "read_file", args: { Path: kitchenPath } } },
          modEnv
        ).decision,
        "deny",
        `Expected Mod read DENY on ${kitchenPath}`
      );
      assert.equal(
        evaluateToolPolicy(
          { cwd: sandboxDir, toolCall: { name: "edit_file", args: { Path: kitchenPath } } },
          modEnv
        ).decision,
        "deny",
        `Expected Mod write DENY on ${kitchenPath}`
      );
    }

    // 4. Mod Bot shell commands targeting kitchen/admin are DENIED
    for (const cmd of [
      `cat ${path.join(botRoot, "src", "agent-daemon", "router.js")}`,
      "cat ../../src/agent-daemon/router.js",
      "pm2 restart agent-daemon",
      "git commit -m hack",
      "node -e 'console.log(process.env)'"
    ]) {
      assert.equal(
        evaluateToolPolicy({ cwd: sandboxDir, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, modEnv)
          .decision,
        "deny",
        `Expected Mod shell DENY on: ${cmd}`
      );
    }

    // 5. CRIT-01 FIX: Owner Shared (!eai) session with livePolicy per-turn!
    //    - When turn is [User] -> SHELL & WRITE are 100% DENIED deterministically!
    const ownerSharedUserPolicy = {
      sessionTier: "owner_shared",
      effectiveTier: "sandboxed",
      sandboxDir,
      botRoot,
      denyBotKitchen: true,
      allowShell: false
    };
    assert.equal(
      evaluateToolPolicy(
        { cwd: botRoot, toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } },
        { AGY_SESSION_MODE: "elevated", AGY_SESSION_TOKEN: "tok" },
        ownerSharedUserPolicy
      ).decision,
      "deny"
    );
    assert.equal(
      evaluateToolPolicy(
        { cwd: botRoot, toolCall: { name: "write_file", args: { Path: path.join(sandboxDir, "x.txt") } } },
        { AGY_SESSION_MODE: "elevated", AGY_SESSION_TOKEN: "tok" },
        ownerSharedUserPolicy
      ).decision,
      "deny"
    );

    //    - When turn is [Owner Bot] -> ALLOW full access!
    const ownerSharedOwnerPolicy = {
      sessionTier: "owner_shared",
      effectiveTier: "owner",
      sandboxDir,
      botRoot,
      denyBotKitchen: false,
      allowShell: true
    };
    assert.equal(
      evaluateToolPolicy(
        { cwd: botRoot, toolCall: { name: "edit_file", args: { Path: path.join(botRoot, "src/agent-daemon/router.js") } } },
        { AGY_SESSION_MODE: "elevated", AGY_SESSION_TOKEN: "tok" },
        ownerSharedOwnerPolicy
      ).decision,
      "allow"
    );

    // 6. Env scrubbing removes secrets from non-owner workers (CRIT-02)
    const scrubbed = buildScrubbedWorkerEnv(
      {
        PATH: "/usr/bin",
        HOME: "/root",
        IPC_SHARED_SECRET: "super-secret",
        TELEGRAM_BOT_TOKEN: "tg-secret",
        OWNER_JIDS: "628111@s.whatsapp.net",
        CUSTOM_API_KEY: "api-secret"
      },
      { AGY_SESSION_MODE: "mod_elevated" }
    );
    assert.equal(scrubbed.PATH, "/usr/bin");
    assert.equal(scrubbed.AGY_SESSION_MODE, "mod_elevated");
    assert.equal(scrubbed.IPC_SHARED_SECRET, undefined);
    assert.equal(scrubbed.TELEGRAM_BOT_TOKEN, undefined);
    assert.equal(scrubbed.OWNER_JIDS, undefined);
    assert.equal(scrubbed.CUSTOM_API_KEY, undefined);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("BridgeServer enforces per-turn CRIT-01 downgrade, Chat Discovery, Mod Control Plane, Owner DM privacy, fromMe delete, and Audit/Alerts", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rbac-"));
  const cfg = loadConfig(
    {
      OWNER_JIDS: "628111@s.whatsapp.net",
      OWNER_ALERTS_ENABLED: "true",
      OWNER_ALERT_THROTTLE_MS: "1000"
    },
    tmpRoot
  );
  const sandboxDir = path.join(cfg.sessionsDir, "ses_shared");
  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.mkdirSync(cfg.tempMediaDir, { recursive: true });
  const rawTempLeak = path.join(cfg.tempMediaDir, "other_group_secret.jpg");
  fs.writeFileSync(rawTempLeak, "secret-image");

  const db = new BotDatabase(":memory:");
  db.upsertChat({ chatJid: "628111@s.whatsapp.net", isGroup: false, name: "Owner DM", lastMessageAt: Date.now() });
  db.upsertChat({ chatJid: "groupA@g.us", isGroup: true, name: "Grup Alpha", participantCount: 12, botIsAdmin: true, lastMessageAt: Date.now() });
  db.upsertChat({ chatJid: "groupB@g.us", isGroup: true, name: "Grup Beta", participantCount: 8, botIsAdmin: false, lastMessageAt: Date.now() });

  db.upsertBotRole({
    userJid: "628222@s.whatsapp.net",
    role: "mod",
    scopeType: "chats",
    allowedChats: ["groupA@g.us"],
    addedBy: "628111@s.whatsapp.net"
  });

  db.insertMessage({
    id: "member_msg_1",
    chatJid: "groupA@g.us",
    senderJid: "628999@s.whatsapp.net",
    fromMe: false,
    text: "Pesan anggota",
    timestamp: Date.now()
  });
  db.insertMessage({
    id: "bot_msg_1",
    chatJid: "groupA@g.us",
    senderJid: "bot@s.whatsapp.net",
    fromMe: true,
    text: "Pesan bot",
    timestamp: Date.now()
  });

  const gatewayCalls = [];
  const gatewayCall = async (method, params) => {
    gatewayCalls.push({ method, params });
    if (method === "group_roles") {
      return {
        ok: true,
        data: {
          senderIsGroupAdmin: params.senderJid === "628111@s.whatsapp.net",
          botIsGroupAdmin: true,
          senderIsMember: true
        }
      };
    }
    return { ok: true, messageId: `out_${gatewayCalls.length}` };
  };

  const alerts = new OwnerAlertNotifier({ config: cfg, db, gatewayCall });
  const fakeSessionManager = {
    sessions: new Map([
      ["ses_user", { sessionId: "ses_user", chatJid: "groupA@g.us", sessionTier: "sandboxed", isElevated: false, ownerOnly: false }],
      ["ses_owner", { sessionId: "ses_owner", chatJid: "groupA@g.us", sessionTier: "owner_admin", isElevated: true, ownerOnly: true }]
    ]),
    listRuntimeSessions() {
      return [...this.sessions.values()];
    },
    async cancelOrEndSession({ sessionId }) {
      return this.sessions.delete(sessionId) ? 1 : 0;
    },
    refreshAllTtlTimers() {}
  };

  const bridge = new BridgeServer({
    config: cfg,
    db,
    gatewayCall,
    getDaemonStatus: () => ({ daemon: { status: "ACTIVE" }, gateway: { state: "connected" }, database: db.getStats() }),
    getSessionManager: () => fakeSessionManager,
    ownerAlerts: alerts
  });

  const port = await bridge.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const req = (token, url, method = "POST", body = {}) =>
    fetch(`${baseUrl}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {})
    });

  try {
    // Bind an Owner Shared (!eai) session on groupA@g.us
    bridge.bindToken("tok_shared", {
      sessionId: "ses_shared",
      chatJid: "groupA@g.us",
      isOwner: true,
      isElevated: true,
      ownerOnly: false,
      sessionTier: "owner_shared",
      sandboxDir
    });

    // 1. CRIT-01: Non-owner [User] turn inside Owner's !eai session -> downgraded to sandboxed!
    bridge.setTokenTurnSender("tok_shared", { senderJid: "628999@s.whatsapp.net", senderName: "Mallory", isOwner: false });
    const policyUser = await (await req("tok_shared", "/internal/turn-policy", "GET")).json();
    assert.equal(policyUser.effectiveTier, "sandboxed");
    assert.equal(policyUser.allowShell, false);
    assert.equal((await req("tok_shared", "/send-message", "POST", { to: "groupB@g.us", text: "pwn" })).status, 403);
    assert.equal((await req("tok_shared", "/status", "GET")).status, 403);
    assert.equal((await req("tok_shared", "/list-chats", "POST", {})).status, 403);

    // HIGH-03: User CANNOT delete another member's message via wa_delete_message!
    assert.equal(
      (await req("tok_shared", "/delete-message", "POST", { to: "groupA@g.us", messageId: "member_msg_1" })).status,
      403
    );
    // Bot's own message CAN be deleted
    assert.equal(
      (await req("tok_shared", "/delete-message", "POST", { to: "groupA@g.us", messageId: "bot_msg_1" })).status,
      200
    );

    // HIGH-05: Sandboxed turn CANNOT send raw file from temp/media/!
    assert.equal(
      (await req("tok_shared", "/send-media", "POST", { to: "groupA@g.us", filePath: rawTempLeak })).status,
      403
    );

    // 2. Mod Bot turn: sees ONLY allowedChats (groupA), Owner DM is HIDDEN, cannot touch groupB or Owner settings/roles/sessions!
    bridge.bindToken("tok_mod", {
      sessionId: "ses_mod",
      chatJid: "groupA@g.us",
      isOwner: false,
      isElevated: true,
      ownerOnly: false,
      sessionTier: "mod_shared",
      sandboxDir
    });
    bridge.setTokenTurnSender("tok_mod", { senderJid: "628222@s.whatsapp.net", senderName: "ModBudi", isOwner: false });

    const policyMod = await (await req("tok_mod", "/internal/turn-policy", "GET")).json();
    assert.equal(policyMod.effectiveTier, "mod");
    assert.equal(policyMod.denyBotKitchen, true);

    const modChats = await (await req("tok_mod", "/list-chats", "POST", {})).json();
    assert.equal(modChats.count, 1);
    assert.equal(modChats.chats[0].chatJid, "groupa@g.us");

    // Mod cannot mute Owner DM or out-of-scope groupB, CAN mute groupA
    assert.equal((await req("tok_mod", "/admin-settings", "POST", { action: "mute", chatJid: "628111@s.whatsapp.net" })).status, 403);
    assert.equal((await req("tok_mod", "/admin-settings", "POST", { action: "mute", chatJid: "groupB@g.us" })).status, 403);
    assert.equal((await req("tok_mod", "/admin-settings", "POST", { action: "mute", chatJid: "groupA@g.us" })).status, 200);

    // Mod cannot block Owner, CAN block regular user
    assert.equal((await req("tok_mod", "/admin-settings", "POST", { action: "blockuser", userJid: "628111@s.whatsapp.net" })).status, 403);
    assert.equal((await req("tok_mod", "/admin-settings", "POST", { action: "blockuser", userJid: "628999@s.whatsapp.net" })).status, 200);

    // Mod cannot change Owner-only settings or roles or kill Owner sessions
    assert.equal((await req("tok_mod", "/admin-settings", "POST", { action: "set_model", chatJid: "groupA@g.us", model: "low" })).status, 403);
    assert.equal((await req("tok_mod", "/admin-roles", "POST", { action: "list" })).status, 403);
    assert.equal((await req("tok_mod", "/admin-sessions", "POST", { action: "end", sessionId: "ses_owner" })).status, 403);
    assert.equal((await req("tok_mod", "/admin-sessions", "POST", { action: "end", sessionId: "ses_user" })).status, 200);

    // Mod CAN manage memory & schedules for groupA
    assert.equal(
      (await req("tok_mod", "/memory-save", "POST", {
        chatJid: "groupA@g.us",
        key: "rule:utama",
        category: "rule",
        content: "Dilarang spam link.",
        protected: true
      })).status,
      200
    );

    // 3. Owner turn inside !eai (or !admin): sees ALL chats, manages cross-chat memory/roles/settings/audit!
    bridge.setTokenTurnSender("tok_shared", { senderJid: "628111@s.whatsapp.net", senderName: "Owner", isOwner: true });
    const policyOwner = await (await req("tok_shared", "/internal/turn-policy", "GET")).json();
    assert.equal(policyOwner.effectiveTier, "owner");

    const ownerChats = await (await req("tok_shared", "/list-chats", "POST", {})).json();
    assert.equal(ownerChats.count, 3);

    // Cross-chat send from groupA to groupB succeeds & does NOT bind to ses_shared (CRIT-03)!
    const crossSend = await req("tok_shared", "/send-message", "POST", { to: "groupB@g.us", text: "Halo dari Owner" });
    assert.equal(crossSend.status, 200);
    const crossJson = await crossSend.json();
    assert.equal(db.findSessionByBotMessageId(crossJson.messageId), null);

    // Cross-chat memory read of groupA from Owner session works
    const ownerMem = await (await req("tok_shared", "/memory-list", "POST", { chatJid: "groupA@g.us" })).json();
    assert.equal(ownerMem.count, 1);

    // Hook audit callback records audit_logs & alerts Owner DM
    const hookAuditRes = await req("tok_mod", "/internal/hook-audit", "POST", {
      toolName: "read_file",
      target: "src/agent-daemon/router.js",
      reason: "Akses dapur bot ditolak"
    });
    assert.equal(hookAuditRes.status, 200);

    const auditRes = await (await req("tok_shared", "/admin-audit", "POST", { limit: 20 })).json();
    assert.ok(auditRes.count >= 4);
    assert.ok(auditRes.logs.some((l) => l.action === "hook_deny:read_file"));
    assert.ok(gatewayCalls.some((c) => c.method === "send_message" && c.params.to === "628111@s.whatsapp.net"));
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Scheduler cancels due messages for muted chats or blocked creators (MED-04), and cross-chat !trigger works from DM", async () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({ OWNER_JIDS: "628111@s.whatsapp.net" });
  const sent = [];
  const gatewayCall = async (method, params) => {
    sent.push({ method, params });
    return { ok: true };
  };

  const scheduler = new MessageScheduler({ db, config: cfg, gatewayCall, isPausedFn: () => false });

  // Schedule 1 on muted chat -> must be cancelled on tick
  db.upsertChatSettings("muted@g.us", { muted: true });
  db.createScheduledMessage({
    id: "sch_muted",
    chatJid: "muted@g.us",
    createdByJid: "628555@s.whatsapp.net",
    text: "Should not send",
    runAt: Date.now() - 1000
  });

  // Schedule 2 by blocked user -> must be cancelled on tick
  db.blockUser("628666@s.whatsapp.net", "spam");
  db.createScheduledMessage({
    id: "sch_blocked",
    chatJid: "active@g.us",
    createdByJid: "628666@s.whatsapp.net",
    text: "Should not send either",
    runAt: Date.now() - 1000
  });

  const tickRes = await scheduler.tick();
  assert.equal(tickRes.dispatched, 0);
  assert.equal(sent.length, 0);
  assert.equal(db.getScheduledMessage("sch_muted").status, "cancelled");
  assert.equal(db.getScheduledMessage("sch_blocked").status, "cancelled");

  // Cross-chat !trigger from Owner DM via --chat
  const replies = [];
  await handleTriggerCommand({
    args: "--chat groupX@g.us welcome Halo {mention}!",
    prefix: "!",
    msg: { chatJid: "628111@s.whatsapp.net", senderJid: "628111@s.whatsapp.net", isGroup: false, isOwner: true },
    db,
    config: cfg,
    gatewayCall,
    reply: async (t) => replies.push(t)
  });
  assert.equal(db.getGroupTrigger("groupX@g.us")?.welcomeEnabled, true);
  assert.ok(replies[0].includes("groupX@g.us") || replies[0].includes("groupx@g.us"));

  db.close();
});

test("Gateway actions fail-closed on download_media / forward_message memoryStore mismatch (HIGH-04) & fromMe delete (HIGH-03)", async () => {
  const db = new BotDatabase(":memory:");
  const messageStore = new Map([
    [
      "secret_mem_msg",
      {
        key: { remoteJid: "groupB@g.us", id: "secret_mem_msg", fromMe: false },
        message: { conversation: "rahasia grup B" }
      }
    ]
  ]);

  const actions = createGatewayActions({
    getSock: () => ({
      user: { id: "bot@s.whatsapp.net" },
      sendMessage: async () => ({ key: { id: "sent_1" } })
    }),
    getState: () => ({ state: "connected" }),
    db,
    resolver: null,
    presenceManager: { acquire() {}, release() {} },
    config: loadConfig({}),
    messageStore,
    recordSentMessageId: () => {},
    recordMessage: () => {}
  });

  // Fail-closed forward_message from groupB when expectedChatJids is [groupA]
  await assert.rejects(
    () =>
      actions("forward_message", {
        to: "groupA@g.us",
        messageId: "secret_mem_msg",
        expectedChatJids: ["groupA@g.us"]
      }),
    /Security Violation/
  );

  // Fail-closed download_media from groupB when expectedChatJids is [groupA]
  await assert.rejects(
    () =>
      actions("download_media", {
        messageId: "secret_mem_msg",
        expectedChatJids: ["groupA@g.us"]
      }),
    /Security Violation/
  );

  // Fail-closed delete_message when requireFromMe=true on non-bot message
  await assert.rejects(
    () =>
      actions("delete_message", {
        to: "groupB@g.us",
        messageId: "secret_mem_msg",
        requireFromMe: true
      }),
    /Security Violation/
  );

  db.close();
});

test("SessionManager reserves overflow slot for Owner when maxActiveSessions is full of busy user sessions (MED-05)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sm-slot-"));
  const cfg = loadConfig({
    OWNER_JIDS: "628111@s.whatsapp.net",
    MAX_ACTIVE_SESSIONS: "1",
    OWNER_RESERVED_SESSION_SLOTS: "1"
  }, tmpRoot);
  const db = new BotDatabase(":memory:");
  const bridge = new BridgeServer({ config: cfg, db, gatewayCall: async () => ({ ok: true }) });

  let holdResolve;
  const fakePool = {
    standby: {},
    prewarm() {},
    getStandbyConversationIds: () => [],
    disposeStandby: () => 0,
    claim({ sessionId, chatJid, isOwner, isElevated, sessionTier, ownerOnly }) {
      const token = `tok_${sessionId}`;
      const sandboxDir = path.join(cfg.sessionsDir, sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      bridge.bindToken(token, { sessionId, chatJid, isOwner, isElevated, sessionTier, ownerOnly, sandboxDir });
      return {
        processToken: token,
        sandboxDir,
        conversationId: `conv_${sessionId}`,
        closed: false,
        busy: false,
        sendTurn: () =>
          new Promise((resolve) => {
            if (!holdResolve) {
              holdResolve = () => resolve({ ok: true, stdout: "done" });
            } else {
              resolve({ ok: true, stdout: "owner done" });
            }
          }),
        dispose() {
          this.closed = true;
        }
      };
    }
  };

  const sm = new SessionManager({
    config: cfg,
    db,
    agyPool: fakePool,
    bridgeServer: bridge,
    historyCleaner: { cleanupSandboxDir() {}, deleteConversationArtifacts() {} },
    gatewayCall: async () => ({ ok: true })
  });
  sm.setPaused(false, "test");

  try {
    // User occupies the 1 normal slot and stays busy
    const u1 = await sm.startNewSession(
      { id: "u1", chatJid: "g@g.us", senderJid: "628999@s.whatsapp.net", isGroup: true, isOwner: false },
      { promptText: "busy task", isElevated: false, ownerOnly: false }
    );
    assert.equal(u1.ok, true);
    await new Promise((r) => setTimeout(r, 20)); // let turn enter running=true

    // Second regular user is queued via Global Queue (🕒) instead of dropped
    const u2 = await sm.startNewSession(
      { id: "u2", chatJid: "g@g.us", senderJid: "628888@s.whatsapp.net", isGroup: true, isOwner: false },
      { promptText: "queued", isElevated: false, ownerOnly: false }
    );
    assert.equal(u2.ok, true);
    assert.equal(u2.queued, true);
    assert.equal(u2.reason, "global_queue");

    // Owner STILL runs immediately without waiting in queue thanks to ownerReservedSessionSlots!
    const own = await sm.startNewSession(
      { id: "o1", chatJid: "628111@s.whatsapp.net", senderJid: "628111@s.whatsapp.net", isGroup: false, isOwner: true },
      { promptText: "emergency", isElevated: true, ownerOnly: true, sessionTier: "owner_admin" }
    );
    assert.equal(own.ok, true);
    assert.equal(own.sessionTier, "owner_admin");

    assert.equal(computeEffectiveTier("owner_shared", "user"), "sandboxed");
    assert.equal(computeEffectiveTier("owner_shared", "mod"), "mod");
    assert.equal(computeEffectiveTier("owner_shared", "owner"), "owner");
    assert.equal(computeEffectiveTier("mod_shared", "owner"), "mod");
  } finally {
    holdResolve?.();
    await new Promise((r) => setTimeout(r, 30));
    await sm.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
