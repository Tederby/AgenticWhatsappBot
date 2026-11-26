# Master Orchestrator, Heavy Worker Pool, Supervisor & Deployment Runbook

> **Status:** Authoritative Reference  
> **Target Module:** `core/` (Untouchable by Worker `agy`)

---

## 1. Core Module Responsibilities

| File | Responsibility |
| :--- | :--- |
| **`core/config.js`** | Centralized environment configuration: bot mode, JID/LID seeds, Gemini 4 Hydrogen defaults, Warm Pool flags, concurrency limits, `AGY_HISTORY_MODE`, and resolved workspace paths (`sandbox/runs/`, `sandbox/projects/`, `logs/bot-agy-sessions.json`). |
| **`core/agy-runner.js`** | `WarmAgySession` + `WarmDispatcherPool` (persistent `stream-json` + pre-warmed Owner standby), 1-shot `stream-json` worker runner with `onProgress` callbacks, `--sandbox` isolation for non-owners, and bot-only `agy` session registry & flush helpers. |
| **`core/wa-mcp-server.js`** | Stdio MCP server exposing 12 WhatsApp tools, forwarding `X-Turn-Id` / `X-Agy-Role` headers and enforcing `AGY_ALLOWED_CHAT_JID` chat boundaries for non-owners. |
| **`core/orchestrator.js`** | Master process coordinating the Baileys child, Dual-Lane Concurrency (Fast Lane + 3-slot Heavy Worker Pool), Fast-Path heavy routing, Owner priority queue, live-edited status bubbles, built-in commands, localhost HTTP bridge, and compaction locks. |
| **`core/compactor.js`** | Isolated offline Supervisor child process (`DISABLE_WA_MESSAGING=true`) updating `overview.md` within `OVERVIEW_MAX_CHARS` (2,000 chars) and performing optional crash rollback (`AUTO_ROLLBACK_ON_CRASH=true`). |
| **`core/flush-agy.js`** | Standalone CLI utility (`npm run flush`) to flush all bot-owned `agy` sessions from `~/.gemini/antigravity-cli/{brain,conversations,annotations}` without touching personal `agy` chats. |

---

## 2. Dual-Lane Concurrency & Live Thinking Feedback

1. **Fast Lane (Light Tasks & Triage):**
   - Serialized per `chatJid`, parallel across distinct chats up to `MAX_CONCURRENT_FAST_TURNS` (default: 5).
   - Uses `WarmDispatcherPool` for ~2s warm turn latency and logs per-turn telemetry (`warm`, `total`, `model`).
   - Group anti-spam throttling applies per-user cooldown (`USER_COOLDOWN_MS`), queue capacity caps (`MAX_QUEUE_SIZE`), and stale TTL (`QUEUE_TTL_MS`) for non-owners.
2. **Fast-Path Heavy Routing:**
   - Prompts containing clear heavy indicators (`git clone`, GitHub/GitLab/YouTube/TikTok/Instagram/AniList URLs, creating `.docx`/`.pdf`/`.xlsx`/`.pptx`/makalah/laporan/scripts, repository/document audits, or downloads) route directly to the Heavy Worker Pool without a Tier 1 triage hop.
3. **Heavy Worker Pool (`MAX_CONCURRENT_WORKERS = 3`):**
   - Runs up to 3 isolated heavy workers concurrently in ephemeral `sandbox/runs/<taskId>` directories.
   - Overflow tasks enter `heavyTaskQueue` with **Owner Priority** (Owner tasks insert ahead of Non-Owner tasks, FIFO within priority) and notify the user of their exact queue position (`#N`) plus how to cancel (`!cancel`).
4. **Live-Edited Status Bubble (`ENABLE_LIVE_STATUS_BUBBLE=true`):**
   - Heavy tasks send one status bubble and edit it in place (throttled by `STATUS_EDIT_THROTTLE_MS`, default 2,500ms) as `agy` emits `step_update` tool events, then replace it with the final summary or completion notice on exit.

---

## 3. Built-In WhatsApp Commands

Intercepted directly by `core/orchestrator.js` with zero LLM token usage:

| Command | Access | Action |
| :--- | :--- | :--- |
| **`!status`** | Owner | Reports socket status, Dispatcher/Worker models, Warm Pool readiness, Fast/Heavy active slots, queue length, `AGY_HISTORY_MODE`, tracked bot sessions count, and uptime. |
| **`!jobs`** | All Users | Displays all active Heavy Worker slots (sender, Owner badge, elapsed seconds, task snippet) and queued tasks. |
| **`!cancel`** | All Users | Cancels the sender's own active or queued heavy task(s). Owner may pass `!cancel <taskId>` to cancel a specific job. |
| **`!flush`** / **`!flush-agy`** / **`!flush-history`** | Owner | Disposes idle warm sessions, flushes all non-busy bot-owned `agy` sessions from `brain/`, `conversations/`, and `annotations/`, and re-warms standby. |
| **`!flush force`** | Owner | Same as `!flush`, without immediately spawning a new warm standby (leaves 0 bot sessions on disk until next chat). |
| **`!purge`** | Owner | Schedules Supervisor compaction for Owner sessions and resets Owner chat state once active tasks finish. |
| **`!abort`** | Owner | Aborts all active heavy workers, clears the heavy queue, and aborts any active fast turn in the current chat. |
| **`!restart-wa`** | Owner | Sends `shutdown` to `whatsapp/index.js` and forks a fresh Baileys child process after 2 seconds. |

---

## 4. Session Lifecycle & Compaction

- **Per-Chat Isolation:** Each chat tracks its own turn count and idle timer (`IDLE_PURGE_MS`, default 10m). Non-owner chats reaching `MAX_SESSION_TURNS` (default 10) recycle only that chat's session without affecting other chats.
- **Owner Compaction:** When an Owner session hits `MAX_SESSION_TURNS` or `!purge` is issued, `pendingCompaction` waits until all active fast turns and heavy workers drain, transitions to `COMPACTING` (blocking outbound WhatsApp routes with HTTP `403`), forks `core/compactor.js` with only Owner session logs, atomically updates `overview.md`, purges compacted Owner sessions, and resumes queued messages.

---

## 5. Linux / VPS Deployment Runbook

### 5.1 Prerequisites & Setup
```bash
node -v        # >= 20.0.0
git --version
ffmpeg -version
agy --version
agy models     # Verify available Gemini 4 Hydrogen slugs
```

```bash
cd /root/AgenticWhatsappBot
npm install
npm run check
cp .env.example .env
```

Mirror MCP configuration if your Linux `agy` installation reads global config:
```bash
mkdir -p ~/.gemini/config
cp .agents/mcp_config.json ~/.gemini/config/mcp_config.json
```

### 5.2 First-Time Pairing Code Authentication
```bash
node whatsapp/index.js
```
Link via **WhatsApp > Linked Devices > Link with phone number**, wait for `Socket connected successfully`, then stop with `Ctrl+C`.

### 5.3 Running 24/7 with PM2
Use `--no-autorestart` so Exit Code `42` (`DisconnectReason.loggedOut`) halts cleanly instead of causing an authentication retry loop:

```bash
pm2 start core/orchestrator.js --name agentic-wa-bot --no-autorestart
pm2 save
```

Reloading after `.env` or code updates:
```bash
pm2 restart agentic-wa-bot --update-env
```

### 5.4 Routine Operations
- **Live logs:** `pm2 logs agentic-wa-bot` or `logs/messages.jsonl`
- **Manual `agy` history cleanup:** `npm run flush` (or `!flush` / `!flush force` on WhatsApp)
- **Syntax verification:** `npm run check`
- **Re-pairing after logout (Exit Code `42`):** Clear `auth_info/` files (keep `.gitkeep`), run `node whatsapp/index.js`, then start PM2 again.
