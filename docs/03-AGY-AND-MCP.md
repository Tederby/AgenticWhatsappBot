# Antigravity CLI (`agy`), Warm Stream Pool & WhatsApp MCP Specification

> **Status:** Authoritative Reference  
> **Applicability:** `core/agy-runner.js`, `core/wa-mcp-server.js`, `core/compactor.js`, `core/flush-agy.js`, `.agents/`

---

## 1. `agy` Execution Profiles & Model Defaults

`AgenticWhatsappBot` uses Google Antigravity CLI (`agy`) authenticated directly on the host/container (no hardcoded API keys required). Default models use the **Gemini 4 Hydrogen** family (configurable via `.env`):

| Tier / Role | Default Model | Default Effort | Execution Mode |
| :--- | :--- | :--- | :--- |
| **Tier 1: Fast Dispatcher** | `gemini-4-hydrogen-low` | `low` | Persistent warm `stream-json` pool (`WarmDispatcherPool`), 1-shot fallback |
| **Tier 2: Heavy Worker** | `gemini-4-hydrogen-medium` | `medium` | Ephemeral 1-shot `--output-format stream-json` inside `sandbox/runs/<taskId>` |
| **Tier 3: Supervisor Compactor** | `gemini-4-hydrogen-low` | `low` | Ephemeral 1-shot `--output-format stream-json`, WhatsApp messaging disabled |

---

## 2. Warm Persistent `stream-json` Protocol (`core/agy-runner.js`)

Spawning a cold `agy -p` process per WhatsApp message incurs 10-18 seconds of CLI, language server, and MCP startup overhead. To eliminate cold-start latency, `WarmAgySession` keeps persistent processes alive using:

```bash
agy --project whatsapp-bot \
    --model gemini-4-hydrogen-low \
    --effort low \
    --dangerously-skip-permissions \
    --input-format stream-json \
    --output-format stream-json
```

### 2.1 Wire Contract (NDJSON)
- **Stdin (Host -> `agy`):** One JSON object per line to trigger a turn:
  ```json
  {"event":"user","message":{"role":"user","content":"<prompt>"}}
  ```
- **Stdout (`agy` -> Host):** Real-time NDJSON events:
  - `init`: Signals process readiness and returns `conversation_id`.
  - `step_update`: Emits real-time `step_type`, tool names, and `text_delta` chunks, mapped by `describeStepProgress()` into live status updates for WhatsApp.
  - `result`: Terminal event for the turn carrying `status` (`SUCCESS` / `ERROR`), `response`, `duration_seconds`, and `usage` metrics.

### 2.2 Warm Pool & Standby Lifecycle (`WarmDispatcherPool`)
- Maintains per-chat warm sessions up to `MAX_WARM_SESSIONS` (default: 4) with LRU eviction.
- Pre-warms 1 Owner standby session on socket connect (`PREWARM_STANDBY=true`) so even the first message of a new Owner chat avoids cold start.
- **Non-Owner Isolation:** Non-owner sessions never claim the Owner standby, always launch with `--sandbox`, run inside `sandbox/` or `sandbox/runs/<taskId>`, and receive `AGY_IS_OWNER=false` plus `AGY_ALLOWED_CHAT_JID`.
- **Automatic Fallback:** If a warm session errors or disconnects mid-turn, it is disposed and the runner transparently falls back to 1-shot `executeAgy()`.

---

## 3. Bot-Owned `agy` History Tracking & Safe Flush

To prevent WhatsApp bot traffic from cluttering the Owner's personal `agy` conversations:

1. **Registry (`logs/bot-agy-sessions.json`):** Every `conversation_id` created by `WarmAgySession`, `executeAgy`, or `core/compactor.js` is registered via `registerBotAgySession()`.
2. **Scoped Deletion (`deleteAgySessionBrain` / `flushBotAgySessions`):** Removes matching artifacts strictly for bot-registered IDs across:
   - `~/.gemini/antigravity-cli/brain/<sessionId>`
   - `~/.gemini/antigravity-cli/conversations/<sessionId>*`
   - `~/.gemini/antigravity-cli/annotations/<sessionId>*`
   Personal `agy` sessions not present in `logs/bot-agy-sessions.json` are never touched.
3. **Retention Modes (`AGY_HISTORY_MODE`):**
   - `auto` (default): Automatically removes Worker and Compactor sessions on exit, and removes Dispatcher sessions on idle/purge/dispose.
   - `manual`: Retains bot sessions for debugging/inspection until explicitly cleared via `!flush` (WhatsApp) or `npm run flush` (`core/flush-agy.js`).

---

## 4. Antigravity Customizations & Permissions

- **Rules (`.agents/rules/*.md`):** Flat directory with YAML frontmatter (`trigger: always_on`, `trigger: glob`, or `trigger: model_decision`).
- **Skills (`.agents/skills/<name>/SKILL.md`):** On-demand procedures (`patch-baileys`, `whatsapp-features`, `analyze-whatsapp-payload`, `compact-overview`, `git-sync-and-push`).
- **MCP Configuration (`.agents/mcp_config.json`):** Registers `core/wa-mcp-server.js` over stdio. On Linux containers that read global MCP config, mirror it to `~/.gemini/config/mcp_config.json`.
- **Headless Permissions:** Headless `agy` runs use `--dangerously-skip-permissions` (plus `--sandbox` for Non-Owner) so local WhatsApp MCP tools are not soft-denied without a TTY.

---

## 5. WhatsApp MCP Server Tool Specifications (`core/wa-mcp-server.js`)

The stdio MCP server (`v0.2.0`) translates tool calls to the orchestrator bridge (`http://127.0.0.1:${INTERNAL_BRIDGE_PORT}`), attaching `X-Turn-Id` (`AGY_TURN_ID`) and `X-Agy-Role` (`AGY_ROLE`) headers. When `DISABLE_WA_MESSAGING=true` or `AGY_ROLE=compactor`, all outbound messaging tools are omitted. When `AGY_IS_OWNER=false` and `AGY_ALLOWED_CHAT_JID` is set, cross-chat sends and log/media queries are blocked.

| Tool | Bridge Endpoint | Parameters (`zod` schema) | Description |
| :--- | :--- | :--- | :--- |
| **`wa_status`** | `GET /status` | None | Socket connectivity, active models, warm pool health, fast/heavy slot counts, and uptime. |
| **`wa_send_message`** | `POST /send-message` | `to`, `text`, `quoteMessageId?`, `mentions?` | Send text/reply with optional `@phone`/`@lid` mentions. |
| **`wa_send_media`** | `POST /send-media` | `to`, `filePath`, `caption?`, `mimetype?`, `fileName?`, `asDocument?`, `ptt?`, `quoteMessageId?` | Send document (`.docx`, `.pdf`, `.xlsx`, `.zip`, etc.), image, video, or audio/voice note strictly from `sandbox/` or `temp/media/` with resolved MIME type. |
| **`wa_send_sticker`** | `POST /send-sticker` | `to`, `filePath`, `quoteMessageId?` | Send WebP or auto-convert image/video via `ffmpeg` to native 512x512 WhatsApp sticker. |
| **`wa_edit_message`** | `POST /edit-message` | `to`, `messageId`, `text`, `mentions?` | Edit a previously sent bot message in place. |
| **`wa_delete_message`** | `POST /delete-message` | `to`, `messageId` | Revoke/delete a previously sent bot message. |
| **`wa_send_poll`** | `POST /send-poll` | `to`, `name`, `values` (2-12), `selectableCount?` | Send a native WhatsApp poll. |
| **`wa_set_presence`** | `POST /set-presence` | `to`, `presence` (`composing`\|`recording`\|`paused`), `ttlMs?` | Update chat typing/recording indicator. |
| **`wa_group_info`** | `POST /group-info` | `groupJid` | Fetch group subject, owner, description, member count, and participant admin roles. |
| **`wa_react`** | `POST /send-reaction` | `to`, `messageId`, `emoji` | React to a message with an emoji (or `""` to clear). |
| **`wa_read_logs`** | Local disk (`logs/*.jsonl`) | `chatJid?`, `limit?` (1-50, default 20) | Read recent chat history in chronological order (locked to `AGY_ALLOWED_CHAT_JID` for non-owners). |
| **`wa_get_media`** | Local disk (`temp/media/`) | `mediaId?`, `limit?` (1-20, default 10) | Inspect metadata and local paths for downloaded inbound/quoted media (chat-scoped for non-owners). |

---

## 6. Git & Meta-Coding Policy

When Worker `agy` patches `whatsapp/`:
1. Work on an isolated `agent/<topic>` branch (never commit directly to `main`/`master`).
2. Stage only explicitly modified files (never `git add -A` or `git add .`).
3. Verify syntax with `npm run check` (`node --check`).
4. Never push directly to `main` or restart live services without explicit Owner approval.
