# AgenticWhatsappBot v2.2 — RBAC, Mod Bot, Control Plane, Approval Gate & Security Hardening

> **Status:** Authoritative Reference  
> **Key Modules:** `src/shared/rbac.js`, `src/agent-daemon/sandbox-guard-hook.js`, `src/agent-daemon/bridge-server.js`, `src/agent-daemon/approval-gate.js`, `src/agent-daemon/router.js`, `src/agent-daemon/owner-alerts.js`, `src/agent-daemon/agy-pool.js`, `src/agent-daemon/usage.js`, `src/shared/db.js`, `src/mcp/wa-mcp-server.js`

---

## 1. Two-Axis RBAC Model (Strict Separation of Duties)

Permissions are split orthogonally across **two independent axes**:

1. **Bot Role (Global / Scoped on the Bot — `src/shared/rbac.js`):**
   - **`user` (Tier 0):** Regular participant; runs in `sandboxed` (`📦`) mode locked to the active chat.
   - **`mod` (Tier 1 — Mod Bot):** Operational moderator managed live by the Owner in SQLite `bot_roles` (`!mod add/scope/remove` or `wa_admin_roles`; also supports static fallback via `MOD_JIDS`/`MOD_LIDS` in `.env`). Scoped either `global` (all chats **except the Owner's private DM**) or `chats` (explicit list of allowed JIDs). Granted `!eai`/`!eagent` (`mod_shared` `🛡️`) and broad read-only outside sandbox, while **100% deterministically barred from the Bot Kitchen, writes outside `sandboxDir`, `!admin`/`!sadmin`/`!sudo`/`--elevated`, Owner-only settings, killing Owner Elevated sessions, and the Owner's private DM**.
   - **`owner` (Tier 2 — Owner Bot):** Immutable root of trust sourced strictly from `.env` (`OWNER_JIDS` / `OWNER_LIDS`) expanded via `lid_map`. Cannot be demoted or blocked via SQLite or WhatsApp commands.
2. **WhatsApp Group Role (Verified Live Per Turn via `sock.groupMetadata`):**
   - `member` vs. `admin` / `superadmin`.
   - Native WhatsApp group moderation (`wa_group_admin` and group `wa_pin_message`) **always requires BOTH the active turn sender AND the bot to be live WhatsApp Group Admins** (`forceRefresh: true`) in the target group—even when invoked cross-group from DM by Owner or Mod Bot.

---

## 2. Permission Matrix (User vs. Group Admin vs. Mod Bot vs. Owner Bot)

| Capability / Tool | User | Group Admin (WA) | Mod Bot (`mod`) | Owner Bot (`owner`) |
| :--- | :---: | :---: | :---: | :---: |
| `!ai` / `!agent` (`sandboxed` `📦`) | ✅ Active chat | ✅ Active chat | ✅ Active chat | ✅ Active chat |
| `!eai` / `!eagent` | ❌ `🔒` | ❌ `🔒` | ✅ `mod_shared` (`🛡️`, in scope) | ✅ `owner_shared` (`🔓`) |
| `!sadmin` / `!sudo` | ❌ `🔒` | ❌ `🔒` | ❌ `🔒` | ✅ `owner_shared` (`🔓`) |
| `!admin` / `!agent --elevated` | ❌ `🔒` | ❌ `🔒` | ❌ `🔒` | ✅ `owner_admin` (`🔒`) |
| Read non-sensitive files outside sandbox | ✅ (RO) | ✅ (RO) | ✅ (RO, **non-kitchen**) | ✅ Full |
| Read/Write **Bot Kitchen** (`src/`, `.agents/`, `AGENTS.md`, `package.json`, `package-lock.json`, `ecosystem.config.*`, `test/`, `.git/`, `logs/`, `.gitignore`, `.env*`, `data/`, `auth_info/`, `temp/media/`) | ❌ DENY | ❌ DENY | ❌ **100% DENY** | ✅ (`!admin` / Owner turn; `.env`/`data/` protected by policy) |
| Write files outside `sandbox/sessions/<id>` | ❌ DENY | ❌ DENY | ❌ **100% DENY** | ✅ (Owner turn) |
| `wa_list_chats` / `wa_list_groups` / `!chats` / `!groups` | ❌ `403` | ❌ `403` | 🟨 Mod scope (**Owner DM hidden**) | ✅ All chats/groups |
| `wa_status` / `!status` / `!sessions` | ❌ `403` | ❌ `403` | 🟨 Redacted summary + in-scope sessions | ✅ Full telemetry |
| `!usage [refresh\|raw]` | ❌ | ❌ | ✅ `agy` quota (RO, 30s cache, audited) | ✅ `agy` quota (RO, 30s cache, audited) |
| `!mute` / `!unmute` / `!groupstatus` / `!trigger` (`--chat <jid>`) | ❌ | 🟨 `!trigger` in own group | 🟨 In-scope chats (never Owner DM) | ✅ All chats |
| `!blockuser` / `!unblockuser` | ❌ | ❌ | 🟨 Regular users only (cannot block Owner/Mod) | ✅ All non-owners |
| `!end` / `!cancel` / `wa_admin_sessions` | 🟨 Own session | 🟨 Own session | 🟨 User/Mod sessions in scope (cannot kill Owner Elevated) | ✅ All sessions |
| `wa_memory_*` / `!memory` (cross-chat via `chatJid`/`--chat`) | 🟨 Active chat | 🟨 + `protected` in own group | 🟨 In-scope chats (+ `protected`) | ✅ All chats |
| `wa_schedule_*` / `!schedules` (cross-chat) | 🟨 Active chat, own | 🟨 + cancel in own group | 🟨 In-scope chats | ✅ All chats |
| `wa_group_admin` & group `wa_pin_message` | ❌ | ✅ Active group | 🟨 Cross-group in scope **ONLY if live Group Admin** | 🟨 Cross-group **ONLY if live Group Admin** |
| `wa_request_approval` (submit to `!gate`) | 🟨 Max 2/turn (subject to Owner review) | 🟨 Max 2/turn | 🟨 Max 2/turn | 🟨 Max 2/turn |
| `!model`, `!ttl`, `!access`, `!flush`, `!mod`, `!alerts`, `!gate`, `wa_admin_roles` | ❌ | ❌ | ❌ (Owner-only) | ✅ Full |
| `!audit` / `wa_admin_audit` | ❌ | ❌ | 🟨 Own `actorJid` logs only | ✅ All logs |

---

## 3. Deterministic Per-Turn Security Architecture

### 3.1 Effective Privilege Formula
Both `BridgeServer` (`src/agent-daemon/bridge-server.js`) and the `PreToolUse` Hook (`src/agent-daemon/sandbox-guard-hook.js`) enforce on **every turn**:

$$\text{effectiveTier} = \min(\text{sessionTier},\; \text{turnSender.botRole})$$

- Before executing any tool inside a bot-managed `agy` worker (`AGY_SESSION_TOKEN` present), `sandbox-guard-hook.js` queries `GET http://127.0.0.1:${INTERNAL_BRIDGE_PORT}/internal/turn-policy` (400ms timeout, **fail-closed** to `sandboxed` on any network/parse error).
- On a non-owner turn inside an `owner_shared` (`!eai` / `!sadmin` / `!sudo`) session:
  - `SHELL_TOOLS` (`run_command`, `bash`, `shell`) are **100% deterministically denied** (`allowShell: false`), preventing interpreter escapes in `rootDir`.
  - `WRITE_TOOLS` are **deterministically denied** for `[User]` turns and restricted strictly to `sandboxDir` for `[Mod Bot]` turns.
  - All `BridgeServer` endpoints downgrade immediately to `effectiveTier` (`sandboxed` or `mod`), blocking cross-chat access, `wa_status`, `wa_list_chats`, and `wa_admin_*`.
- Every hook denial is asynchronously reported to `POST /internal/hook-audit` (250ms timeout), logged in `audit_logs`, and triggers a `critical` Owner DM alert.

### 3.2 PreToolUse Path & Shell Guard (`sandbox-guard-hook.js`)
- **Symlink-Safe Path Inspection (`resolveRealPathSafe`):** Checks both raw and resolved paths against `isBotKitchenPath` and `isDeniedPath`.
- **Bot Kitchen Denylist (Blocked for `sandboxed` & `mod`):** `botRoot` listing, `src/`, `.agents/`, `test/`, `.git/`, `logs/`, and root files `AGENTS.md`, `package.json`, `package-lock.json`, `ecosystem.config.cjs`, `ecosystem.config.js`, `.gitignore`.
- **Secrets & Runtime Denylist:** `.env*`, `*.pem`, `*.key`, `ipc.secret`, `wa-auth.db*`, `bot.db*`, `gateway.sock`, `logged-out.json`, SSH/GPG/AWS/Gemini/GitHub dotfiles (`~/.ssh`, `~/.gnupg`, `~/.gemini`, `~/.aws`, `~/.config/gh`, `/root/.*`), `/etc/shadow|gshadow|sudoers*`, `/proc/*/environ`, `data/`, `auth_info/`, `temp/media/`, and any other session's sandbox directory.
- **Broad vs. Curated Read-Only (`SANDBOX_RO_MODE`):** Defaults to `broad` (read-only allowed for non-denied paths outside sandbox); setting `SANDBOX_RO_MODE=curated` restricts reads strictly to `sandboxDir`, `/tmp`, and `SANDBOX_READONLY_PATHS`.
- **Shell Command Guard (`evaluateShellCommand`):** Blocks env/token exfiltration (`env`, `printenv`, `AGY_SESSION_TOKEN`, `process.env`, `os.environ`), loopback/metadata SSRF (`127.0.0.1`, `localhost`, `[::1]`, `169.254.169.254`, `:${bridgePort}`), symlinks (`ln -s`), Bot Kitchen references, destructive/admin binaries (`pm2`, `systemctl`, `apt*`, `dd`, `chmod`/`chown`, `kill*`, mutating `git` subcommands), and shell redirections/file mutations targeting outside `sandboxDir`, `/tmp`, or `/dev/*`.

### 3.3 Worker Process Hardening (`agy-pool.js`)
- **Three Runtime Profiles:** `sandboxed` (`cwd = sandboxDir`), `mod_elevated` (`cwd = sandboxDir`, `AGY_SESSION_MODE=mod_elevated`), and `elevated` (`cwd = rootDir`, Owner-only).
- **Environment Scrubbing (`buildScrubbedWorkerEnv`):** Non-elevated workers strip all `.env` secrets and inherit only a minimal OS allowlist plus explicit bridge/sandbox variables, with `TMPDIR`/`TEMP`/`TMP` redirected to `<sandboxDir>/tmp`.
- **Optional OS Isolation:** Supports `SANDBOX_USE_OS_SANDBOX=true` (`--sandbox`) and Linux `WORKER_UID` / `WORKER_GID` privilege dropping.

### 3.4 Additional Security Invariants
1. **Anti Cross-Chat Session Hijacking:** Cross-chat messages sent from Elevated sessions never bind to the source session's `session_messages`, and `router.js` verifies `areEquivalentChats(boundSession.chatJid, msg.chatJid, db)` before continuing any session.
2. **Bot Message Ownership (`fromMe === true`):** `wa_delete_message` and `wa_edit_message` enforce bot-authored ownership in both `BridgeServer` and `wa-gateway/actions.js` (`requireFromMe: true`), preventing non-admins from deleting other members' messages.
3. **Fail-Closed Media & Forward Scope:** `wa_get_media` and `wa_forward_message` pass `expectedChatJids` to `wa-gateway` so even unindexed in-memory `messageStore` entries cannot leak across chats.
4. **Media Staging Boundary:** Non-owner sessions can only upload media from their own `ctx.sandboxDir` (inbound/fetched media is staged automatically into `<sandboxDir>/inbox/`).
5. **Recon Rate Limiting:** `wa_check_number` and `wa_get_profile_picture` share a 5-call-per-turn cap (`429`) in `sandboxed` mode.
6. **Mute, Blockuser, Scheduler & Owner Slot Consistency:**
   - Owner bypasses `!mute` consistently (matching `whitelist` behavior) and receives `OWNER_RESERVED_SESSION_SLOTS=1` overflow capacity.
   - Regular user built-in commands (`!help`, `!memory`, `!schedules`, `!trigger`, `!end`) are blocked when the user is globally blocked, the chat is muted, or the chat is outside `whitelist`.
   - `MessageScheduler.tick()` automatically cancels due reminders if the target chat is muted or the creator has been blocked.
   - `isUserBlocked`, `getChatSettings`, and `cancelOrEndSession` resolve `LID ↔ PN` equivalence consistently.

---

## 4. Security & Control Plane SQLite Tables (`data/bot.db`)

- **`chats`:** Indexed chat & group directory synchronized by `wa-gateway`.
- **`bot_roles`:** Persistent Mod Bot registry (`user_jid`, `user_lid`, `role`, `scope_type`, `allowed_chats_json`, `added_by`, `note`, `revoked_at`).
- **`audit_logs`:** Structured audit trail (`timestamp`, `actor_jid`, `actor_name`, `actor_role`, `source_chat_jid`, `target_chat_jid`, `channel`, `action`, `params_summary`, `outcome`, `reason`, `session_id`).
- **`approval_requests`:** Owner Approval Gate queue (`id`, `slot_no`, `status`, `requester_jid`, `requester_role`, `source_chat_jid`, `source_session_id`, `action_type`, `summary`, `payload_json`, `veto_reason`, `created_at`, `expires_at`, `resolved_at`) with immutable payload snapshots, reusable active slot numbers (`idx_approval_active_slot` on `status IN ('pending', 'granted')`), and atomic grant claim (`claimApprovalForGrant`).
- **`sessions.session_tier`:** Non-destructive column tracking `sandboxed` | `mod_shared` | `owner_shared` | `owner_admin`.

---

## 5. Proactive Owner DM Alerts & Owner Approval Gate (`!gate`)

### 5.1 Proactive Owner DM Alerts (`src/agent-daemon/owner-alerts.js`)
Concise, deduplicated ephemeral alerts throttled by `OWNER_ALERT_THROTTLE_MS` (default `15000ms`, toggleable via `!alerts on|off`) are sent to `OWNER_JIDS[0]` (fallback `OWNER_LIDS[0]`) when:
- The `PreToolUse` hook denies a Bot Kitchen, secret, or privilege-escalation attempt (`POST /internal/hook-audit`).
- A non-owner attempts restricted commands (`!admin`, `!sudo`, `!sadmin`, `!eai` outside scope, or replying to `owner_only` sessions).
- A Mod Bot performs moderation actions (`mute`, `unmute`, `blockuser`, `memory clear`, `wa_group_admin`) or sends cross-chat messages.

### 5.2 Owner Approval Gate (`!gate` — `src/agent-daemon/approval-gate.js`)
- **Owner-Only Commands:**
  - `!gate` (or `!gate list`): Lists pending approval requests by active slot number (`#1`, `#2`, ...).
  - `!gate <no>`: Inspects the full immutable snapshot payload of slot `<no>`.
  - `!gate <no> grant` (or `approve`): Atomically claims the request and executes it asynchronously in the background.
  - `!gate <no> veto [reason]` (or `reject`/`deny`): Rejects the request and notifies the originating chat.
- **Reusable Active Slot Numbers (`slot_no`):** Slot numbers `#1`, `#2`, `#3` are reserved only while `status IN ('pending', 'granted')`. Once a request becomes `executed`, `failed`, `vetoed`, or `expired`, its slot number is immediately freed for new requests without renumbering other active requests—while internal primary key `id` remains globally unique for audit history.
- **Submission & Quotas:** Requests are submitted via MCP tool `wa_request_approval` (`POST /request-approval`, rate-limited to **2 requests/turn**). Global quotas default to `APPROVAL_MAX_PENDING_PER_CHAT=5`, `APPROVAL_MAX_PENDING_GLOBAL=25`, and `APPROVAL_TTL_MS=1200000` (20 minutes, clamped 1m–24h, swept every 60s). Approval notifications bypass routine alert muting/throttling so they always reach Owner DM.
- **Supported Action Types (Validated on Submit & Re-Validated Before Execution):**
  - `cross_chat_send`: `{ to, text (<=4000), mentions? }`
  - `tool_action`: `{ tool: "admin_settings"|"admin_roles"|"admin_sessions"|"schedule_message"|"group_admin", params }`
  - `escalated_prompt`: `{ prompt (<=4000), targetChatJid?, contextNote? (<=500) }` — executed in a dedicated one-shot `owner_admin` worker (`gate_<id>_...`) and disposed immediately after completion.
- **Anti Double-Exec & Anti Self-Approval:** `claimApprovalForGrant` uses an atomic SQLite `UPDATE ... WHERE slot_no = ? AND status = 'pending' AND expires_at > ? RETURNING *`. `BridgeServer` exposes **no** grant/veto endpoint—only the authenticated Owner via WhatsApp `!gate` can approve or veto.
- **Audit Trail:** Every lifecycle transition (`request_created`, `request_granted`, `request_vetoed`, `request_executed`) is recorded automatically in `audit_logs` (`channel: "gate"`).
