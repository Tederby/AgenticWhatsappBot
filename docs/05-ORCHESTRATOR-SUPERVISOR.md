# Process 2: Agent Daemon, Routing, Feedback & Operational Runbook

> **Status:** Authoritative Reference  
> **Target Modules:** `src/agent-daemon/`, `src/cli/`, `ecosystem.config.cjs`, `test/`

---

## 1. Module Responsibilities

| File | Responsibility |
| :--- | :--- |
| **`src/agent-daemon/index.js`** | 24/7 PM2 daemon entry point, resilient `IpcClient`, `PAUSED_WAITING_GATEWAY` ↔ `ACTIVE` transitions, built-in command executor, graceful `SIGINT`/`SIGTERM` shutdown, and 15-minute background maintenance reaper. |
| **`src/agent-daemon/router.js`** | Longest-prefix-first multi-prefix (`!`/`.`/`/`) parser with strict word boundary, built-in command RBAC, open/mute/whitelist/blockuser access control, session-tier routing, same-chat reply verification, and atomic one-shot expired unbind. |
| **`src/agent-daemon/session-manager.js`** | Parallel session registry keyed by `sessionId` (FIFO per-session queue up to `MAX_SESSION_QUEUE_SIZE=3`; parallel sessions up to `MAX_ACTIVE_SESSIONS=5` + `OWNER_RESERVED_SESSION_SLOTS=1`), sliding TTL or pure LRU (`ttl=0`), pre-purge micro-summary capture, lazy media staging into `inbox/`, and approved `!gate` prompt execution. |
| **`src/agent-daemon/agy-pool.js`** | Persistent `WarmAgyProcess` (`stream-json`, 40s boot timeout, hard-cap + inactivity watchdogs) and `AgyProcessPool` (3 standby profiles: `sandboxed`, `mod_elevated`, `elevated`, plus dynamic per-chat `!model` spawns and `buildScrubbedWorkerEnv`). |
| **`src/agent-daemon/feedback-controller.js`** | Hybrid WhatsApp UX feedback: smart `mark_read`, `⏳` + `turnId` typing heartbeat, delayed live progress bubble, edit-in-place for short text vs. clean delete for chunked/media/multi-message turns, and automatic role-specific continuation footers. |
| **`src/agent-daemon/prompt-builder.js`** | Token-frugal initial, follow-up, and micro-summary prompt generators with quoted-message recall directives, thin memory index, triggered memories, and per-turn downgrade notices. |
| **`src/agent-daemon/bridge-server.js`** | Loopback-only HTTP bridge (`127.0.0.1:39173`) enforcing bound Bearer tokens, per-turn `effectiveTier`, chat-scope isolation, `fromMe` ownership, live WA Group Admin checks, and `/internal/turn-policy` + `/internal/hook-audit`. |
| **`src/agent-daemon/sandbox-guard-hook.js`** | Deterministic per-turn `PreToolUse` hook querying `/internal/turn-policy` (400ms, fail-closed), blocking Bot Kitchen, host secrets, shell exfiltration/SSRF, and non-owner shell/writes in `owner_shared`, and reporting denials to `/internal/hook-audit`. |
| **`src/agent-daemon/approval-gate.js`** | Async, event-driven Owner Approval Gate (`!gate`) with reusable active `slot_no`, immutable validated payload snapshots (`escalated_prompt`, `cross_chat_send`, `tool_action`), atomic `claimApprovalForGrant`, and expiry sweeper. |
| **`src/agent-daemon/memory-engine.js`** | Per-chat isolated active memory engine: 5 categories, thin Turn-1 index (25 keys), word-boundary trigger matching (top 3 hits), 8 anti-poisoning regex guards, and collaborative vs. `protected` edit permissions. |
| **`src/agent-daemon/scheduler.js`** | 24/7 SQLite-backed `MessageScheduler` (15s tick, `once`/`daily`/`weekly`, 10s–90d horizon, pause-safe offline deferral, auto-cancels due reminders if target chat is muted or creator is blocked). |
| **`src/agent-daemon/group-triggers.js`** | Static welcome/goodbye group templates (`{mention}`, `{user}`, `{group}`, `{action}`) triggered on `group.participants_update`, plus `!trigger` command handler with `--chat <groupJid>` support. |
| **`src/agent-daemon/owner-alerts.js`** | Throttled proactive security & Mod-action DM alert notifier (`!alerts on\|off`), plus unthrottled `!gate` approval notifications. |
| **`src/agent-daemon/usage.js`** | `AgyUsageService` running `agy usage --json` (30s cache, 20s timeout, in-flight dedup) with 10-block color-coded emoji progress bars, WIB reset timestamps/countdown, and `raw` CLI view. |
| **`src/agent-daemon/history-cleaner.js`** | 24/7 bot-only `agy` artifact cleaner (`brain/`, `conversations/`, `annotations/`) and stale `sandbox/sessions/` reaper that never touches personal `agy` chats. |
| **`src/shared/rbac.js`** | Pure deterministic RBAC & chat-scope engine (`owner` vs. `mod` vs. `user`, `effectiveTier = min(sessionTier, turnRole)`, Owner DM privacy guard, `--chat <jid>` parser). |

---

## 2. Hybrid "Thinking..." Feedback Matrix (`feedback-controller.js`)

| Scenario | Behavior |
| :--- | :--- |
| **Turn start** | Optional smart `mark_read` (`ENABLE_SMART_READ_RECEIPT=true`, skips `fromMe`), `⏳` reaction, and ref-counted `composing` presence (`ttlMs` clamped 60s–360s, refreshed every 120s). |
| **Fast turn (< `THINKING_BUBBLE_DELAY_MS`, default 3s)** | Skips the status bubble entirely → sends final answer with continuation footer → `✅` reaction. |
| **Long turn — pure text (≤ 3,600 chars, no MCP sends)** | Delayed ephemeral live progress bubble (3s delay, or ≥ 1.5s on early tool call; edits throttled by `STATUS_EDIT_THROTTLE_MS=2500ms`) → **edited in-place** (`promoteToIndexed: true`) into the final answer + footer → `✅` reaction. |
| **Long turn — long text (> 3,600 chars)** | Ephemeral progress bubble is **deleted** → reply sent via code-fence-safe auto-chunking (`splitLongMessage`, 3,800-char chunks) with footer on the final chunk → `✅` reaction. |
| **Long turn — media upload or multi-message MCP output** | Ephemeral progress bubble is **deleted** cleanly; trailing stdout is sent if non-duplicate, or the last MCP text (≤ 3,800 chars) is edited to append the footer, or a minimal 1-line footer cue is sent after media-only output → `✅` reaction. |
| **Queued / overflow / cooldown** | Queued follow-up replies (up to `MAX_SESSION_QUEUE_SIZE=3`) receive `🕒`; overflow receives `🚫` without interrupting the active turn; non-owner/non-mod start cooldown (`USER_COOLDOWN_MS=3000ms`) reacts `⏱️`. |
| **Timeout / error / abort** | Sends a clear user-facing explanation (distinguishing `inactivity` vs. `hard_cap` timeouts) with terminal reaction (`❌` or `🚫`). |

---

## 3. Built-In WhatsApp Commands (All Support `!`, `.`, `/` Prefixes)

| Command | Access | Effect |
| :--- | :--- | :--- |
| **`!help`** | All Users | Role-aware command guide (`user`, `mod`, or `owner`) with current TTL/LRU hint. |
| **`!end`** / **`!cancel [sessionId]`** | All (own) / Mod (in-scope) / Owner | Ends active session(s) (by reply or explicit ID). Mod can close user/mod sessions in scope, never `owner_admin`/`owner_shared`. |
| **`!admin <prompt>`** / **`!agent --elevated <prompt>`** | Owner | Starts an Owner-only elevated (`owner_admin` `🔒`) session anywhere. Denied for Mod & User. |
| **`!eai`** / **`!eagent <prompt>`** | Owner (`🔓`) / Mod (`🛡️`) | Starts a shared elevated session (`owner_shared` with per-turn downgrade, or `mod_shared` within Mod scope). |
| **`!sadmin`** / **`!sudo <prompt>`** | Owner *(all can reply)* | Owner-only aliases for `owner_shared` (`🔓`). |
| **`!chats [filter]`** / **`!groups [query]`** | Mod (in-scope) / Owner | Lists indexed chats/groups (up to 30; `groups` refreshes live via WhatsApp; Owner private DM hidden from Mod). |
| **`!mute [jid]`** / **`!block [jid]`** | Mod (in-scope) / Owner | Mutes current or target chat JID (Owner bypasses mute on AI triggers). |
| **`!unmute [jid]`** / **`!unblock [jid]`** | Mod (in-scope) / Owner | Unmutes current or target chat JID. |
| **`!blockuser`** / **`!unblockuser <@tag\|num\|reply>`** | Mod / Owner | Globally blocks/unblocks users (LID↔PN aware; Owner un-blockable; Mod cannot block another Mod). |
| **`!memory [--chat <jid>] [list\|del <key\|id>\|clear]`** | All (`list`) / Mod & Owner | Lists (up to 40), deletes, or clears isolated chat memories (cross-chat via `--chat` for Owner & in-scope Mod). |
| **`!schedules [--chat <jid>] [list\|cancel <id>]`** | All (own) / Mod & Owner | Lists (up to 20) or cancels pending 24/7 reminders. |
| **`!trigger [--chat <groupJid>] [status\|reset\|welcome\|goodbye ...]`** | Group Admin / Mod / Owner | Configures static welcome/goodbye group templates (supports cross-group from DM). |
| **`!groupstatus [--chat <jid>] [members\|admins\|off\|reset]`** | Mod (in-scope) / Owner | Views or sets per-group Group Status Story policy. |
| **`!status`** / **`!sessions`** | Mod (in-scope) / Owner | Shows daemon/gateway health, active sessions (`chatJid` & tier badge), DB counts, and (for Owner) pool, history mode, alerts, and pending `!gate` count. |
| **`!usage [refresh\|raw]`** | Mod / Owner | Displays Antigravity quota (`agy usage --json`) with emoji progress bars, WIB reset countdown, active chat model, 30s cache, or raw CLI view. |
| **`!audit [limit] [allowed\|denied\|error] [action]`** | Mod (own) / Owner (all) | Displays SQLite `audit_logs` in WIB (`Asia/Jakarta`, default 15, max 50). |
| **`!mod [list\|add\|scope\|remove]`** | Owner | Manages Mod Bot roles & scopes (`global` or `jid1,jid2`) live in SQLite `bot_roles`. |
| **`!gate [<no>\|<no> grant\|<no> veto [reason]]`** | Owner | Owner Approval Gate: list pending requests by active slot `#`, inspect immutable snapshot payload, atomically grant (async background execution), or veto. |
| **`!alerts [on\|off\|status]`** | Owner | Toggles proactive security & Mod-action alerts to Owner DM. |
| **`!model [--chat <jid>] [name\|low\|medium\|high\|reset\|list]`** | Owner | Views or overrides AI model & effort independently per chat (`list` runs `agy models`). |
| **`!ttl [off\|<duration>\|reset]`** | Owner | Configures global session idle TTL live (10s–30d, or `off`/`0` for pure LRU) and refreshes active timers. |
| **`!access [--chat <jid>] [open\|whitelist\|allow\|disallow]`** | Owner | Switches global access mode or manages whitelisted chats (`allow` also unmutes). |
| **`!flush [dry-run]`** | Owner | Previews (`dry-run`) or flushes idle bot-owned `agy` history from disk and re-prewarms standbys. |

---

## 4. Linux / VPS Deployment & Maintenance Runbook

### 4.1 Prerequisites & Verification
```bash
node -v        # >= 22.5.0 (Node 24 LTS recommended for node:sqlite)
ffmpeg -version
agy --version
cd /root/AgenticWhatsappBot
npm run check  # Syntax-checks all 30 source files in src/
npm test       # Runs all 19 automated test files via node --test
```

### 4.2 MCP Config & Environment Setup
```bash
cp .env.example .env
mkdir -p ~/.gemini/config
cp .agents/mcp_config.json ~/.gemini/config/mcp_config.json
```

### 4.3 Starting Both Independent Services with PM2
```bash
pm2 start ecosystem.config.cjs
pm2 save
npm run doctor
```
- **`wa-gateway`** uses `autorestart: true` with `stop_exit_codes: [42]`, `max_restarts: 10`, `restart_delay: 3000`, `max_memory_restart: "1200M"`, and `node_args: "--max-old-space-size=2048"`. Transient crashes restart automatically, while Exit Code `42` stops PM2 cleanly without looping.
- **`agent-daemon`** uses `autorestart: true` (`max_restarts: 15`, `restart_delay: 2000`) and stays online 24/7, automatically pausing whenever `wa-gateway` disconnects or logs out.

### 4.4 Fast Recovery on Logout (`npm run relogin`)
```bash
npm run relogin
```
1. Stops only `wa-gateway` (`agent-daemon` stays alive in `PAUSED_WAITING_GATEWAY`).
2. Wipes `data/wa-auth.db` (`-wal`, `-shm`) and clears `data/logged-out.json`.
3. Spawns `node src/gateway/index.js --pair-only --ignore-sentinel` to display the WhatsApp Pairing Code (`XXXX-XXXX`).
4. Restarts only `wa-gateway` via PM2 once linked — `agent-daemon` reconnects, unpauses, and resumes automatically.

Additional `relogin` flags:
- `npm run relogin -- --status`: Read-only logout sentinel check (exits `42` if logged out, `0` otherwise).
- `npm run relogin -- --clear-lock`: Clears `data/logged-out.json` without wiping `data/wa-auth.db` and restarts `wa-gateway` (useful after `440` `connectionReplaced`).
- `npm run relogin -- --no-pm2`: Skips PM2 stop/restart commands.

### 4.5 Routine Maintenance Commands
```bash
npm run doctor        # Full health check (PM2, SQLite stats, live IPC ping, sentinel, disk usage)
npm run flush         # Manual flush of bot-owned agy sessions (personal chats untouched)
pm2 logs wa-gateway   # Inspect Baileys gateway logs
pm2 logs agent-daemon # Inspect agent runtime & session logs
```

---

## 5. Automated Test Suite (`test/` — 19 Test Files)

Run with `npm test` (`node --test test/*.test.js`):
- **Core & Gateway:** `adaptive-mode.test.js`, `auth-store.test.js`, `db.test.js`, `ipc-and-pause.test.js`, `media-store.test.js`.
- **Agent Runtime & UX:** `router.test.js`, `session-manager.test.js`, `model-selection.test.js`, `feedback-controller.test.js`, `history-cleaner.test.js`, `usage.test.js`.
- **Features:** `memory.test.js`, `scheduler.test.js`, `group-triggers.test.js`.
- **Security & RBAC:** `bridge-security.test.js`, `sandbox-guard-hook.test.js`, `group-rbac.test.js`, `mod-rbac-and-audit.test.js`, `approval-gate.test.js`.
