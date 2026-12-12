# AgenticWhatsappBot v2

`AgenticWhatsappBot v2` is an autonomous AI agent runtime powered by **Google Antigravity CLI (`agy`)**, natively bridged to **WhatsApp (Baileys v7)**, **Node.js native SQLite (`node:sqlite` + FTS5)**, and **Model Context Protocol (MCP)**.

It is engineered around two goals:
1. **Native WhatsApp UX (Owner, Moderators, and Regular Users):** Each `!agent` trigger opens an independent parallel session backed by a warm `agy` process. Users continue conversations simply by replying to any bot message (with sliding TTL and one-shot expired feedback), the agent pulls chat history on demand via SQLite FTS5 instead of bloating every prompt, and live thinking feedback adapts cleanly between text replies and media uploads.
2. **24/7 Resilience & Fast Relogin:** Split into **two independent PM2 processes** (`wa-gateway` and `agent-daemon`) communicating over an authenticated Unix Domain Socket. If WhatsApp logs out (`401` / Exit Code `42`), `wa-gateway` halts cleanly while `agent-daemon` stays online in **`PAUSED_WAITING_GATEWAY`** mode—continuing its TTL reaper and `agy` history cleanup—and recovers via a single **`npm run relogin`** command without restarting the daemon.

---

## Key Capabilities

- **Decoupled Two-Process Architecture (`wa-gateway` & `agent-daemon`):**
  - **`wa-gateway` (`src/gateway/`):** Pure Baileys v7 transport layer—WebSocket lifecycle, SQLite Auth Store (`data/wa-auth.db`) with automatic Signal session-chain pruning and legacy `auth_info/` auto-import, adaptive `BOT_MODE` (`auto` → `self` or `dedicated`), offline backlog draining with V8 heap backpressure, lazy on-demand media downloads, non-blocking `ffmpeg` transcoding (stickers & Opus voice notes), and SQLite FTS5 message indexing.
  - **`agent-daemon` (`src/agent-daemon/`):** Runs 24/7 over an authenticated NDJSON Unix Domain Socket (`data/gateway.sock`). Manages parallel sessions, pre-warmed `agy` process pools, two-axis RBAC, Bearer-token HTTP Bridge, Owner Approval Gate (`!gate`), per-chat active memory, 24/7 scheduled reminders, group welcome/goodbye triggers, quota monitoring (`!usage`), and bot-only `agy` history cleanup.
- **Parallel `!agent` Sessions & Reply-to-Continue:**
  - Multi-prefix parsing (`!`, `.`, `/`) with strict word boundaries: `!agent`, `!ai`, `.agent`, `/ai`, etc.
  - Each trigger opens an independent parallel session (`MAX_ACTIVE_SESSIONS=5`, plus `OWNER_RESERVED_SESSION_SLOTS=1` overflow slot for the Owner), with a per-session FIFO queue (`MAX_SESSION_QUEUE_SIZE=3`, `🕒` queued / `🚫` overflow).
  - Final bot replies automatically include a continuation footer (`> Balas chat ini untuk melanjutkan sesi chat` for sandboxed sessions, or role-specific badges `🔒`, `🔓`, `🛡️` for elevated sessions).
  - Replying to an active session refreshes its sliding TTL (default 10 minutes; settable live to `off` for pure LRU via `!ttl off`). Once expired, the **first** stale reply receives a single `❌` reaction and atomically unbinds all message listeners for that session so subsequent replies produce zero noise.
- **Pull-Based Chat Recall & Quoted Context:**
  - Prompts stay lean and carry only the clean request, sender identity/role, attachment/quote metadata, a compact Turn-1 memory trigger index, and recent session topic hints.
  - The agent pulls surrounding conversation around quoted messages via `wa_chat_context` and searches full chat history (including bot replies) via `wa_search_messages` (SQLite FTS5 with `LIKE` fallback).
- **Hybrid "Thinking..." Feedback:**
  - Instant `⏳` reaction + ref-counted `composing` presence keyed by `turnId` (never drops while sending multiple messages).
  - Fast replies (< 3s) skip the status bubble entirely.
  - Longer turns display a throttled live progress bubble that **edits in-place** into the final text answer (≤ 3,600 chars) or **cleanly deletes itself** when output requires chunking (> 3,800 chars, code-fence safe) or media/multi-message uploads.
- **37 Baileys-Aware MCP Tools (`src/mcp/wa-mcp-server.js`):**
  - **Messaging & Rich Media:** `wa_send_message`, `wa_send_media` (images, videos, Opus `ptt` voice notes, lossless `asDocument` files up to 100 MB), `wa_send_sticker` (async WebP 512x512 + pure-JS EXIF `packName`/`author`/`emojis`), `wa_edit_message`, `wa_delete_message` (strict `fromMe`), `wa_send_poll`, `wa_react`, `wa_set_presence`, `wa_forward_message`, `wa_pin_message`, `wa_send_event` (RSVP), `wa_send_location`, `wa_send_contact` (vCard 3.0), `wa_get_profile_picture`, `wa_send_group_status` (Group Status Story for regular & Community sub-groups).
  - **Recall & Discovery:** `wa_chat_context`, `wa_search_messages`, `wa_get_media`, `wa_session_history`, `wa_group_info`, `wa_check_number`, `wa_list_chats`, `wa_list_groups`, `wa_status`.
  - **Group Moderation (Strict Separation of Duties):** `wa_group_admin` (14 actions including join request listing/approval/rejection; strictly requires both the active turn sender AND the bot to be live WhatsApp Group Admins).
  - **Per-Chat Active Memory:** `wa_memory_recall`, `wa_memory_list`, `wa_memory_save`, `wa_memory_delete` (strictly isolated per chat for sandboxed users; cross-chat `chatJid` supported within scope for Owner & Mod Bot; anti-poisoning validation).
  - **24/7 Scheduler:** `wa_schedule_message`, `wa_list_schedules`, `wa_cancel_schedule` (`once`/`daily`/`weekly`, pause-safe, auto-cancelled if target chat is muted or creator is blocked).
  - **Control Plane & Owner Approval Gate:** `wa_admin_settings`, `wa_admin_sessions`, `wa_admin_roles` (Owner-only), `wa_admin_audit`, and `wa_request_approval` (async escalation to `!gate` with immutable payload snapshots).
- **Two-Axis RBAC & Deterministic Per-Turn Enforcement:**
  - **Sandboxed (`📦`, default in both DMs & Groups):** Isolated `sandbox/sessions/<sessionId>` workspace, scrubbed worker environment, `PreToolUse` hook (`sandbox-guard-hook.js`) blocking secrets and the **Bot Kitchen** (`src/`, `.agents/`, `AGENTS.md`, `package.json`, `ecosystem.config.*`, `test/`, `.git/`, `logs/`, `.env*`, `data/`, `auth_info/`, `temp/media/`), and chat-locked Bearer tokens.
  - **Mod Bot (`🛡️` via `!eai` / `!eagent`):** Managed live in SQLite `bot_roles` (`global` excluding Owner private DM, or explicit `chats` scope). Permitted daily moderation & scoped Control Plane tools while deterministically blocked from the Bot Kitchen, writes outside sandbox, `!admin`/`!sadmin`/`!sudo`, Owner-only settings, and killing Owner sessions.
  - **Owner Bot (`🔒` `!admin` & `🔓` `!eai`/`!sadmin`/`!sudo`):** Immutable root of trust from `.env`. In shared elevated sessions (`owner_shared`), both `BridgeServer` and `PreToolUse` Hook enforce `effectiveTier = min(sessionTier, turnRole)` on every turn (fail-closed to `sandboxed`, blocking shell & out-of-sandbox writes on non-owner turns).
  - **Owner Approval Gate (`!gate`) & Audit/Alerts:** Mod Bot or agents hitting RBAC boundaries can submit immutable approval requests via `wa_request_approval`, triggering an Owner DM alert with a reusable active slot number (`#1`, `#2`, ...). Owner grants atomically (`!gate <no> grant`, executed asynchronously) or rejects (`!gate <no> veto [reason]`). Security denials, cross-chat actions, Mod moderation, and gate lifecycles are logged to SQLite `audit_logs` (`!audit`) with throttled Owner DM alerts (`!alerts on|off`).
- **Compact Overviews & 24/7 Bot-Only `agy` History Hygiene:**
  - Before TTL expiry, `SessionManager` disables outbound MCP tools and captures a micro-summary (≤ 380 chars) into SQLite `session_overviews`.
  - Every bot-created `agy` `conversation_id` is tracked in `bot_agy_sessions` and pruned automatically from `~/.gemini/antigravity-cli/{brain,conversations,annotations}` without ever touching the Owner's personal `agy` chats.

---

## Prerequisites

- **Node.js** `>= 22.5.0` (Node 24 LTS recommended for native `node:sqlite`)
- **Google Antigravity CLI (`agy`)** installed and authenticated
- **FFmpeg** (for WebP sticker and Opus PTT transcoding) & **Git**
- **PM2** (for running the two independent 24/7 processes)

---

## Quick Start

### 1. Install Dependencies & Verify
```bash
cd /root/AgenticWhatsappBot
npm install
npm run check
npm test
```

### 2. Configure Environment (`.env`) & MCP
Copy `.env.example` to `.env` (or create `.env`) and configure the primary variables:
```env
BOT_MODE=auto
OWNER_JIDS=628xxxxxxxxxx@s.whatsapp.net
PAIRING_PHONE_NUMBER=628xxxxxxxxxx

COMMAND_PREFIXES=!,.,/
AI_TRIGGER_WORDS=agent,ai
ADMIN_TRIGGER_WORDS=admin
SHARED_ADMIN_TRIGGER_WORDS=eai,eagent,sadmin,sudo
MOD_TRIGGER_WORDS=eai,eagent

DEFAULT_MODEL=gemini-4-hydrogen-medium
SESSION_TTL_MS=600000
MAX_ACTIVE_SESSIONS=5
```
> Note: Suffixed models such as `gemini-4-hydrogen-medium` automatically omit `--effort`. Set `DEFAULT_EFFORT` (`low|medium|high|xhigh|max`) only when using an unsuffixed base model.

Ensure your global `agy` MCP configuration points to `src/mcp/wa-mcp-server.js` (if `agy` reads `~/.gemini/config/mcp_config.json`):
```bash
mkdir -p ~/.gemini/config
cp .agents/mcp_config.json ~/.gemini/config/mcp_config.json
```

### 3. Start Both Services with PM2
```bash
pm2 start ecosystem.config.cjs
pm2 save
npm run doctor
```
> **Legacy v1 Auth Migration:** If a legacy `auth_info/creds.json` folder exists and `data/wa-auth.db` is empty, `wa-gateway` automatically imports credentials and Signal keys into SQLite on first boot without requiring re-pairing.

### 4. Fast Relogin (On WhatsApp Logout / `401`)
When `wa-gateway` exits with code `42`, PM2 stops it cleanly (`stop_exit_codes: [42]`) while `agent-daemon` remains online in `PAUSED_WAITING_GATEWAY` mode. Recover with:
```bash
npm run relogin
```
This stops `wa-gateway`, wipes `data/wa-auth.db` and `data/logged-out.json`, runs interactive Pairing Code login (`XXXX-XXXX`), and restarts only `wa-gateway`—`agent-daemon` reconnects and resumes automatically.

---

## Built-In WhatsApp Commands

All commands support the configured prefixes (`!`, `.`, `/` by default):

| Command | Access | Description |
| :--- | :--- | :--- |
| `!agent <prompt>` / `!ai <prompt>` | All | Starts a new parallel sandboxed (`📦`) AI session (in both DMs and Groups). |
| *(Reply to any bot message)* | All *(Owner-only for `🔒`)* | Continues an active session (chat-locked). Expired sessions react once with `❌` and unbind. |
| `!help` | All | Role-aware command reference (`user`, `mod`, or `owner`). |
| `!end` / `!cancel [sessionId]` | All (own) / Mod (in-scope) / Owner | Ends active session(s). Mod cannot end Owner Elevated (`🔒`/`🔓`) sessions. |
| `!eai` / `!eagent <prompt>` | Owner (`🔓`) / Mod (`🛡️`) | Starts a shared elevated session (`owner_shared` with per-turn downgrade, or `mod_shared` without Bot Kitchen access). |
| `!sadmin` / `!sudo <prompt>` | Owner *(all can reply)* | Owner-only aliases for `owner_shared` (`🔓`). |
| `!admin <prompt>` / `!agent --elevated` | Owner | Starts an Owner-only (`🔒`) elevated session anywhere. Denied for Mod and User. |
| `!chats [filter]` / `!groups [query]` | Mod (in-scope) / Owner | Chat & group JID directory (`groups` refreshes live from WhatsApp; Owner private DM hidden from Mod). |
| `!mute [jid]` / `!block [jid]` | Mod (in-scope) / Owner | Mutes bot responses in the current or specified chat JID (Owner bypasses mute on AI triggers). |
| `!unmute [jid]` / `!unblock [jid]` | Mod (in-scope) / Owner | Re-enables bot responses in the current or specified chat JID. |
| `!blockuser` / `!unblockuser <@tag\|num\|reply>` | Mod / Owner | Globally blocks/unblocks a user (LID↔PN aware; nobody can block Owner; Mod cannot block another Mod). |
| `!memory [--chat <jid>] [list\|del\|clear]` | All (`list`) / Mod & Owner | Inspects or manages per-chat or cross-chat isolated memories. |
| `!schedules [--chat <jid>] [list\|cancel <id>]` | All (own) / Mod & Owner | Lists or cancels pending scheduled reminders. |
| `!trigger [--chat <groupJid>] ...` | Group Admin / Mod / Owner | Configures static welcome/goodbye group templates (`welcome`/`goodbye`, `on`/`off`/`reset`). |
| `!groupstatus [--chat <jid>] [members\|admins\|off\|reset]` | Mod (in-scope) / Owner | Configures Group Status Story policy per group. |
| `!status` / `!sessions` | Mod (in-scope) / Owner | Shows daemon/gateway health, active sessions (with `chatJid` & tier badge), pool, and DB counts. |
| `!usage [refresh\|raw]` | Mod / Owner | Displays Antigravity quota (`agy usage --json`) with emoji block bars, WIB reset countdown, active chat model, 30s cache, or raw CLI view. |
| `!audit [limit] [allowed\|denied\|error] [action]` | Mod (own) / Owner (all) | Inspects the SQLite `audit_logs` trail in WIB (`Asia/Jakarta`). |
| `!mod [list\|add\|scope\|remove]` | Owner | Manages Mod Bot roles and scopes (`global` or `chats`) live in SQLite. |
| `!gate [<no>\|<no> grant\|<no> veto [reason]]` | Owner | Owner Approval Gate: list pending requests, inspect immutable snapshot payload, grant (async execution), or veto. |
| `!alerts [on\|off\|status]` | Owner | Toggles proactive security & Mod-action alerts to Owner DM. |
| `!model [--chat <jid>] [name\|low\|medium\|high\|reset\|list]` | Owner | Views or overrides AI model & effort independently per chat. |
| `!ttl [off\|<duration>\|reset]` | Owner | Configures global session idle TTL live (`off`/`0` enables pure LRU). |
| `!access [--chat <jid>] [open\|whitelist\|allow\|disallow]` | Owner | Switches global access mode or manages whitelisted chats. |
| `!flush [dry-run]` | Owner | Previews (`dry-run`) or flushes idle bot-owned `agy` history from disk. |

### Operational CLI Scripts
```bash
npm run doctor                  # Health check: PM2, SQLite, IPC ping, sentinel, disk usage
npm run relogin                 # Fast relogin: stop wa-gateway -> wipe auth -> Pairing Code -> restart wa-gateway
npm run relogin -- --status     # Check logout sentinel status (read-only; exits 42 if logged out)
npm run relogin -- --clear-lock # Clear sentinel without wiping auth DB and restart wa-gateway
npm run flush                   # Manually purge bot-owned agy sessions from disk
npm run check                   # Syntax-check all 30 source files under src/
npm test                        # Run automated test suite (19 test files via node --test)
```

---

## Project Structure

| Path | Description |
| :--- | :--- |
| `src/shared/` | Zod config (`config.js`), Pino JSONL logger (`logger.js`), SQLite WAL + FTS5 database (`db.js`), Unix Socket IPC (`ipc-protocol.js`), and deterministic RBAC engine (`rbac.js`). |
| `src/gateway/` | **Process 1 (`wa-gateway`):** Baileys v7 socket (`index.js`), SQLite Auth Store + Signal chain pruning (`auth-store.js`), JID/LID resolver (`jid-resolver.js`), lazy media + async `ffmpeg` + WebP EXIF (`media-store.js`), ref-counted presence (`presence.js`), 23 IPC RPC actions (`actions.js`), and logout guard (`logout-guard.js`). |
| `src/agent-daemon/` | **Process 2 (`agent-daemon`):** Entrypoint & built-in command executor (`index.js`), multi-prefix router (`router.js`), parallel session manager (`session-manager.js`), pre-warm `agy` pool (`agy-pool.js`), hybrid feedback controller (`feedback-controller.js`), prompt builder (`prompt-builder.js`), Bearer-token HTTP bridge (`bridge-server.js`), `PreToolUse` sandbox guard hook (`sandbox-guard-hook.js`), Owner Approval Gate (`approval-gate.js`), active memory (`memory-engine.js`), 24/7 scheduler (`scheduler.js`), group triggers (`group-triggers.js`), Owner DM alerts (`owner-alerts.js`), quota monitor (`usage.js`), and 24/7 history cleaner (`history-cleaner.js`). |
| `src/mcp/` | Stdio MCP server (`wa-mcp-server.js`) exposing all **37** Baileys-aware WhatsApp tools. |
| `src/cli/` | Operational CLI tools (`relogin.js`, `doctor.js`, `flush.js`). |
| `data/` | Isolated runtime state: `bot.db`, `wa-auth.db`, `gateway.sock` (`0o600`), `ipc.secret` (`0o600`), `logged-out.json`. |
| `sandbox/` | Agent workspaces: `sandbox/sessions/<sessionId>` (ephemeral per session) and `sandbox/projects/` (persistent Owner workspace). |
| `temp/media/` | Lazy-downloaded inbound media cache (24h TTL / 200 MB quota GC). |
| `test/` | Automated test suite (19 test files using `node --test`). |
| `docs/` | Authoritative technical documentation. |

---

## Technical Documentation (`docs/`)

- **[`docs/README.md`](./docs/README.md)** — Documentation index and quick-reference decision table.
- **[`docs/01-OVERVIEW.md`](./docs/01-OVERVIEW.md)** — Core v2 vision, adaptive `BOT_MODE`, multi-prefix triggers, parallel sessions, access control, and trust boundaries.
- **[`docs/02-ARCHITECTURE.md`](./docs/02-ARCHITECTURE.md)** — Directory access matrix, 2-process PM2 topology, Unix Socket IPC contract (4 events, 23 RPCs), SQLite schema (19 tables), HTTP Bridge, and Exit Code `42` lifecycle.
- **[`docs/03-AGY-AND-MCP.md`](./docs/03-AGY-AND-MCP.md)** — Unified Warm `stream-json` Pool, env scrubbing, pull-based recall, active memory, compact overviews, 24/7 history cleaner, and full **37-tool** MCP specification.
- **[`docs/04-WHATSAPP-BAILEYS.md`](./docs/04-WHATSAPP-BAILEYS.md)** — Process 1 (`wa-gateway`): Baileys v7 socket, SQLite Auth Store & chain pruning, offline backlog draining, lazy media & WebP EXIF, async `ffmpeg`, presence, chunking, and disconnect handling.
- **[`docs/05-ORCHESTRATOR-SUPERVISOR.md`](./docs/05-ORCHESTRATOR-SUPERVISOR.md)** — Process 2 (`agent-daemon`): module map, hybrid feedback matrix, active memory/scheduler/triggers/usage, complete built-in command reference, and PM2 deployment & maintenance runbook.
- **[`docs/06-RBAC-AND-CONTROL-PLANE.md`](./docs/06-RBAC-AND-CONTROL-PLANE.md)** — Two-axis RBAC (User, Group Admin, Mod Bot, Owner Bot), deterministic per-turn enforcement (`BridgeServer` + `PreToolUse` hook), Bot Kitchen protection, Control Plane, Owner Approval Gate (`!gate`), audit logs, and proactive Owner DM alerts.
