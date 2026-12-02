import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateToolPolicy } from "../src/agent-daemon/sandbox-guard-hook.js";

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
