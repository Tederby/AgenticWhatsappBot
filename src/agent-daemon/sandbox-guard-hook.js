#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2.2 - Deterministic Per-Turn PreToolUse Security Guard Hook
 *
 * Enforces deterministic RBAC & filesystem boundaries across ALL bot sessions:
 * - Queries BridgeServer `GET /internal/turn-policy` using `AGY_SESSION_TOKEN` so
 *   Elevated Shared (`!eai`) turns from non-owner `[User]` or `[Mod Bot]` are
 *   DETERMINISTICALLY downgraded per-turn (no longer reliant on LLM prompt compliance!).
 * - Fail-closed to `sandboxed` whenever `AGY_SESSION_TOKEN` is set and bridge query fails.
 * - Bot Kitchen Protection (`src/`, `.agents/`, `AGENTS.md`, `package.json`, `ecosystem.config.*`,
 *   `test/`, `.git/`, `logs/`, `.env*`, `data/`, `auth_info/`, `temp/media/`):
 *   100% DENIED (read, write, shell) for both `sandboxed` AND `mod` tiers!
 * - Broad Read-Only outside sandbox (non-secret, non-kitchen) remains ALLOWED for both `sandboxed` & `mod`.
 * - In `owner_shared` sessions (where process cwd is botRoot), non-owner turns (`user` / `mod`)
 *   have `SHELL_TOOLS` and out-of-sandbox `WRITE_TOOLS` strictly DENIED to stop interpreter bypasses.
 * - Reports denials asynchronously to BridgeServer `POST /internal/hook-audit` for audit logs & Owner DM alerts.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WRITE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "delete_file",
  "remove_file",
  "create_file",
  "save_file"
]);

const READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "find_by_name",
  "grep_search"
]);

const SHELL_TOOLS = new Set(["run_command", "bash", "shell"]);

const SENSITIVE_BASENAMES = new Set([
  "ipc.secret",
  "wa-auth.db",
  "wa-auth.db-wal",
  "wa-auth.db-shm",
  "bot.db",
  "bot.db-wal",
  "bot.db-shm",
  "gateway.sock",
  "logged-out.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  ".npmrc",
  ".netrc",
  ".bash_history",
  ".zsh_history",
  ".gitconfig",
  "shadow",
  "gshadow"
]);

function isPathInside(targetPath, basePath) {
  if (!targetPath || !basePath) return false;
  const normTarget = path.resolve(targetPath);
  const normBase = path.resolve(basePath);
  return normTarget === normBase || normTarget.startsWith(normBase + path.sep);
}

/**
 * Resolves a path safely including symlinks even when the target leaf file does not exist yet.
 */
export function resolveRealPathSafe(rawPath, cwd = process.cwd()) {
  if (!rawPath || typeof rawPath !== "string") return null;
  let expanded = rawPath.trim();
  if (!expanded) return null;
  if (expanded === "~" || expanded.startsWith("~/")) {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }
  const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);

  try {
    return fs.realpathSync(abs);
  } catch {
    const tailParts = [];
    let cursor = abs;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tailParts.unshift(path.basename(cursor));
      cursor = parent;
      try {
        const realAncestor = fs.realpathSync(cursor);
        return path.join(realAncestor, ...tailParts);
      } catch {
        // Continue walking up
      }
    }
    return abs;
  }
}

/**
 * Checks whether a candidate path targets the "Bot Kitchen" (bot source code,
 * agent rules/hooks, package manifests, tests, git metadata, or runtime logs).
 * Both `sandboxed` (User) and `mod` (Mod Bot) are 100% forbidden from accessing these!
 * Public `docs/` and non-sensitive paths outside botRoot remain readable.
 */
export function isBotKitchenPath(candidatePath, { botRoot }) {
  if (!candidatePath || !botRoot) return null;
  const norm = path.resolve(candidatePath);
  const resolvedBotRoot = path.resolve(botRoot);
  if (!isPathInside(norm, resolvedBotRoot)) return null;

  // Block listing or inspecting botRoot itself (prevents enumerating kitchen files)
  if (norm === resolvedBotRoot) {
    return "Akses langsung ke root direktori kode bot dilarang (proteksi dapur bot).";
  }

  const kitchenDirs = [
    path.join(resolvedBotRoot, "src"),
    path.join(resolvedBotRoot, ".agents"),
    path.join(resolvedBotRoot, "test"),
    path.join(resolvedBotRoot, ".git"),
    path.join(resolvedBotRoot, "logs")
  ];
  for (const dir of kitchenDirs) {
    if (isPathInside(norm, dir)) {
      return `Akses ke direktori dapur/kode bot ('${path.basename(dir)}/') dilarang secara deterministik.`;
    }
  }

  const kitchenFiles = new Set([
    "agents.md",
    "package.json",
    "package-lock.json",
    "ecosystem.config.cjs",
    "ecosystem.config.js",
    ".gitignore"
  ]);
  if (path.dirname(norm) === resolvedBotRoot && kitchenFiles.has(path.basename(norm).toLowerCase())) {
    return `Akses ke berkas konfigurasi/dapur bot ('${path.basename(norm)}') dilarang secara deterministik.`;
  }

  const announcerAgentsDir = path.join(resolvedBotRoot, "announcer-workspace", ".agents");
  if (isPathInside(norm, announcerAgentsDir)) {
    return "Akses ke konfigurasi internal announcer-workspace/.agents/ dilarang secara deterministik.";
  }

  return null;
}

export function isDeniedPath(
  candidatePath,
  { botRoot, sandboxDir, homeDir = os.homedir(), denyBotKitchen = true } = {}
) {
  if (!candidatePath) return null;
  const norm = path.resolve(candidatePath);
  const base = path.basename(norm).toLowerCase();

  // 1. Sensitive basenames & secret files anywhere
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) {
    return "Akses ke file .env dilarang pada mode non-owner.";
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return `Akses ke file sensitif '${base}' dilarang pada mode non-owner.`;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return `Akses ke private key/certificate '${base}' dilarang pada mode non-owner.`;
  }

  // 2. Host credentials & personal agy data
  const deniedHostDirs = [
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".gnupg"),
    path.join(homeDir, ".gemini"),
    path.join(homeDir, ".aws"),
    path.join(homeDir, ".config", "gh"),
    "/root/.ssh",
    "/root/.gnupg",
    "/root/.gemini",
    "/root/.aws",
    "/etc/sudoers.d"
  ];
  for (const dir of deniedHostDirs) {
    if (isPathInside(norm, dir)) {
      return `Akses ke direktori sensitif '${dir}' dilarang pada mode non-owner.`;
    }
  }
  if (norm === "/etc/shadow" || norm === "/etc/gshadow" || norm === "/etc/sudoers") {
    return `Akses ke '${norm}' dilarang pada mode non-owner.`;
  }
  if (/^\/proc\/[^/]+\/environ$/i.test(norm)) {
    return "Akses ke /proc/*/environ dilarang pada mode non-owner.";
  }

  // 3. Bot runtime data, auth_info, raw temp/media (cross-chat), OTHER sessions' sandboxes, & Bot Kitchen
  if (botRoot) {
    const resolvedBotRoot = path.resolve(botRoot);
    const botDeniedDirs = [
      path.join(resolvedBotRoot, "data"),
      path.join(resolvedBotRoot, "auth_info"),
      path.join(resolvedBotRoot, "temp", "media")
    ];
    for (const dir of botDeniedDirs) {
      if (isPathInside(norm, dir)) {
        return "Akses ke data runtime / kredensial / media mentah bot dilarang pada mode non-owner.";
      }
    }

    if (denyBotKitchen) {
      const kitchenDeny = isBotKitchenPath(norm, { botRoot: resolvedBotRoot });
      if (kitchenDeny) return kitchenDeny;
    }

    const sessionsRoot = path.join(resolvedBotRoot, "sandbox", "sessions");
    if (isPathInside(norm, sessionsRoot)) {
      if (norm === sessionsRoot) {
        return "Listing direktori sandbox/sessions (sesi grup lain) dilarang pada mode non-owner.";
      }
      if (!sandboxDir || !isPathInside(norm, sandboxDir)) {
        return "Akses ke direktori sandbox milik sesi/grup lain dilarang pada mode non-owner.";
      }
    }

    const announcerSessionsRoot = path.join(resolvedBotRoot, "announcer-workspace", "sessions");
    if (isPathInside(norm, announcerSessionsRoot)) {
      if (norm === announcerSessionsRoot || !sandboxDir || !isPathInside(norm, sandboxDir)) {
        return "Akses ke direktori sesi Announcer milik user lain dilarang secara deterministik.";
      }
    }

    const announcerRuntimeRoot = path.join(resolvedBotRoot, "announcer-workspace", "runtime");
    if (isPathInside(norm, announcerRuntimeRoot)) {
      if (norm === announcerRuntimeRoot || !sandboxDir || !isPathInside(norm, sandboxDir)) {
        return "Akses ke direktori runtime Announcer lain dilarang secara deterministik.";
      }
    }
  }

  return null;
}

function extractPathsFromArgs(args) {
  if (!args || typeof args !== "object") return [];
  const keys = [
    "Path",
    "path",
    "TargetFile",
    "targetFile",
    "FilePath",
    "filePath",
    "DirectoryPath",
    "directoryPath",
    "SearchPath",
    "searchPath",
    "SearchDirectory",
    "searchDirectory",
    "AbsolutePath",
    "absolutePath"
  ];
  const found = [];
  for (const k of keys) {
    if (typeof args[k] === "string" && args[k].trim()) {
      found.push(args[k].trim());
    }
  }
  return found;
}

function evaluateShellCommand(
  commandLine,
  { cwd, botRoot, sandboxDir, bridgePort = "39173", denyBotKitchen = true }
) {
  const cmd = String(commandLine || "").trim();
  if (!cmd) return { decision: "allow" };

  // 1. Block env / token exfiltration commands
  if (
    /(^|[;&|]\s*)(env|printenv|set)(\s|$|[;&|])/.test(cmd) ||
    /\bexport\s+-p\b/.test(cmd) ||
    /\/proc\/[^/\s]+\/environ\b/i.test(cmd) ||
    /\bAGY_SESSION_TOKEN\b/.test(cmd) ||
    /\bIPC_SHARED_SECRET\b/.test(cmd) ||
    /\bprocess\.env\b/.test(cmd) ||
    /\bos\.environ\b/.test(cmd)
  ) {
    return {
      decision: "deny",
      reason: "Membaca environment/token proses dilarang pada mode non-owner."
    };
  }

  // 1b. Block loopback / internal bridge / cloud metadata SSRF access from shell
  const safeBridgePort = String(bridgePort || "39173").replace(/\D/g, "") || "39173";
  const loopbackPatterns = [
    /(?:https?:\/\/|@|\/\/|\s|^)(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|169\.254\.169\.254)(?:[:/\s'"]|$)/i,
    new RegExp(`:${safeBridgePort}\\b`),
    /\bINTERNAL_BRIDGE_PORT\b/
  ];
  for (const pat of loopbackPatterns) {
    if (pat.test(cmd)) {
      return {
        decision: "deny",
        reason: "Akses jaringan ke localhost / layanan internal host diblokir pada mode non-owner."
      };
    }
  }

  // 2. Block symlinks (prevents symlink escape to .env / data/ / src/)
  if (/\bln\s+-[a-zA-Z]*s\b/.test(cmd)) {
    return {
      decision: "deny",
      reason: "Pembuatan symlink (ln -s) dilarang pada mode non-owner."
    };
  }

  // 3. Block sensitive file/path patterns referenced anywhere in shell command
  const sensitiveShellPatterns = [
    /(^|[\s/'":=])\.env(\.[a-zA-Z0-9_-]+)?($|[\s/'":;])/,
    /\bwa-auth\.db\b/i,
    /\bbot\.db\b/i,
    /\bipc\.secret\b/i,
    /\bgateway\.sock\b/i,
    /\blogged-out\.json\b/i,
    /(^|[\s/'"])auth_info(\/|$|\s)/,
    /(^|[\s/'"])temp\/media(\/|$|\s)/,
    /\/\.ssh(\/|$|\s)/,
    /\/\.gnupg(\/|$|\s)/,
    /\/\.gemini(\/|$|\s)/,
    /\/\.aws(\/|$|\s)/,
    /\/etc\/(shadow|gshadow|sudoers)\b/,
    /\.(bash|zsh)_history\b/,
    /\bid_(rsa|ed25519|ecdsa|dsa)\b/
  ];
  for (const pat of sensitiveShellPatterns) {
    if (pat.test(cmd)) {
      return {
        decision: "deny",
        reason: "Perintah shell mencoba mengakses path/file rahasia yang diblokir pada mode non-owner."
      };
    }
  }

  // 3b. Block Bot Kitchen paths (source code, rules, hooks, git, logs, manifests)
  if (denyBotKitchen && botRoot) {
    const resolvedBotRoot = path.resolve(botRoot);
    const kitchenDirs = ["src", ".agents", "test", ".git", "logs", "data", "auth_info"];
    for (const kd of kitchenDirs) {
      const fullKitchen = path.join(resolvedBotRoot, kd);
      if (cmd.includes(fullKitchen)) {
        return {
          decision: "deny",
          reason: `Akses shell ke dapur bot ('${kd}/') dilarang secara deterministik.`
        };
      }
    }
    const kitchenRelativePatterns = [
      /(^|[\s/'"])(?:\.\.\/)+src(\/|$|\s)/,
      /(^|[\s/'"])(?:\.\.\/)+\.agents(\/|$|\s)/,
      /(^|[\s/'"])(?:\.\.\/)+data(\/|$|\s)/,
      /(^|[\s/'"])(?:\.\.\/)+logs(\/|$|\s)/,
      /(^|[\s/'"])(?:\.\.\/)+\.git(\/|$|\s)/,
      /\bAGENTS\.md\b/,
      /\becosystem\.config\.(cjs|js)\b/
    ];
    for (const pat of kitchenRelativePatterns) {
      if (pat.test(cmd)) {
        return {
          decision: "deny",
          reason: "Akses shell ke kode/konfigurasi dapur bot dilarang secara deterministik."
        };
      }
    }
  }

  // Block accessing botRoot/data directly & peeking other sandbox sessions
  if (botRoot) {
    const dataPath = path.join(path.resolve(botRoot), "data");
    if (cmd.includes(dataPath) || /(^|[\s/'"])\.\.\/.*data(\/|$|\s)/.test(cmd)) {
      return {
        decision: "deny",
        reason: "Akses ke direktori data/ bot dilarang pada mode non-owner."
      };
    }
    const sessionsMatch = cmd.match(/sandbox\/sessions\/([a-zA-Z0-9_-]+)/g);
    if (sessionsMatch && sandboxDir) {
      const ownBase = path.basename(path.resolve(sandboxDir));
      for (const m of sessionsMatch) {
        const targetSession = m.split("/").pop();
        if (targetSession !== ownBase) {
          return {
            decision: "deny",
            reason: "Akses ke folder sandbox milik sesi lain dilarang pada mode non-owner."
          };
        }
      }
    }
  }

  // 4. Block destructive / system admin commands
  const blockedAdminPatterns = [
    /\b(pm2|systemctl|service|apt|apt-get|dpkg|shutdown|reboot|mkfs|dd|shred|wipefs|iptables|ufw)\b/,
    /\b(chmod|chown|chgrp|useradd|usermod|passwd)\b/,
    /\b(kill|pkill|killall)\b/,
    /\bgit\s+(push|commit|checkout|reset|clean|rebase|merge|pull)\b/,
    /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\s+\/(?!tmp\/)/
  ];
  for (const pat of blockedAdminPatterns) {
    if (pat.test(cmd)) {
      return {
        decision: "deny",
        reason: "Perintah administratif/destruktif dilarang pada mode non-owner."
      };
    }
  }

  // 5. Block shell redirections or writes targeting paths outside sandboxDir (and outside /tmp & /dev/null)
  const redirectMatches = [...cmd.matchAll(/(?:^|[^0-9])(?:>>?|tee(?:\s+-a)?)\s+([^\s;|&]+)/g)];
  for (const m of redirectMatches) {
    const rawTarget = m[1].replace(/^['"]|['"]$/g, "");
    if (rawTarget === "/dev/null" || rawTarget.startsWith("/dev/")) continue;
    const realTarget = resolveRealPathSafe(rawTarget, cwd);
    if (
      realTarget &&
      !isPathInside(realTarget, sandboxDir) &&
      !isPathInside(realTarget, "/tmp")
    ) {
      return {
        decision: "deny",
        reason: `Menulis/redirect ke '${rawTarget}' di luar sandbox sesi dilarang pada mode non-owner.`
      };
    }
  }

  // 6. Block mutating file commands (rm/mv/cp/touch/mkdir/sed -i) with explicit target outside sandbox
  const mutatingCmdPattern = /\b(rm|mv|cp|touch|mkdir|rmdir|truncate)\b|\bsed\s+-[a-zA-Z]*i/;
  if (mutatingCmdPattern.test(cmd)) {
    const tokens = cmd.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) || [];
    for (const tok of tokens) {
      const clean = tok.replace(/^['"]|['"]$/g, "");
      if (clean.startsWith("-") || !clean.includes("/")) continue;
      if (clean === "/dev/null" || clean.startsWith("/tmp/")) continue;
      if (/\bcp\b/.test(cmd) && tok !== tokens[tokens.length - 1]) continue;
      const realTarget = resolveRealPathSafe(clean, cwd);
      if (realTarget && !isPathInside(realTarget, sandboxDir) && !isPathInside(realTarget, "/tmp")) {
        return {
          decision: "deny",
          reason: `Operasi modifikasi file '${clean}' di luar sandbox sesi dilarang pada mode non-owner.`
        };
      }
    }
  }

  return { decision: "allow" };
}

/**
 * Pure policy evaluator for PreToolUse hook payloads.
 *
 * Accepts an optional `livePolicy` fetched dynamically from BridgeServer `/internal/turn-policy`:
 *   { effectiveTier: "owner" | "mod" | "sandboxed", sessionTier, sandboxDir, botRoot, allowShell, denyBotKitchen }
 */
export function evaluateToolPolicy(payload, env = process.env, livePolicy = null) {
  const rawMode = String(env.AGY_SESSION_MODE || "").trim().toLowerCase();

  // Regular personal `agy` CLI usage outside the bot (no AGY_SESSION_MODE and no AGY_SESSION_TOKEN)
  if (!livePolicy && !rawMode && !env.AGY_SESSION_TOKEN) {
    return { decision: "allow" };
  }

  let effectiveTier;
  let sessionTier;
  if (livePolicy && livePolicy.effectiveTier) {
    effectiveTier = String(livePolicy.effectiveTier).toLowerCase();
    sessionTier = String(livePolicy.sessionTier || effectiveTier).toLowerCase();
  } else if (rawMode === "elevated") {
    // Direct unit-test invocation without AGY_SESSION_TOKEN; CLI entrypoint always queries bridge (fail-closed)
    effectiveTier = env.AGY_SESSION_TOKEN ? "sandboxed" : "owner";
    sessionTier = "owner_admin";
  } else if (rawMode === "mod_elevated") {
    effectiveTier = "mod";
    sessionTier = "mod_shared";
  } else if (rawMode === "announcer_setup") {
    effectiveTier = "announcer_setup";
    sessionTier = "announcer_setup";
  } else if (rawMode === "announcer_runtime") {
    effectiveTier = "announcer_runtime";
    sessionTier = "announcer_runtime";
  } else if (rawMode === "sandboxed") {
    effectiveTier = "sandboxed";
    sessionTier = "sandboxed";
  } else {
    // Unknown mode with AGY_SESSION_TOKEN -> fail-closed
    effectiveTier = env.AGY_SESSION_TOKEN ? "sandboxed" : "owner";
    sessionTier = effectiveTier;
  }

  // Only verified Owner turn in an Owner elevated session gets full unrestricted host access
  if (effectiveTier === "owner") {
    return { decision: "allow" };
  }

  const toolName = String(payload?.toolCall?.name || "").trim().toLowerCase();
  const args = payload?.toolCall?.args || {};
  const sandboxDir = livePolicy?.sandboxDir
    ? path.resolve(livePolicy.sandboxDir)
    : env.AGY_SANDBOX_DIR
    ? path.resolve(env.AGY_SANDBOX_DIR)
    : path.resolve(payload?.cwd || process.cwd());
  const cwd = payload?.cwd || sandboxDir;
  const botRoot = livePolicy?.botRoot
    ? path.resolve(livePolicy.botRoot)
    : env.AGY_BOT_ROOT
    ? path.resolve(env.AGY_BOT_ROOT)
    : null;
  const roMode = String(env.AGY_RO_MODE || "broad").trim().toLowerCase();
  const roPaths = String(env.AGY_RO_PATHS || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));
  const homeDir = env.HOME || os.homedir();
  const denyBotKitchen = livePolicy?.denyBotKitchen !== false;

  // CRITICAL: Inside an Owner Shared (`owner_shared` / `!eai`) process (whose cwd is botRoot),
  // non-owner turns MUST NEVER execute shell commands or write files (prevents interpreter escape
  // and enforces deterministic Owner-Approval Gate!).
  if (sessionTier === "owner_shared") {
    if (SHELL_TOOLS.has(toolName)) {
      return {
        decision: "deny",
        reason:
          "Owner-Approval Gate (Deterministik): Eksekusi perintah shell diblokir pada turn non-owner di sesi Elevated Shared. Tunggu persetujuan eksplisit dari [Owner Bot]."
      };
    }
    if (WRITE_TOOLS.has(toolName) && effectiveTier === "sandboxed") {
      return {
        decision: "deny",
        reason:
          "Owner-Approval Gate (Deterministik): Penulisan/edit file diblokir pada turn [User] di sesi Elevated Shared. Tunggu persetujuan eksplisit dari [Owner Bot]."
      };
    }
  }

  // CRITICAL: `announcer_setup` & `announcer_runtime` deterministically block free shell tools
  // (all source testing, target scanning, job CRUD, and publishing must go through validated MCP tools).
  if (
    effectiveTier === "announcer_setup" ||
    effectiveTier === "announcer_runtime" ||
    sessionTier === "announcer_setup" ||
    sessionTier === "announcer_runtime"
  ) {
    if (SHELL_TOOLS.has(toolName)) {
      return {
        decision: "deny",
        reason:
          "Keamanan Announcer (Deterministik): Eksekusi shell bebas diblokir pada tier announcer. Gunakan MCP tools khusus announcer (wa_announcer_*)."
      };
    }
  }

  // 1. Write / Edit / Delete tools -> strictly inside sandboxDir (never bot kitchen / outside sandbox)
  if (WRITE_TOOLS.has(toolName)) {
    const paths = extractPathsFromArgs(args);
    if (paths.length === 0) {
      return {
        decision: "deny",
        reason: "Target path tidak terdeteksi untuk operasi tulis pada mode non-owner."
      };
    }
    for (const raw of paths) {
      const real = resolveRealPathSafe(raw, cwd);
      const denied = isDeniedPath(real, { botRoot, sandboxDir, homeDir, denyBotKitchen });
      if (denied) return { decision: "deny", reason: denied };
      if (!isPathInside(real, sandboxDir)) {
        return {
          decision: "deny",
          reason: `Mode ${effectiveTier} hanya mengizinkan penulisan di dalam folder sandbox sesi (${sandboxDir}).`
        };
      }
    }
    return { decision: "allow" };
  }

  // 2. Read / List / Find / Grep tools -> Broad Read-Only (outside sandbox OK!) + Strict Secrets & Bot Kitchen Denylist
  if (READ_TOOLS.has(toolName)) {
    const paths = extractPathsFromArgs(args);
    for (const raw of paths) {
      const absCandidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
      const real = resolveRealPathSafe(raw, cwd);

      const deniedAbs = isDeniedPath(absCandidate, { botRoot, sandboxDir, homeDir, denyBotKitchen });
      if (deniedAbs) return { decision: "deny", reason: deniedAbs };

      const deniedReal = isDeniedPath(real, { botRoot, sandboxDir, homeDir, denyBotKitchen });
      if (deniedReal) return { decision: "deny", reason: deniedReal };

      if (roMode === "curated") {
        const allowed =
          isPathInside(real, sandboxDir) ||
          isPathInside(real, "/tmp") ||
          roPaths.some((base) => isPathInside(real, base));
        if (!allowed) {
          return {
            decision: "deny",
            reason: `Path '${raw}' berada di luar daftar direktori read-only yang diizinkan.`
          };
        }
      }
    }
    return { decision: "allow" };
  }

  // 3. Shell / Command execution
  if (SHELL_TOOLS.has(toolName)) {
    if (livePolicy?.allowShell === false) {
      return {
        decision: "deny",
        reason: "Eksekusi shell dinonaktifkan untuk turn ini berdasarkan kebijakan keamanan."
      };
    }
    const commandLine = args.CommandLine || args.command || args.cmd || "";
    return evaluateShellCommand(commandLine, {
      cwd,
      botRoot,
      sandboxDir,
      bridgePort: env.INTERNAL_BRIDGE_PORT || "39173",
      denyBotKitchen
    });
  }

  // 4. All other tools (MCP tools enforced server-side by BridgeServer, search_web, etc.)
  return { decision: "allow" };
}

async function fetchLiveTurnPolicy(env) {
  const token = String(env.AGY_SESSION_TOKEN || "").trim();
  if (!token) return null;
  const port = String(env.INTERNAL_BRIDGE_PORT || "39173").replace(/\D/g, "") || "39173";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 400);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/internal/turn-policy`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok ? data : null;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function reportHookDenial(env, payload, result) {
  const token = String(env.AGY_SESSION_TOKEN || "").trim();
  if (!token) return;
  const port = String(env.INTERNAL_BRIDGE_PORT || "39173").replace(/\D/g, "") || "39173";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const toolName = String(payload?.toolCall?.name || "unknown");
    const args = payload?.toolCall?.args || {};
    const targetSummary =
      args.Path || args.path || args.TargetFile || args.CommandLine || args.command || "";
    await fetch(`http://127.0.0.1:${port}/internal/hook-audit`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        toolName,
        target: String(targetSummary).slice(0, 180),
        reason: result.reason || "denied_by_hook"
      }),
      signal: controller.signal
    });
  } catch {
    // Never block hook output on audit reporting failures
  } finally {
    clearTimeout(timer);
  }
}

// CLI Entrypoint when invoked by agy PreToolUse hook
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let raw = "";
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", (chunk) => {
    raw += chunk;
  });
  process.stdin.on("end", async () => {
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {};
      let livePolicy = null;
      if (process.env.AGY_SESSION_TOKEN) {
        livePolicy = await fetchLiveTurnPolicy(process.env);
        if (!livePolicy) {
          // Fail-closed: if bridge policy query fails on a bot process, force strictest sandboxed mode
          livePolicy = {
            effectiveTier: "sandboxed",
            sessionTier: "sandboxed",
            denyBotKitchen: true,
            allowShell: true
          };
        }
      }
      const result = evaluateToolPolicy(payload, process.env, livePolicy);
      if (result.decision === "deny" && process.env.AGY_SESSION_TOKEN) {
        await reportHookDenial(process.env, payload, result);
      }
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch (err) {
      if (
        process.env.AGY_SESSION_TOKEN ||
        ["sandboxed", "mod_elevated", "announcer_setup", "announcer_runtime"].includes(
          String(process.env.AGY_SESSION_MODE || "").toLowerCase()
        )
      ) {
        process.stdout.write(
          JSON.stringify({ decision: "deny", reason: `Sandbox guard hook error: ${err.message}` }) + "\n"
        );
      } else {
        process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
      }
    }
  });
}
