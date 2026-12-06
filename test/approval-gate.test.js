import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { routeIncomingMessage } from "../src/agent-daemon/router.js";
import { OwnerAlertNotifier } from "../src/agent-daemon/owner-alerts.js";
import {
  ApprovalGate,
  formatApprovalDetailMessage,
  formatPendingApprovalsMessage,
  parseGateCommandArgs
} from "../src/agent-daemon/approval-gate.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";
import { SessionManager } from "../src/agent-daemon/session-manager.js";
import { AgyHistoryCleaner } from "../src/agent-daemon/history-cleaner.js";

test("RBAC routing for !gate: strictly Owner-only (User & Mod Bot DENIED) and parser handles list/info/grant/veto", () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({
    OWNER_JIDS: "628111@s.whatsapp.net",
    COMMAND_PREFIXES: "!,.,/"
  });

  db.upsertBotRole({
    userJid: "628222@s.whatsapp.net",
    role: "mod",
    scopeType: "global",
    addedBy: "628111@s.whatsapp.net"
  });

  // Regular user cannot execute any !gate command
  for (const txt of ["!gate", "!gate 1 grant", "!gate 1 veto tidak perlu", ".gate 1 grant", "/gate"]) {
    const r = routeIncomingMessage(
      { id: "u1", chatJid: "group1@g.us", senderJid: "628999@s.whatsapp.net", isGroup: true, isOwner: false, text: txt },
      { config: cfg, db }
    );
    assert.equal(r.action, "ignore", `Expected user denied for ${txt}`);
    assert.equal(r.reason, "owner_only_command");
  }

  // Mod Bot (even global!) CANNOT execute !gate, !gate <id> grant, or !gate <id> veto
  for (const txt of ["!gate", "!gate 1 grant", "!gate 1 veto nope", ".gate 2 grant", "/gate 2 veto"]) {
    const r = routeIncomingMessage(
      { id: "m1", chatJid: "group1@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: txt },
      { config: cfg, db }
    );
    assert.equal(r.action, "ignore", `Expected Mod Bot denied for ${txt}`);
    assert.equal(r.reason, "owner_only_command");
  }

  // Owner CAN execute !gate even in a muted chat or whitelist mode
  db.upsertChatSettings("group1@g.us", { muted: true, allowed: false });
  db.setSystemSetting("access_mode", "whitelist");

  const rList = routeIncomingMessage(
    { id: "o1", chatJid: "group1@g.us", senderJid: "628111@s.whatsapp.net", isGroup: true, isOwner: true, text: "!gate" },
    { config: cfg, db }
  );
  assert.equal(rList.action, "command");
  assert.equal(rList.command, "gate");
  assert.equal(rList.args, "");

  const rGrant = routeIncomingMessage(
    { id: "o2", chatJid: "628111@s.whatsapp.net", senderJid: "628111@s.whatsapp.net", isGroup: false, isOwner: true, text: "/gate 12 grant" },
    { config: cfg, db }
  );
  assert.equal(rGrant.action, "command");
  assert.equal(rGrant.command, "gate");
  assert.equal(rGrant.args, "12 grant");

  const rVeto = routeIncomingMessage(
    { id: "o3", chatJid: "628111@s.whatsapp.net", senderJid: "628111@s.whatsapp.net", isGroup: false, isOwner: true, text: ".gate 12 veto terlalu berisiko" },
    { config: cfg, db }
  );
  assert.equal(rVeto.action, "command");
  assert.equal(rVeto.command, "gate");
  assert.equal(rVeto.args, "12 veto terlalu berisiko");

  // Pure argument parser
  assert.deepEqual(parseGateCommandArgs(""), { subcommand: "list" });
  assert.deepEqual(parseGateCommandArgs("list"), { subcommand: "list" });
  assert.deepEqual(parseGateCommandArgs("7"), { subcommand: "info", id: 7 });
  assert.deepEqual(parseGateCommandArgs("7 grant"), { subcommand: "grant", id: 7 });
  assert.deepEqual(parseGateCommandArgs("7 veto"), { subcommand: "veto", id: 7, reason: null });
  assert.deepEqual(parseGateCommandArgs("7 veto jangan kirim ke grup ini"), {
    subcommand: "veto",
    id: 7,
    reason: "jangan kirim ke grup ini"
  });
  assert.equal(parseGateCommandArgs("abc grant").subcommand, "invalid");

  db.close();
});

test("BotDatabase approval_requests enforces atomic claimApprovalForGrant (anti double-exec), expiry, veto, and terminal states", () => {
  const db = new BotDatabase(":memory:");
  const t0 = 1_700_000_000_000;

  // 1. Create pending request #1 (TTL 10 min)
  const r1 = db.createApprovalRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterRole: "mod",
    sourceChatJid: "group1@g.us",
    sourceSessionId: "ses_1",
    actionType: "cross_chat_send",
    summary: "Kirim pengumuman ke grup B",
    payload: { to: "groupb@g.us", text: "Halo semua" },
    ttlMs: 600_000,
    now: t0
  });
  assert.equal(r1.id, 1);
  assert.equal(r1.status, "pending");
  assert.equal(r1.expiresAt, t0 + 600_000);

  // 2. Create request #2 that will expire quickly (TTL 10 sec)
  const r2 = db.createApprovalRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterRole: "mod",
    sourceChatJid: "group1@g.us",
    sourceSessionId: "ses_2",
    actionType: "cross_chat_send",
    summary: "Pesan cepat expired",
    payload: { to: "groupb@g.us", text: "Telat" },
    ttlMs: 10_000,
    now: t0
  });
  assert.equal(r2.id, 2);

  // 3. Create request #3 to be vetoed
  const r3 = db.createApprovalRequest({
    requesterJid: "628333@s.whatsapp.net",
    requesterRole: "user",
    sourceChatJid: "group1@g.us",
    sourceSessionId: "ses_3",
    actionType: "escalated_prompt",
    summary: "Ubah konfigurasi host",
    payload: { prompt: "Restart semua service" },
    ttlMs: 600_000,
    now: t0
  });
  assert.equal(r3.id, 3);

  // At t0 + 15_000: r2 is past expires_at -> listPendingApprovals excludes r2!
  const pendingAt15s = db.listPendingApprovals(t0 + 15_000);
  assert.deepEqual(
    pendingAt15s.map((x) => x.id),
    [1, 3]
  );

  // Attempting to claim expired r2 MUST return null
  assert.equal(db.claimApprovalForGrant(r2.id, t0 + 15_000), null);

  // expireStaleApprovals transitions r2 -> 'expired'
  const expiredCount = db.expireStaleApprovals(t0 + 15_000);
  assert.equal(expiredCount, 1);
  assert.equal(db.getApprovalRequest(r2.id).status, "expired");
  assert.equal(db.claimApprovalForGrant(r2.id, t0 + 15_000), null);

  // Atomic claim on r1: first succeeds, second returns null (anti double-execution!)
  const firstClaim = db.claimApprovalForGrant(r1.id, t0 + 20_000);
  assert.ok(firstClaim);
  assert.equal(firstClaim.status, "granted");
  assert.equal(firstClaim.resolvedAt, t0 + 20_000);

  const secondClaim = db.claimApprovalForGrant(r1.id, t0 + 20_001);
  assert.equal(secondClaim, null, "Second claim on already-granted request MUST fail atomically");

  // Mark r1 as executed -> cannot be re-claimed or re-marked!
  const done1 = db.markApprovalResult(r1.id, "executed", t0 + 25_000);
  assert.equal(done1.status, "executed");
  assert.equal(db.claimApprovalForGrant(r1.id, t0 + 30_000), null);
  assert.equal(db.markApprovalResult(r1.id, "failed", t0 + 30_000), null);

  // Veto r3 -> cannot be claimed later!
  const vetoed3 = db.vetoApprovalRequest(r3.id, "Tidak diizinkan", t0 + 21_000);
  assert.ok(vetoed3);
  assert.equal(vetoed3.status, "vetoed");
  assert.equal(vetoed3.vetoReason, "Tidak diizinkan");
  assert.equal(db.claimApprovalForGrant(r3.id, t0 + 22_000), null);
  assert.equal(db.vetoApprovalRequest(r3.id, "Veto kedua", t0 + 22_000), null);

  db.close();
});

test("ApprovalGate async flow: submit -> Owner DM alert -> atomic grant -> async execute (cross_chat_send & tool_action) -> audit trail", async () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({
    OWNER_JIDS: "628111@s.whatsapp.net",
    APPROVAL_TTL_MS: "1200000"
  });

  const sentMessages = [];
  const gatewayCall = async (method, params) => {
    sentMessages.push({ method, params });
    if (method === "send_message") {
      return { ok: true, messageId: `wa_${sentMessages.length}` };
    }
    return { ok: true };
  };

  const ownerAlerts = new OwnerAlertNotifier({ config: cfg, db, gatewayCall });
  const gate = new ApprovalGate({ db, config: cfg, gatewayCall, ownerAlerts });

  const events = [];
  gate.on("request_created", (e) => events.push(`created:${e.request.id}`));
  gate.on("request_granted", (e) => events.push(`granted:${e.request.id}`));
  gate.on("request_executed", (e) => events.push(`executed:${e.request.id}:${e.ok}`));
  gate.on("request_vetoed", (e) => events.push(`vetoed:${e.request.id}`));

  // 1. Submit cross_chat_send with mutable caller object -> verify snapshot immutability!
  const mutablePayload = { to: "targetgroup@g.us", text: "Pengumuman resmi yang disetujui" };
  const sub = await gate.submitRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterName: "Mod Andi",
    requesterRole: "mod",
    sourceChatJid: "modgroup@g.us",
    sourceSessionId: "ses_mod_1",
    actionType: "cross_chat_send",
    summary: "Kirim pengumuman ke targetgroup@g.us",
    payload: mutablePayload
  });

  assert.equal(sub.ok, true);
  assert.equal(sub.ownerNotified, true);
  const reqId = sub.request.id;
  const reqSlot = sub.request.slotNo;
  assert.equal(reqSlot, 1);

  // Mutate original payload object AFTER submit -> MUST NOT affect frozen snapshot!
  mutablePayload.text = "PAYLOAD DIUBAH SETELAH SUBMIT (TAMPERING)";
  mutablePayload.to = "evil@g.us";

  // Owner DM alert was sent with !gate <no> grant / veto instructions
  const ownerAlertMsg = sentMessages.find(
    (m) => m.method === "send_message" && m.params.to === "628111@s.whatsapp.net"
  );
  assert.ok(ownerAlertMsg, "Owner DM should receive approval request notification");
  assert.ok(ownerAlertMsg.params.text.includes(`!gate ${reqSlot} grant`));
  assert.ok(ownerAlertMsg.params.text.includes(`!gate ${reqSlot} veto`));

  // Verify pending formatting helpers
  const listText = formatPendingApprovalsMessage(gate.listPending(), { prefix: "!" });
  assert.ok(listText.includes(`#${reqSlot}`));
  assert.ok(listText.includes("Kirim pengumuman ke targetgroup@g.us"));
  const detailText = formatApprovalDetailMessage(gate.getRequest(reqSlot), { prefix: "!" });
  assert.ok(detailText.includes("Pengumuman resmi yang disetujui"));

  // 2. Grant TWICE simultaneously -> atomic claim allows ONLY the first!
  const g1 = gate.grantRequest(reqSlot, {
    ownerJid: "628111@s.whatsapp.net",
    ownerName: "Owner",
    ownerChatJid: "628111@s.whatsapp.net"
  });
  const g2 = gate.grantRequest(reqSlot, {
    ownerJid: "628111@s.whatsapp.net",
    ownerName: "Owner",
    ownerChatJid: "628111@s.whatsapp.net"
  });

  assert.equal(g1.ok, true);
  assert.equal(g2.ok, false);
  assert.equal(g2.reason, "already_granted");

  // Before awaiting executionPromise, status is already 'granted' (non-blocking async dispatch)
  assert.equal(db.getApprovalRequest(reqId).status, "granted");

  const execRes = await g1.executionPromise;
  assert.equal(execRes.ok, true);
  assert.equal(db.getApprovalRequest(reqId).status, "executed");

  // Verify exact immutable message was delivered ONCE to targetgroup@g.us (NOT evil@g.us!)
  const crossChatSends = sentMessages.filter(
    (m) => m.method === "send_message" && m.params.to === "targetgroup@g.us"
  );
  assert.equal(crossChatSends.length, 1);
  assert.equal(crossChatSends[0].params.text, "Pengumuman resmi yang disetujui");
  assert.equal(
    sentMessages.some((m) => m.params.to === "evil@g.us"),
    false
  );

  // Verify source chat & Owner received completion notifications
  assert.ok(
    sentMessages.some(
      (m) => m.params.to === "modgroup@g.us" && m.params.text.includes(`#${reqSlot}`) && m.params.text.includes("Disetujui & Selesai")
    )
  );
  assert.ok(
    sentMessages.some(
      (m) => m.params.to === "628111@s.whatsapp.net" && m.params.text.includes(`Gate #${reqSlot} selesai dieksekusi`)
    )
  );

  // 3. tool_action (after #1 finished, slot #1 is REUSED for the next request!)
  const subTool = await gate.submitRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterRole: "mod",
    sourceChatJid: "modgroup@g.us",
    sourceSessionId: "ses_mod_2",
    actionType: "tool_action",
    summary: "Ubah model modgroup ke high",
    payload: { tool: "admin_settings", params: { action: "set_model", chatJid: "modgroup@g.us", model: "high" } }
  });
  assert.equal(subTool.ok, true);
  assert.equal(subTool.request.slotNo, 1, "Completed request must release slot #1 for reuse");
  assert.equal(subTool.request.id, 2, "Internal DB id still increments uniquely for audit");

  const gTool = gate.grantRequest(subTool.request.slotNo, {
    ownerJid: "628111@s.whatsapp.net",
    ownerChatJid: "628111@s.whatsapp.net"
  });
  assert.equal(gTool.ok, true);
  const toolExec = await gTool.executionPromise;
  assert.equal(toolExec.ok, true);
  assert.equal(db.getChatSettings("modgroup@g.us").model, "gemini-4-hydrogen-high");
  assert.equal(db.getApprovalRequest(subTool.request.id).status, "executed");

  // 4. Veto flow -> reuses slot #1 again, marks vetoed & notifies source chat
  const subVeto = await gate.submitRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterRole: "mod",
    sourceChatJid: "modgroup@g.us",
    sourceSessionId: "ses_mod_3",
    actionType: "cross_chat_send",
    summary: "Broadcast promosi",
    payload: { to: "other@g.us", text: "Promo!" }
  });
  assert.equal(subVeto.request.slotNo, 1);
  const vetoRes = await gate.vetoRequest(subVeto.request.slotNo, {
    reason: "Jangan spam grup sebelah",
    ownerJid: "628111@s.whatsapp.net",
    ownerChatJid: "628111@s.whatsapp.net"
  });
  assert.equal(vetoRes.ok, true);
  assert.equal(db.getApprovalRequest(subVeto.request.id).status, "vetoed");
  assert.ok(
    sentMessages.some(
      (m) =>
        m.params.to === "modgroup@g.us" &&
        m.params.text.includes(`#${subVeto.request.slotNo}`) &&
        m.params.text.includes("Jangan spam grup sebelah")
    )
  );
  // Cannot grant a vetoed request
  const grantAfterVeto = gate.grantRequest(subVeto.request.slotNo, { ownerJid: "628111@s.whatsapp.net" });
  assert.equal(grantAfterVeto.ok, false);
  assert.equal(grantAfterVeto.reason, "already_vetoed");

  // 5. Verify complete audit trail lifecycle in audit_logs
  const auditRows = db.listAuditLogs({ limit: 50 });
  const actions = auditRows.map((a) => a.action);
  assert.ok(actions.includes("request_created"), "Audit must record request_created");
  assert.ok(actions.includes("request_granted"), "Audit must record request_granted");
  assert.ok(actions.includes("request_executed"), "Audit must record request_executed");
  assert.ok(actions.includes("request_vetoed"), "Audit must record request_vetoed");

  // Verify EventEmitter lifecycle events
  assert.ok(events.includes(`created:${reqId}`));
  assert.ok(events.includes(`granted:${reqId}`));
  assert.ok(events.includes(`executed:${reqId}:true`));
  assert.ok(events.includes(`vetoed:${subVeto.request.id}`));

  db.close();
});

test("ApprovalGate + SessionManager executes escalated_prompt asynchronously with Owner-elevated scope and cleans up worker", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gate-session-"));
  const cfg = loadConfig(
    {
      OWNER_JIDS: "628111@s.whatsapp.net",
      APPROVAL_TTL_MS: "1200000"
    },
    tmpRoot
  );
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });

  const db = new BotDatabase(":memory:");
  const cleaner = new AgyHistoryCleaner({ db, config: cfg, agyDataDir: path.join(tmpRoot, "agy") });
  const sentMessages = [];
  const gatewayCall = async (method, params) => {
    sentMessages.push({ method, params });
    return { ok: true, messageId: `wa_${sentMessages.length}` };
  };

  const ownerAlerts = new OwnerAlertNotifier({ config: cfg, db, gatewayCall });
  let sessionManager = null;

  const gate = new ApprovalGate({
    db,
    config: cfg,
    gatewayCall,
    ownerAlerts,
    getSessionManager: () => sessionManager,
    isPausedFn: () => (sessionManager ? sessionManager.isPaused() : true)
  });

  const bridge = new BridgeServer({ config: cfg, db, gatewayCall, ownerAlerts, approvalGate: gate });

  const claimedScopes = [];
  const executedPrompts = [];
  let disposedCount = 0;

  const fakePool = {
    standby: {},
    prewarm() {},
    disposeStandby() {
      return 0;
    },
    getStandbyConversationIds() {
      return [];
    },
    getStats() {
      return { sandboxedStandbyReady: true, elevatedStandbyReady: true };
    },
    claim(scope) {
      claimedScopes.push(scope);
      const token = `tok_gate_${claimedScopes.length}`;
      const sandboxDir = path.join(cfg.sessionsDir, scope.sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      bridge.registerToken(token, { bound: false });
      bridge.bindToken(token, { ...scope, sandboxDir });
      return {
        processToken: token,
        sandboxDir,
        conversationId: `conv_gate_${claimedScopes.length}`,
        closed: false,
        busy: false,
        async sendTurn(prompt) {
          executedPrompts.push(prompt);
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true, stdout: "Service berhasil dicek dan sehat.", conversationId: "conv_gate_1" };
        },
        dispose() {
          this.closed = true;
          disposedCount++;
        }
      };
    }
  };

  sessionManager = new SessionManager({
    config: cfg,
    db,
    agyPool: fakePool,
    bridgeServer: bridge,
    historyCleaner: cleaner,
    gatewayCall
  });
  sessionManager.setPaused(false, "connected");

  try {
    const sub = await gate.submitRequest({
      requesterJid: "628222@s.whatsapp.net",
      requesterRole: "mod",
      sourceChatJid: "ops@g.us",
      sourceSessionId: "ses_ops_1",
      actionType: "escalated_prompt",
      summary: "Periksa status disk & service host",
      payload: { prompt: "Cek df -h dan ringkas penggunaan disk server." }
    });
    assert.equal(sub.ok, true);

    const grant = gate.grantRequest(sub.request.id, {
      ownerJid: "628111@s.whatsapp.net",
      ownerName: "Owner",
      ownerChatJid: "628111@s.whatsapp.net"
    });
    assert.equal(grant.ok, true);

    const outcome = await grant.executionPromise;
    assert.equal(outcome.ok, true);
    assert.equal(db.getApprovalRequest(sub.request.id).status, "executed");

    // Verify elevated owner_admin scope & clean worker disposal
    assert.equal(claimedScopes.length, 1);
    assert.equal(claimedScopes[0].sessionTier, "owner_admin");
    assert.equal(claimedScopes[0].isOwner, true);
    assert.equal(claimedScopes[0].isElevated, true);
    assert.equal(disposedCount, 1);
    assert.ok(executedPrompts[0].includes("Cek df -h dan ringkas penggunaan disk server."));
    assert.ok(executedPrompts[0].includes("SNAPSHOT IMMUTABLE"));

    // Result delivered to source chat ops@g.us
    assert.ok(
      sentMessages.some(
        (m) => m.params.to === "ops@g.us" && m.params.text.includes("Service berhasil dicek dan sehat.")
      )
    );
  } finally {
    await sessionManager.shutdownAll();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("BridgeServer /request-approval allows Mod/Agent escalation, enforces rate limits & disabled tokens, and exposes NO self-approve endpoint", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gate-bridge-"));
  const cfg = loadConfig({ OWNER_JIDS: "628111@s.whatsapp.net" }, tmpRoot);
  const db = new BotDatabase(":memory:");
  db.upsertBotRole({
    userJid: "628222@s.whatsapp.net",
    role: "mod",
    scopeType: "global",
    addedBy: "628111@s.whatsapp.net"
  });

  const sentMessages = [];
  const gatewayCall = async (method, params) => {
    sentMessages.push({ method, params });
    return { ok: true, messageId: `m_${sentMessages.length}` };
  };
  const ownerAlerts = new OwnerAlertNotifier({ config: cfg, db, gatewayCall });
  const gate = new ApprovalGate({ db, config: cfg, gatewayCall, ownerAlerts });
  const bridge = new BridgeServer({ config: cfg, db, gatewayCall, ownerAlerts, approvalGate: gate });

  const port = await bridge.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  bridge.bindToken("tok_mod", {
    sessionId: "ses_mod",
    chatJid: "group1@g.us",
    isOwner: false,
    isElevated: true,
    ownerOnly: false,
    sessionTier: "mod_shared"
  });
  bridge.setTokenTurnSender("tok_mod", {
    senderJid: "628222@s.whatsapp.net",
    senderName: "Mod Budi",
    isOwner: false
  });

  const post = (url, body, token = "tok_mod") =>
    fetch(`${baseUrl}${url}`, {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });

  try {
    // 1. Unauthenticated caller -> 401
    const unauth = await post("/request-approval", { actionType: "cross_chat_send", summary: "x", payload: {} }, null);
    assert.equal(unauth.status, 401);

    // 2. Valid Mod escalation -> 200, tagged as requester_role='mod'
    const res1 = await post("/request-approval", {
      actionType: "tool_action",
      summary: "Naikkan model group1 ke high",
      payload: { tool: "admin_settings", params: { action: "set_model", chatJid: "group1@g.us", model: "high" } }
    });
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.ok, true);
    const row1 = db.getApprovalRequest(json1.request.id);
    assert.equal(row1.requesterRole, "mod");
    assert.equal(row1.requesterJid, "628222@s.whatsapp.net");
    assert.equal(row1.sourceSessionId, "ses_mod");

    // 3. Second request in same turn -> 200; 3rd request in same turn -> 429 rate-limited!
    const res2 = await post("/request-approval", {
      actionType: "cross_chat_send",
      summary: "Kirim info ke group2",
      payload: { to: "group2@g.us", text: "Info penting" }
    });
    assert.equal(res2.status, 200);

    const res3 = await post("/request-approval", {
      actionType: "cross_chat_send",
      summary: "Spam ke-3",
      payload: { to: "group2@g.us", text: "Spam" }
    });
    assert.equal(res3.status, 429);

    // 4. Disabled token (internal summary phase) -> 403
    bridge.setTokenTurnSender("tok_mod", { senderJid: "628222@s.whatsapp.net", isOwner: false });
    bridge.setTokenDisabled("tok_mod", true);
    const disabledRes = await post("/request-approval", {
      actionType: "cross_chat_send",
      summary: "Saat summary",
      payload: { to: "group2@g.us", text: "Halo" }
    });
    assert.equal(disabledRes.status, 403);
    bridge.setTokenDisabled("tok_mod", false);

    // 5. Invalid payload -> 400
    const badRes = await post("/request-approval", {
      actionType: "cross_chat_send",
      summary: "Target invalid",
      payload: { to: "bukan-jid", text: "Halo" }
    });
    assert.equal(badRes.status, 400);

    // 6. Anti self-approval: no grant/veto endpoints exist on BridgeServer -> 404
    const selfGrant = await post("/grant-approval", { id: row1.id });
    assert.equal(selfGrant.status, 404);
    const selfVeto = await post("/veto-approval", { id: row1.id });
    assert.equal(selfVeto.status, 404);
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("ApprovalGate handles execution failure (-> failed, no re-grant) and rejects expired requests cleanly", async () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({ OWNER_JIDS: "628111@s.whatsapp.net" });
  const notices = [];
  const gatewayCall = async (method, params) => {
    if (method === "send_message" && params.to === "failtarget@g.us") {
      throw new Error("Simulated gateway send failure");
    }
    notices.push({ method, params });
    return { ok: true, messageId: `n_${notices.length}` };
  };

  const ownerAlerts = new OwnerAlertNotifier({ config: cfg, db, gatewayCall });
  const gate = new ApprovalGate({ db, config: cfg, gatewayCall, ownerAlerts });

  const t0 = Date.now();
  // 1. Failing execution transitions granted -> failed and prevents re-grant
  const subFail = await gate.submitRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterRole: "mod",
    sourceChatJid: "ops@g.us",
    sourceSessionId: "ses_fail",
    actionType: "cross_chat_send",
    summary: "Kirim ke failtarget",
    payload: { to: "failtarget@g.us", text: "Tes gagal" },
    now: t0
  });
  const gFail = gate.grantRequest(subFail.request.id, {
    ownerJid: "628111@s.whatsapp.net",
    ownerChatJid: "628111@s.whatsapp.net",
    now: t0 + 1000
  });
  assert.equal(gFail.ok, true);
  const resFail = await gFail.executionPromise;
  assert.equal(resFail.ok, false);
  assert.equal(db.getApprovalRequest(subFail.request.id).status, "failed");

  // Re-granting a failed request MUST be rejected
  const reGrant = gate.grantRequest(subFail.request.id, { ownerJid: "628111@s.whatsapp.net", now: t0 + 2000 });
  assert.equal(reGrant.ok, false);
  assert.equal(reGrant.reason, "already_failed");

  // Audit recorded request_executed with outcome='error'
  const errAudit = db.listAuditLogs({ action: "request_executed", outcome: "error", limit: 5 });
  assert.equal(errAudit.length, 1);
  assert.ok(errAudit[0].reason.includes("Simulated gateway send failure"));

  // 2. Expired request cannot be granted (and reuses slot #1 since prior failed request freed it!)
  const subExp = await gate.submitRequest({
    requesterJid: "628222@s.whatsapp.net",
    requesterRole: "agent",
    sourceChatJid: "ops@g.us",
    actionType: "cross_chat_send",
    summary: "Request akan expired",
    payload: { to: "ok@g.us", text: "Halo" },
    ttlMs: 60_000,
    now: t0 + 3000
  });
  assert.equal(subExp.request.slotNo, 1);
  const gExp = gate.grantRequest(subExp.request.slotNo, {
    ownerJid: "628111@s.whatsapp.net",
    now: t0 + 65_000
  });
  assert.equal(gExp.ok, false);
  assert.equal(gExp.reason, "expired");
  assert.equal(db.getApprovalRequest(subExp.request.id).status, "expired");

  db.close();
});

test("BotDatabase approval slot_no reuses freed numbers without shifting active slots, protects in-flight granted slots, and migrates legacy DBs", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new BotDatabase(":memory:");
  const t0 = 1_700_000_000_000;

  // Create A (#1) and B (#2) concurrently
  const a = db.createApprovalRequest({
    requesterRole: "mod",
    sourceChatJid: "g@g.us",
    actionType: "cross_chat_send",
    summary: "Task A",
    payload: { to: "g2@g.us", text: "A" },
    ttlMs: 600_000,
    now: t0
  });
  const b = db.createApprovalRequest({
    requesterRole: "mod",
    sourceChatJid: "g@g.us",
    actionType: "cross_chat_send",
    summary: "Task B",
    payload: { to: "g2@g.us", text: "B" },
    ttlMs: 600_000,
    now: t0 + 1
  });
  assert.equal(a.slotNo, 1);
  assert.equal(b.slotNo, 2);

  // Claim A (#1) -> in-flight 'granted': slot #1 MUST stay reserved until A finishes!
  const claimedA = db.claimApprovalForGrant(1, t0 + 10);
  assert.equal(claimedA.id, a.id);

  // New Task C while A is in-flight (#1) and B is pending (#2) -> gets slot #3!
  const c = db.createApprovalRequest({
    requesterRole: "mod",
    sourceChatJid: "g@g.us",
    actionType: "cross_chat_send",
    summary: "Task C",
    payload: { to: "g2@g.us", text: "C" },
    ttlMs: 600_000,
    now: t0 + 20
  });
  assert.equal(c.slotNo, 3);

  // Finish A ('executed') -> slot #1 is freed, while B stays #2 and C stays #3 (no shifting!)
  db.markApprovalResult(claimedA.id, "executed", t0 + 30);
  assert.deepEqual(
    db.listPendingApprovals(t0 + 31).map((r) => [r.slotNo, r.summary]),
    [
      [2, "Task B"],
      [3, "Task C"]
    ]
  );

  // New Task D reuses freed slot #1 -> pending list ordered cleanly as [#1, #2, #3]!
  const d = db.createApprovalRequest({
    requesterRole: "mod",
    sourceChatJid: "g@g.us",
    actionType: "cross_chat_send",
    summary: "Task D",
    payload: { to: "g2@g.us", text: "D" },
    ttlMs: 600_000,
    now: t0 + 40
  });
  assert.equal(d.slotNo, 1);
  assert.deepEqual(
    db.listPendingApprovals(t0 + 41).map((r) => [r.slotNo, r.summary]),
    [
      [1, "Task D"],
      [2, "Task B"],
      [3, "Task C"]
    ]
  );

  // Veto B (#2) -> slot #2 freed -> Task E gets #2
  assert.ok(db.vetoApprovalRequest(2, "cancel", t0 + 50));
  const e = db.createApprovalRequest({
    requesterRole: "mod",
    sourceChatJid: "g@g.us",
    actionType: "cross_chat_send",
    summary: "Task E",
    payload: { to: "g2@g.us", text: "E" },
    ttlMs: 600_000,
    now: t0 + 60
  });
  assert.equal(e.slotNo, 2);
  db.close();

  // Verify idempotent non-destructive migration on legacy DB lacking `slot_no` column
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-migrate-"));
  const dbPath = path.join(tmpDir, "legacy.db");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE approval_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL DEFAULT 'pending',
        requester_jid TEXT,
        requester_role TEXT NOT NULL,
        source_chat_jid TEXT,
        source_session_id TEXT,
        action_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        veto_reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
    `);
    const future = Date.now() + 600_000;
    raw.prepare(
      `INSERT INTO approval_requests (status, requester_role, action_type, summary, payload_json, created_at, expires_at, resolved_at)
       VALUES ('executed', 'mod', 'cross_chat_send', 'Done 1', '{}', ?, ?, ?)`
    ).run(Date.now() - 5000, future, Date.now() - 1000);
    raw.prepare(
      `INSERT INTO approval_requests (status, requester_role, action_type, summary, payload_json, created_at, expires_at)
       VALUES ('pending', 'mod', 'cross_chat_send', 'Pending 2', '{}', ?, ?)`
    ).run(Date.now(), future);
    raw.close();

    const migrated = new BotDatabase(dbPath);
    const pending = migrated.listPendingApprovals();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, 2);
    assert.equal(pending[0].slotNo, 1, "Migrated sole pending row should get sequential slot #1");

    const next = migrated.createApprovalRequest({
      requesterRole: "mod",
      sourceChatJid: "g@g.us",
      actionType: "cross_chat_send",
      summary: "Pending 3",
      payload: { to: "g2@g.us", text: "3" }
    });
    assert.equal(next.slotNo, 2);
    migrated.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
