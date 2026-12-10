# Process 2: Agent Daemon, Routing, Feedback & Operational Runbook

> **Version:** 2.2.0  
> **Status:** Authoritative Reference  
> **Target Modules:** `src/agent-daemon/`, `src/cli/`, `ecosystem.config.cjs`

---

## 1. Module Responsibilities

| File | Responsibility |
| :--- | :--- |
| **`src/agent-daemon/index.js`** | 24/7 PM2 daemon entry point, resilient `IpcClient`, `PAUSED_WAITING_GATEWAY` ↔ `ACTIVE` transitions, built-in command executor, and 15-minute hygiene reaper. |
| **`src/agent-daemon/router.js`** | Multi-prefix (`!`/`.`/`/`) parser with strict word boundary, built-in command priority, open/mute/whitelist/blockuser access control, group sandbox vs. Owner elevated rules, and atomic one-shot expired unbind. |
| **`src/agent-daemon/session-manager.js`** | Parallel session registry keyed by `sessionId` (FIFO within a session, parallel across sessions up to `MAX_ACTIVE_SESSIONS`), sliding TTL timer, pre-purge micro-summary capture, and lazy media fetching. |
| **`src/agent-daemon/agy-pool.js`** | Persistent `WarmAgyProcess` (`stream-json`) and `AgyProcessPool` (pre-warmed sandboxed & elevated standbys + dynamic per-chat `!model` spawns). |
| **`src/agent-daemon/feedback-controller.js`** | Hybrid WhatsApp UX feedback: `⏳` + `turnId` typing, delayed live progress bubble, edit-in-place for text vs. clean delete for media/multi-message turns, and automatic continuation footer. |
| **`src/agent-daemon/prompt-builder.js`** | Token-frugal initial, follow-up, and micro-summary prompt generators with special quoted-message recall directives. |
| **`src/agent-daemon/bridge-server.js`** | Authenticated loopback HTTP bridge enforcing per-session Bearer tokens, chat locking, and `path.sep` sandbox path boundaries. |
| **`src/shared/rbac.js`** | Pure deterministic RBAC & chat-scope engine (`owner` vs `mod` vs `user`, `effectiveTier = min(sessionTier, turnRole)`, Owner DM privacy guard, `--chat <jid>` parser). |
| **`src/agent-daemon/owner-alerts.js`** | Throttled proactive security & Mod-action DM alert notifier (`!alerts on\|off`). |
| **`src/agent-daemon/sandbox-guard-hook.js`** | Deterministic per-turn `PreToolUse` hook querying `/internal/turn-policy`, blocking Bot Kitchen & host secrets, and reporting denials to `/internal/hook-audit`. |
| **`src/agent-daemon/history-cleaner.js`** | 24/7 bot-only `agy` artifact cleaner (`brain/`, `conversations/`, `annotations/`) and stale `sandbox/sessions/` directory reaper. |

---

## 2. Hybrid "Thinking..." Feedback Matrix (`feedback-controller.js`)

| Scenario | Behavior |
| :--- | :--- |
| **Fast turn (< `THINKING_BUBBLE_DELAY_MS`, default 3s)** | React `⏳` + typing → direct reply with footer `> Balas chat ini untuk melanjutkan sesi chat` → react `✅`. Zero status bubble clutter. |
| **Long turn — pure text output (≤ 3,600 chars)** | Delayed live progress bubble (`🧠 *Sedang berpikir...*` → throttled tool updates) → **edited in-place** into the final answer + footer → react `✅`. |
| **Long turn — long text (> 3,600 chars)** | Temporary progress bubble is **deleted** → reply sent via auto-chunking (`splitLongMessage`) with footer on final chunk → react `✅`. |
| **Long turn — media upload or multi-message MCP output** | Temporary progress bubble is **deleted** cleanly (never attempting impossible text-to-file edits); footer appended cleanly to final text message or as a minimal 1-line cue after media → react `✅`. |
| **Timeout / error / abort** | Friendly Indonesian error/abort explanation (never a silent `❌`), plus terminal reaction (`❌` or `🚫`). |

---

## 3. Built-In WhatsApp Commands (All Support `!`, `.`, `/` Prefixes)

| Command | Access | Effect |
| :--- | :--- | :--- |
| **`!help`** | All Users | Role-aware usage summary (`user` / `mod` / `owner`). |
| **`!end`** / **`!cancel`** | All / Mod / Owner | Ends active session(s); Mod can close user/mod sessions in scope but never Owner Elevated sessions. |
| **`!admin <prompt>`** / **`!agent --elevated <prompt>`** | Owner | Starts an elevated `owner_admin` (`🔒`) session anywhere (Mod & User denied). |
| **`!eai`** / **`!eagent <prompt>`** | Owner (`🔓`) / Mod (`🛡️`) | Shared elevated session; Owner runs `owner_shared` (deterministic per-turn downgrade for non-owners), Mod runs `mod_shared` (non-kitchen). |
| **`!sadmin`** / **`!sudo <prompt>`** | Owner *(all can reply)* | Owner-only aliases for `owner_shared` (`🔓`). |
| **`!chats [filter]`** / **`!groups [query]`** | Mod (scope) / Owner | Chat & group JID directory (Owner private DM excluded from Mod). |
| **`!mute [jid]`** / **`!unmute [jid]`** | Mod (scope) / Owner | Mutes/unmutes current or explicitly validated target chat JID. Owner bypasses mute on AI triggers. |
| **`!blockuser <@tag\|phone>`** / **`!unblockuser`** | Mod / Owner | Blocks/unblocks users globally (LID↔PN aware; Mod cannot block Owner/Mod). |
| **`!memory [--chat <jid>] [list\|del\|clear]`** | All (`list`) / Mod & Owner | Manages per-chat or cross-chat isolated memories. |
| **`!schedules [--chat <jid>] [list\|cancel]`** | All (own) / Mod & Owner | Views or cancels scheduled reminders. |
| **`!trigger [--chat <groupJid>] ...`** | Group Admin / Mod / Owner | Configures welcome/goodbye templates (supports cross-group from DM). |
| **`!groupstatus [--chat <jid>] [members\|admins\|off\|reset]`** | Mod (scope) / Owner | Configures Group Status policy. |
| **`!status`** / **`!sessions`** | Mod (scope) / Owner | Shows health, active sessions (with `chatJid` & tier badge), pool, and DB stats. |
| **`!usage [refresh\|raw]`** | Mod / Owner | Displays Antigravity account quota (`agy usage --json`) with color-coded emoji block bars, WIB reset timestamps + countdown, active chat model, 30s cache, and `raw` CLI view. |
| **`!audit [limit] [denied\|<action>]`** | Mod (own) / Owner (all) | Displays structured audit trail. |
| **`!mod [list\|add\|scope\|remove]`** | Owner | Manages Mod Bot roles & chat scopes in SQLite. |
| **`!alerts [on\|off\|status]`** | Owner | Toggles proactive security & Mod alerts to primary Owner DM. |
| **`!model [--chat <jid>] [name\|low\|medium\|high\|reset\|list]`** | Owner | Views or overrides model & effort independently per chat. |
| **`!ttl [off\|<duration>\|reset]`** | Owner | Configures global session idle TTL live. |
| **`!access [open\|whitelist\|allow [jid]\|disallow [jid]]`** | Owner | Switches global access mode or manages whitelisted chats. |
| **`!flush [dry-run]`** | Owner | Previews (`dry-run`) or flushes idle bot-owned `agy` history from disk. |

---

## 4. Linux / VPS Deployment & Maintenance Runbook

### 4.1 Prerequisites & Verification
```bash
node -v        # >= 22.5.0 (Node 24 LTS recommended for node:sqlite)
ffmpeg -version
agy --version
cd /root/AgenticWhatsappBot
npm run check
npm test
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
- `wa-gateway` uses `autorestart: false` so Exit Code `42` stops cleanly without looping.
- `agent-daemon` uses `autorestart: true` and stays online 24/7 (pausing automatically whenever `wa-gateway` is offline or logged out).

### 4.4 Fast Recovery on Logout (`npm run relogin`)
```bash
npm run relogin
```
1. Stops only `wa-gateway` (`agent-daemon` stays alive).
2. Overwrites `data/wa-auth.db` and clears `data/logged-out.json`.
3. Requests and prints the WhatsApp Pairing Code (`XXXX-XXXX`) directly in the terminal.
4. Restarts only `wa-gateway` via PM2 once linked — `agent-daemon` reconnects and resumes automatically.

### 4.5 Routine Maintenance Commands
```bash
npm run doctor                # Full health check (PM2, SQLite, IPC, disk, sentinel)
npm run flush                 # Manual flush of bot-owned agy sessions (personal chats untouched)
pm2 logs wa-gateway           # Inspect Baileys gateway logs
pm2 logs agent-daemon         # Inspect agent runtime & session logs
```
