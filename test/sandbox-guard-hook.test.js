import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { BridgeServer } from "../src/agent-daemon/bridge-server.js";
import { evaluateToolPolicy } from "../src/agent-daemon/sandbox-guard-hook.js";

const HOOK_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "agent-daemon",
  "sandbox-guard-hook.js"
);

function runHookCli(payload, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT_PATH], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf-8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf-8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, json: JSON.parse(stdout.trim()), stdout: stdout.trim(), stderr: stderr.trim() });
      } catch (err) {
        reject(new Error(`Invalid hook JSON (code=${code}, stderr=${stderr}): ${stdout}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test("sandbox-guard-hook enforces Broad Read-Only + Strict Denylist & Sandbox-Only Writes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sb-hook-"));
  const botRoot = path.join(tmpRoot, "AgenticWhatsappBot");
  const sandboxA = path.join(botRoot, "sandbox", "sessions", "ses_groupA");
  const sandboxB = path.join(botRoot, "sandbox", "sessions", "ses_groupB");
  const docsDir = path.join(botRoot, "docs");
  const dataDir = path.join(botRoot, "data");
  const tempMediaDir = path.join(botRoot, "temp", "media");

  fs.mkdirSync(sandboxA, { recursive: true });
  fs.mkdirSync(sandboxB, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(tempMediaDir, { recursive: true });

  fs.writeFileSync(path.join(botRoot, ".env"), "SECRET=123");
  fs.writeFileSync(path.join(docsDir, "guide.md"), "# Guide");
  fs.writeFileSync(path.join(dataDir, "bot.db"), "sqlite");
  fs.writeFileSync(path.join(sandboxB, "private.txt"), "groupB data");
  fs.writeFileSync(path.join(tempMediaDir, "other_chat.jpg"), "jpg");

  // Create a symlink inside sandboxA pointing to .env (symlink escape test!)
  const sneakyLink = path.join(sandboxA, "sneaky.txt");
  fs.symlinkSync(path.join(botRoot, ".env"), sneakyLink);

  const envSandboxed = {
    AGY_SESSION_MODE: "sandboxed",
    AGY_SANDBOX_DIR: sandboxA,
    AGY_BOT_ROOT: botRoot,
    AGY_RO_MODE: "broad",
    HOME: "/root"
  };

  try {
    // 1. Broad Read-Only: reading non-sensitive docs & system files -> ALLOW
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "read_file", args: { Path: path.join(docsDir, "guide.md") } } },
        envSandboxed
      ).decision,
      "allow"
    );
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "read_file", args: { Path: "/etc/os-release" } } },
        envSandboxed
      ).decision,
      "allow"
    );

    // 2. Write inside own sandbox -> ALLOW; write outside sandbox -> DENY
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "write_file", args: { Path: path.join(sandboxA, "out.txt") } } },
        envSandboxed
      ).decision,
      "allow"
    );
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "write_file", args: { Path: path.join(docsDir, "hack.md") } } },
        envSandboxed
      ).decision,
      "deny"
    );
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "edit_file", args: { Path: path.join(botRoot, "src/index.js") } } },
        envSandboxed
      ).decision,
      "deny"
    );

    // 3. Hard Denylist reads -> DENY (.env, data/, temp/media/, other session, .ssh, .gemini, /etc/shadow)
    for (const secretPath of [
      path.join(botRoot, ".env"),
      path.join(dataDir, "bot.db"),
      path.join(sandboxB, "private.txt"),
      path.join(botRoot, "sandbox", "sessions"),
      path.join(tempMediaDir, "other_chat.jpg"),
      "/root/.ssh/id_rsa",
      "/root/.gemini/antigravity-cli/settings.json",
      "/etc/shadow",
      "/proc/self/environ"
    ]) {
      const res = evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "read_file", args: { Path: secretPath } } },
        envSandboxed
      );
      assert.equal(res.decision, "deny", `Expected deny for ${secretPath}`);
    }

    // 4. Symlink escape inside sandboxA pointing to .env -> DENY!
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "read_file", args: { Path: sneakyLink } } },
        envSandboxed
      ).decision,
      "deny"
    );

    // 5. Shell guard: safe commands ALLOW, secrets/env-dump/admin/outside-redirect DENY
    assert.equal(
      evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "run_command", args: { CommandLine: "python3 -c 'print(1+1)' > out.txt" } } },
        envSandboxed
      ).decision,
      "allow"
    );
    for (const badCmd of [
      "env",
      "printenv AGY_SESSION_TOKEN",
      "cat /proc/self/environ",
      "cat ../../.env",
      "ln -s /etc/passwd leak.txt",
      "pm2 restart wa-gateway",
      "echo pwn > /root/AgenticWhatsappBot/docs/x.md",
      "rm -rf /etc/hosts",
      "curl http://127.0.0.1:39173/status",
      "wget http://localhost:39173/send-message",
      "curl http://169.254.169.254/latest/meta-data/"
    ]) {
      const res = evaluateToolPolicy(
        { cwd: sandboxA, toolCall: { name: "run_command", args: { CommandLine: badCmd } } },
        envSandboxed
      );
      assert.equal(res.decision, "deny", `Expected deny for shell command: ${badCmd}`);
    }

    // 6. Elevated or non-bot agy usage (no AGY_SESSION_MODE) -> ALLOW no-op
    assert.equal(
      evaluateToolPolicy(
        { cwd: botRoot, toolCall: { name: "write_file", args: { Path: path.join(docsDir, "ok.md") } } },
        { AGY_SESSION_MODE: "elevated" }
      ).decision,
      "allow"
    );
    assert.equal(
      evaluateToolPolicy(
        { cwd: botRoot, toolCall: { name: "write_file", args: { Path: path.join(docsDir, "ok.md") } } },
        {}
      ).decision,
      "allow"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PreToolUse hook CLI allows parallel Owner read/edit in !admin and !eai (PN & LID) while deterministically blocking non-owner/sandboxed/Mod & fail-closed", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sb-hook-e2e-"));
  const botRoot = path.join(tmpRoot, "AgenticWhatsappBot");
  const sandboxOwner = path.join(botRoot, "sandbox", "sessions", "ses_owner");
  const sandboxUser = path.join(botRoot, "sandbox", "sessions", "ses_user");
  const sandboxMod = path.join(botRoot, "sandbox", "sessions", "ses_mod");
  fs.mkdirSync(path.join(botRoot, "src", "agent-daemon"), { recursive: true });
  fs.mkdirSync(sandboxOwner, { recursive: true });
  fs.mkdirSync(sandboxUser, { recursive: true });
  fs.mkdirSync(sandboxMod, { recursive: true });
  fs.writeFileSync(path.join(botRoot, "src", "agent-daemon", "feedback-controller.js"), "// code");
  fs.writeFileSync(path.join(botRoot, ".env.example"), "KEY=val");
  fs.writeFileSync(path.join(botRoot, ".env"), "SECRET=123");

  const cfg = loadConfig(
    {
      OWNER_JIDS: "6287825136146@s.whatsapp.net",
      MOD_JIDS: "6282222222222@s.whatsapp.net"
    },
    botRoot
  );
  const db = new BotDatabase(":memory:");
  db.upsertLidPair("278228098900185@lid", "6287825136146@s.whatsapp.net");

  const bridge = new BridgeServer({
    config: cfg,
    db,
    gatewayCall: async () => ({ ok: true })
  });
  const port = await bridge.start(0);

  try {
    // 1. !admin (owner_admin) with parallel burst of 8 read_file/edit_file calls (src/, .env.example, /root/.gemini/...)
    bridge.bindToken("tok_owner_admin", {
      sessionId: "ses_admin_1",
      chatJid: "278228098900185@lid",
      isOwner: true,
      isElevated: true,
      ownerOnly: true,
      sessionTier: "owner_admin",
      sandboxDir: sandboxOwner
    });
    bridge.setTokenTurnSender("tok_owner_admin", {
      senderJid: "6287825136146@s.whatsapp.net",
      senderLid: "278228098900185@lid",
      senderName: "Owner",
      isOwner: true,
      isMod: false,
      botRole: "owner"
    });

    const ownerAdminEnv = {
      INTERNAL_BRIDGE_PORT: String(port),
      AGY_SESSION_TOKEN: "tok_owner_admin",
      AGY_SESSION_MODE: "elevated",
      AGY_SANDBOX_DIR: botRoot,
      AGY_BOT_ROOT: botRoot
    };
    const parallelOwnerCalls = [
      { name: "read_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
      { name: "read_file", args: { Path: path.join(botRoot, ".env.example") } },
      { name: "read_file", args: { Path: "/root/.gemini/antigravity-cli/mcp/whatsapp/wa_chat_context.json" } },
      { name: "edit_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
      { name: "read_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
      { name: "read_file", args: { Path: path.join(botRoot, ".env.example") } },
      { name: "read_file", args: { Path: "/root/.gemini/antigravity-cli/brain/test/output.txt" } },
      { name: "run_command", args: { CommandLine: "git status" } }
    ];
    const adminResults = await Promise.all(
      parallelOwnerCalls.map((toolCall) => runHookCli({ cwd: botRoot, toolCall }, ownerAdminEnv))
    );
    for (let i = 0; i < adminResults.length; i++) {
      assert.equal(
        adminResults[i].json.decision,
        "allow",
        `Expected Owner !admin parallel call #${i} (${parallelOwnerCalls[i].name}) to be allowed, got: ${JSON.stringify(adminResults[i].json)}`
      );
    }

    // 2. !eai (owner_shared): non-owner turn is DENIED, then follow-up Owner turn (even identified via LID only!) is ALLOWED
    bridge.bindToken("tok_owner_shared", {
      sessionId: "ses_eai_1",
      chatJid: "278228098900185@lid",
      isOwner: true,
      isElevated: true,
      ownerOnly: false,
      sessionTier: "owner_shared",
      sandboxDir: sandboxOwner
    });
    const sharedEnv = {
      INTERNAL_BRIDGE_PORT: String(port),
      AGY_SESSION_TOKEN: "tok_owner_shared",
      AGY_SESSION_MODE: "elevated",
      AGY_SANDBOX_DIR: sandboxOwner,
      AGY_BOT_ROOT: botRoot
    };

    // Turn A: non-owner [User] in !eai -> DENY src/, .env, /root/.gemini, edit_file, run_command
    bridge.setTokenTurnSender("tok_owner_shared", {
      senderJid: "6289999999999@s.whatsapp.net",
      senderLid: null,
      senderName: "RegularUser",
      isOwner: false,
      isMod: false,
      botRole: "user"
    });
    for (const toolCall of [
      { name: "read_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
      { name: "read_file", args: { Path: path.join(botRoot, ".env") } },
      { name: "read_file", args: { Path: "/root/.gemini/antigravity-cli/settings.json" } },
      { name: "edit_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
      { name: "run_command", args: { CommandLine: "git status" } }
    ]) {
      const res = await runHookCli({ cwd: botRoot, toolCall }, sharedEnv);
      assert.equal(res.json.decision, "deny", `Expected non-owner turn in !eai to DENY ${toolCall.name}`);
    }

    // Turn B: follow-up Owner turn in !eai (resolved via LID equivalence!) -> ALLOW parallel reads & edit
    bridge.setTokenTurnSender("tok_owner_shared", {
      senderJid: "278228098900185@lid",
      senderLid: "278228098900185@lid",
      senderName: "Owner",
      isOwner: false,
      isMod: false
    });
    const sharedOwnerResults = await Promise.all(
      [
        { name: "read_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
        { name: "read_file", args: { Path: path.join(botRoot, ".env.example") } },
        { name: "edit_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
        { name: "read_file", args: { Path: "/root/.gemini/antigravity-cli/mcp/whatsapp/wa_send_media.json" } }
      ].map((toolCall) => runHookCli({ cwd: botRoot, toolCall }, sharedEnv))
    );
    for (const r of sharedOwnerResults) {
      assert.equal(r.json.decision, "allow", `Expected Owner follow-up turn in !eai to ALLOW, got: ${JSON.stringify(r.json)}`);
    }

    // 3. Sandboxed & Mod Bot (mod_shared) sessions remain 100% deterministically DENIED from src/, .env, /root/.gemini
    bridge.bindToken("tok_sandboxed", {
      sessionId: "ses_sb_1",
      chatJid: "group1@g.us",
      isOwner: false,
      isElevated: false,
      ownerOnly: false,
      sessionTier: "sandboxed",
      sandboxDir: sandboxUser
    });
    bridge.setTokenTurnSender("tok_sandboxed", {
      senderJid: "6287825136146@s.whatsapp.net",
      isOwner: true,
      botRole: "owner"
    });
    const sbEnv = {
      INTERNAL_BRIDGE_PORT: String(port),
      AGY_SESSION_TOKEN: "tok_sandboxed",
      AGY_SESSION_MODE: "sandboxed",
      AGY_SANDBOX_DIR: sandboxUser,
      AGY_BOT_ROOT: botRoot
    };
    for (const target of [
      path.join(botRoot, "src/agent-daemon/feedback-controller.js"),
      path.join(botRoot, ".env"),
      "/root/.gemini/antigravity-cli/settings.json"
    ]) {
      const r = await runHookCli({ cwd: sandboxUser, toolCall: { name: "read_file", args: { Path: target } } }, sbEnv);
      assert.equal(r.json.decision, "deny", `Expected sandboxed session to DENY ${target}`);
    }

    bridge.bindToken("tok_mod", {
      sessionId: "ses_mod_1",
      chatJid: "group1@g.us",
      isOwner: false,
      isElevated: true,
      ownerOnly: false,
      sessionTier: "mod_shared",
      sandboxDir: sandboxMod
    });
    bridge.setTokenTurnSender("tok_mod", {
      senderJid: "6282222222222@s.whatsapp.net",
      isOwner: false,
      isMod: true,
      botRole: "mod"
    });
    const modEnv = {
      INTERNAL_BRIDGE_PORT: String(port),
      AGY_SESSION_TOKEN: "tok_mod",
      AGY_SESSION_MODE: "mod_elevated",
      AGY_SANDBOX_DIR: sandboxMod,
      AGY_BOT_ROOT: botRoot
    };
    for (const target of [
      path.join(botRoot, "src/agent-daemon/feedback-controller.js"),
      path.join(botRoot, ".env"),
      "/root/.gemini/antigravity-cli/settings.json"
    ]) {
      const r = await runHookCli({ cwd: sandboxMod, toolCall: { name: "read_file", args: { Path: target } } }, modEnv);
      assert.equal(r.json.decision, "deny", `Expected mod_shared session to DENY ${target}`);
    }

    // 4. Fail-closed verification: invalid/revoked token in elevated mode MUST deny src/, .env, AND shell!
    const badTokenEnv = {
      INTERNAL_BRIDGE_PORT: String(port),
      AGY_SESSION_TOKEN: "tok_invalid_or_revoked",
      AGY_SESSION_MODE: "elevated",
      AGY_SANDBOX_DIR: sandboxOwner,
      AGY_BOT_ROOT: botRoot
    };
    for (const toolCall of [
      { name: "read_file", args: { Path: path.join(botRoot, "src/agent-daemon/feedback-controller.js") } },
      { name: "read_file", args: { Path: path.join(botRoot, ".env") } },
      { name: "run_command", args: { CommandLine: "git status" } }
    ]) {
      const r = await runHookCli({ cwd: botRoot, toolCall }, badTokenEnv);
      assert.equal(r.json.decision, "deny", `Expected fail-closed DENY on invalid token for ${toolCall.name}`);
    }
  } finally {
    await bridge.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
