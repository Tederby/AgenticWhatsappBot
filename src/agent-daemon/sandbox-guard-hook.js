#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2.1 - Deterministic PreToolUse Security Guard Hook
 *
 * Enforces "Broad Read-Only + Strict Denylist & Sandbox-Only Writes" for group sandboxed sessions:
 * - No-op ALLOW when AGY_SESSION_MODE !== "sandboxed" (never impacts Owner elevated or personal agy chats).
 * - Resolves symlinks via fs.realpathSync (including walking up missing leaf files) to stop symlink escapes.
 * - Blocks ALL reads/writes/shell access to sensitive secrets, host credentials, other sessions, and temp/media/.
 * - Restricts ALL file write/edit/delete operations strictly to AGY_SANDBOX_DIR (with path.sep boundary).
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
    // Walk up until an existing ancestor is found, resolve its realpath, then append the missing tail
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

export function isDeniedPath(candidatePath, { botRoot, sandboxDir, homeDir = os.homedir() }) {
  if (!candidatePath) return null;
  const norm = path.resolve(candidatePath);
  const base = path.basename(norm).toLowerCase();

  // 1. Sensitive basenames & secret files anywhere
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) {
    return "Akses ke file .env dilarang pada mode sandboxed.";
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return `Akses ke file sensitif '${base}' dilarang pada mode sandboxed.`;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return `Akses ke private key/certificate '${base}' dilarang pada mode sandboxed.`;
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
      return `Akses ke direktori sensitif '${dir}' dilarang pada mode sandboxed.`;
    }
  }
  if (norm === "/etc/shadow" || norm === "/etc/gshadow" || norm === "/etc/sudoers") {
    return `Akses ke '${norm}' dilarang pada mode sandboxed.`;
  }
  if (/^\/proc\/[^/]+\/environ$/i.test(norm)) {
    return "Akses ke /proc/*/environ dilarang pada mode sandboxed.";
  }

  // 3. Bot runtime data, auth_info, raw temp/media (cross-chat), and OTHER sessions' sandboxes
  if (botRoot) {
    const resolvedBotRoot = path.resolve(botRoot);
    const botDeniedDirs = [
      path.join(resolvedBotRoot, "data"),
      path.join(resolvedBotRoot, "auth_info"),
      path.join(resolvedBotRoot, "temp", "media")
    ];
    for (const dir of botDeniedDirs) {
      if (isPathInside(norm, dir)) {
        return "Akses ke data runtime / kredensial / media mentah bot dilarang pada mode sandboxed.";
      }
    }

    const sessionsRoot = path.join(resolvedBotRoot, "sandbox", "sessions");
    if (isPathInside(norm, sessionsRoot)) {
      // Allow reading/writing strictly inside OWN sandboxDir; block listing sessionsRoot or peeking other sessions
      if (norm === sessionsRoot) {
        return "Listing direktori sandbox/sessions (sesi grup lain) dilarang pada mode sandboxed.";
      }
      if (!sandboxDir || !isPathInside(norm, sandboxDir)) {
        return "Akses ke direktori sandbox milik sesi/grup lain dilarang pada mode sandboxed.";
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

function evaluateShellCommand(commandLine, { cwd, botRoot, sandboxDir, bridgePort = "39173" }) {
  const cmd = String(commandLine || "").trim();
  if (!cmd) return { decision: "allow" };

  // 1. Block env / token exfiltration commands
  if (
    /(^|[;&|]\s*)(env|printenv)(\s|$|[;&|])/.test(cmd) ||
    /\bexport\s+-p\b/.test(cmd) ||
    /\/proc\/[^/\s]+\/environ\b/i.test(cmd) ||
    /\bAGY_SESSION_TOKEN\b/.test(cmd) ||
    /\bIPC_SHARED_SECRET\b/.test(cmd)
  ) {
    return {
      decision: "deny",
      reason: "Membaca environment/token proses dilarang pada mode sandboxed."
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
        reason: "Akses jaringan ke localhost / layanan internal host diblokir pada mode sandboxed."
      };
    }
  }

  // 2. Block symlinks (prevents symlink escape to .env / data/)
  if (/\bln\s+-[a-zA-Z]*s\b/.test(cmd)) {
    return {
      decision: "deny",
      reason: "Pembuatan symlink (ln -s) dilarang pada mode sandboxed."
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
        reason: "Perintah shell mencoba mengakses path/file rahasia yang diblokir pada mode sandboxed."
      };
    }
  }

  // Block accessing botRoot/data directly
  if (botRoot) {
    const dataPath = path.join(path.resolve(botRoot), "data");
    if (cmd.includes(dataPath) || /(^|[\s/'"])\.\.\/.*data(\/|$|\s)/.test(cmd)) {
      return {
        decision: "deny",
        reason: "Akses ke direktori data/ bot dilarang pada mode sandboxed."
      };
    }
    // Block peeking other sandbox sessions
    const sessionsMatch = cmd.match(/sandbox\/sessions\/([a-zA-Z0-9_-]+)/g);
    if (sessionsMatch && sandboxDir) {
      const ownBase = path.basename(path.resolve(sandboxDir));
      for (const m of sessionsMatch) {
        const targetSession = m.split("/").pop();
        if (targetSession !== ownBase) {
          return {
            decision: "deny",
            reason: "Akses ke folder sandbox milik sesi lain dilarang pada mode sandboxed."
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
    /\bgit\s+(push|reset\s+--hard|clean\s+-[a-zA-Z]*f)/,
    /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\s+\/(?!tmp\/)/
  ];
  for (const pat of blockedAdminPatterns) {
    if (pat.test(cmd)) {
      return {
        decision: "deny",
        reason: "Perintah administratif/destruktif dilarang pada mode sandboxed."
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
        reason: `Menulis/redirect ke '${rawTarget}' di luar sandbox sesi dilarang pada mode sandboxed.`
      };
    }
  }

  // 6. Block mutating file commands (rm/mv/cp/touch/mkdir/sed -i) with explicit absolute or parent-escape target outside sandbox
  const mutatingCmdPattern = /\b(rm|mv|cp|touch|mkdir|rmdir|truncate)\b|\bsed\s+-[a-zA-Z]*i/;
  if (mutatingCmdPattern.test(cmd)) {
    const tokens = cmd.match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) || [];
    for (const tok of tokens) {
      const clean = tok.replace(/^['"]|['"]$/g, "");
      if (clean.startsWith("-") || !clean.includes("/")) continue;
      if (clean === "/dev/null" || clean.startsWith("/tmp/")) continue;
      // For `cp <src> <dest>`, reading from outside sandbox into sandbox is fine — only block if dest (or target) is outside
      if (/\bcp\b/.test(cmd) && tok !== tokens[tokens.length - 1]) continue;
      const realTarget = resolveRealPathSafe(clean, cwd);
      if (realTarget && !isPathInside(realTarget, sandboxDir) && !isPathInside(realTarget, "/tmp")) {
        return {
          decision: "deny",
          reason: `Operasi modifikasi file '${clean}' di luar sandbox sesi dilarang pada mode sandboxed.`
        };
      }
    }
  }

  return { decision: "allow" };
}

/**
 * Pure policy evaluator for PreToolUse hook payloads.
 */
export function evaluateToolPolicy(payload, env = process.env) {
  const mode = String(env.AGY_SESSION_MODE || "").trim().toLowerCase();
  // No-op allow for elevated Owner sessions and regular non-bot agy CLI usage
  if (mode !== "sandboxed") {
    return { decision: "allow" };
  }

  const toolName = String(payload?.toolCall?.name || "").trim().toLowerCase();
  const args = payload?.toolCall?.args || {};
  const cwd = payload?.cwd || env.AGY_SANDBOX_DIR || process.cwd();
  const sandboxDir = env.AGY_SANDBOX_DIR ? path.resolve(env.AGY_SANDBOX_DIR) : path.resolve(cwd);
  const botRoot = env.AGY_BOT_ROOT ? path.resolve(env.AGY_BOT_ROOT) : null;
  const roMode = String(env.AGY_RO_MODE || "broad").trim().toLowerCase();
  const roPaths = String(env.AGY_RO_PATHS || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));
  const homeDir = env.HOME || os.homedir();

  // 1. Write / Edit / Delete tools -> strictly inside AGY_SANDBOX_DIR
  if (WRITE_TOOLS.has(toolName)) {
    const paths = extractPathsFromArgs(args);
    if (paths.length === 0) {
      return {
        decision: "deny",
        reason: "Target path tidak terdeteksi untuk operasi tulis pada mode sandboxed."
      };
    }
    for (const raw of paths) {
      const real = resolveRealPathSafe(raw, cwd);
      const denied = isDeniedPath(real, { botRoot, sandboxDir, homeDir });
      if (denied) return { decision: "deny", reason: denied };
      if (!isPathInside(real, sandboxDir)) {
        return {
          decision: "deny",
          reason: `Mode sandboxed hanya mengizinkan penulisan di dalam folder sandbox sesi (${sandboxDir}).`
        };
      }
    }
    return { decision: "allow" };
  }

  // 2. Read / List / Find / Grep tools -> Broad Read-Only (or Curated) + Strict Denylist
  if (READ_TOOLS.has(toolName)) {
    const paths = extractPathsFromArgs(args);
    for (const raw of paths) {
      const absCandidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
      const real = resolveRealPathSafe(raw, cwd);

      const deniedAbs = isDeniedPath(absCandidate, { botRoot, sandboxDir, homeDir });
      if (deniedAbs) return { decision: "deny", reason: deniedAbs };

      const deniedReal = isDeniedPath(real, { botRoot, sandboxDir, homeDir });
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
    const commandLine = args.CommandLine || args.command || args.cmd || "";
    return evaluateShellCommand(commandLine, {
      cwd,
      botRoot,
      sandboxDir,
      bridgePort: env.INTERNAL_BRIDGE_PORT || "39173"
    });
  }

  // 4. All other tools (e.g. MCP tools enforced server-side by BridgeServer, search_web, etc.)
  return { decision: "allow" };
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
  process.stdin.on("end", () => {
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const result = evaluateToolPolicy(payload, process.env);
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch (err) {
      // Fail-closed in sandboxed mode on malformed hook input; allow otherwise
      if (String(process.env.AGY_SESSION_MODE || "").toLowerCase() === "sandboxed") {
        process.stdout.write(
          JSON.stringify({ decision: "deny", reason: `Sandbox guard hook error: ${err.message}` }) + "\n"
        );
      } else {
        process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
      }
    }
  });
}
