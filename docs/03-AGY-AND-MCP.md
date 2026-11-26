# Antigravity CLI (`agy`), Warm Pool, Active Memory & 30-Tool MCP Specification

> **Version:** 2.0.0  
> **Status:** Authoritative Reference  
> **Applicability:** `src/agent-daemon/agy-pool.js`, `src/agent-daemon/prompt-builder.js`, `src/agent-daemon/history-cleaner.js`, `src/mcp/wa-mcp-server.js`, `.agents/`

---

## 1. Unified Warm `stream-json` Execution Model

Instead of splitting light vs. heavy tasks into disconnected tiers (which broke conversation continuity in v1), v2 runs **one unified warm `agy` process per `!agent` session**:

```bash
agy --project whatsapp-bot \
    --model gemini-4-hydrogen-medium \
    --effort medium \
    [--sandbox] \
    --dangerously-skip-permissions \
    --input-format stream-json \
    --output-format stream-json
```

### 1.1 Pre-Warm Standby Pool (`src/agent-daemon/agy-pool.js`)
- Keeps up to 2 lightweight pre-warmed standby processes ready for the global default model (`gemini-4-hydrogen-medium`):
  - **`sandboxed`** (`--sandbox`, own isolated empty `sandbox/sessions/sb_<id>` directory)
  - **`elevated`** (Owner full privilege, `cwd = rootDir`)
- Each process starts with a unique random `AGY_SESSION_TOKEN` registered as `bound: false` on `BridgeServer`.
- When a `!agent` session claims a standby matching its profile and `(model, effort)`, `AgyProcessPool.claim()` binds that token immediately to `{ sessionId, chatJid, isOwner, isElevated, sandboxDir }` and replenishes the standby in the background.
- If a chat has a custom per-chat `!model` override (e.g. `gemini-4-hydrogen-low`), `claim()` spawns a dedicated warm process with that exact model & effort, and all subsequent reply turns in that session remain 100% warm.

### 1.2 NDJSON Stream Protocol
- **Stdin (`agent-daemon` → `agy`):** `{"event":"user","message":{"role":"user","content":"<prompt>"}}`
- **Stdout (`agy` → `agent-daemon`):**
  - `init`: Captures `conversation_id` and registers it in SQLite `bot_agy_sessions`.
  - `step_update`: Maps live tool calls (`wa_search_messages`, `wa_chat_context`, `wa_check_number`, `search_web`, `run_command`, `write`, `wa_send_media`, etc.) via `describeStepProgress()` into Indonesian progress labels for `TurnFeedbackController`.
  - `result`: Delivers final `response`, `status`, `duration_seconds`, and `usage`.

---

## 2. Clean Prompting, Quote Protocol & Compact Overviews

1. **Turn 1 (`buildInitialSessionPrompt`):** Sends only structured metadata (chat JID, sender name/JID/role, sandbox dir, attached media if any), the clean text after `!agent`, and a 1-line index of recent past session topics (if any exist within 24h).
2. **Special Quoted Context Handling:** When the user quotes a message, `[QUOTED MESSAGE - KONTEKS UTAMA]` embeds the quoted message ID, sender, text, and lazy-downloaded quoted media, instructing the agent to pull 5–7 surrounding messages via `wa_chat_context(aroundMessageId, before: 5, after: 2)` if surrounding context is relevant and paginate backward only if the topic continues.
3. **Follow-Up Turns (`buildFollowUpPrompt`):** Ultra-compact (`[LANJUTAN SESI]` with sender identity/role + reply text) because native conversation context already lives inside the warm `agy` process.
4. **Pre-Purge Micro-Summary (`buildCompactSummaryPrompt`):** When a session hits sliding TTL, outbound WhatsApp tools are disabled on its bridge token (`disabled: true`), a 20s micro-summary prompt captures ≤350 characters (`Topik:` + `Ringkasan:`), and the summary is stored in SQLite `session_overviews`.

---

## 3. 24/7 Bot-Owned `agy` History Hygiene (`src/agent-daemon/history-cleaner.js`)

To guarantee WhatsApp traffic never pollutes the Owner's personal `agy` conversations:
1. Every `conversation_id` spawned by the bot is recorded in SQLite `bot_agy_sessions`.
2. On session expiry (under `AGY_HISTORY_MODE=auto`) or manual flush (`!flush` / `npm run flush`), `AgyHistoryCleaner` deletes ONLY bot-recorded IDs across:
   - `~/.gemini/antigravity-cli/brain/<conversationId>`
   - `~/.gemini/antigravity-cli/conversations/<conversationId>*`
   - `~/.gemini/antigravity-cli/annotations/<conversationId>*`
3. A 15-minute background sweep runs continuously inside `agent-daemon` even while paused due to WhatsApp logout. Personal `agy` chats (never in `bot_agy_sessions`) are untouched.

---

## 4. WhatsApp MCP Server v2.0.0 Tool Specifications (`src/mcp/wa-mcp-server.js`)

Every tool forwards `Authorization: Bearer ${AGY_SESSION_TOKEN}` to `http://127.0.0.1:${INTERNAL_BRIDGE_PORT}`:

| # | Tool | Bridge Endpoint | Parameters (`zod`) | Purpose |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **`wa_status`** | `GET /status` | None | Gateway state, adaptive `bot_mode`, active parallel sessions, pool, and DB stats. |
| 2 | **`wa_send_message`** | `POST /send-message` | `to`, `text`, `quoteMessageId?`, `mentions?` | Send text (auto-chunked >3,800 chars) with quotes and `@phone`/`@lid` mentions. |
| 3 | **`wa_send_media`** | `POST /send-media` | `to`, `filePath`, `caption?`, `mimetype?`, `fileName?`, `asDocument?`, `ptt?`, `quoteMessageId?` | Send images, videos, Opus voice notes (`ptt: true`), or uncompressed documents (`asDocument: true`). |
| 4 | **`wa_send_sticker`** | `POST /send-sticker` | `to`, `filePath`, `quoteMessageId?` | Send WebP or async-convert image/video via `ffmpeg` to 512x512 WebP sticker. |
| 5 | **`wa_edit_message`** | `POST /edit-message` | `to`, `messageId`, `text`, `mentions?` | Edit a previously sent bot text message in place. |
| 6 | **`wa_delete_message`** | `POST /delete-message` | `to`, `messageId` | Revoke/delete a previously sent bot message. |
| 7 | **`wa_send_poll`** | `POST /send-poll` | `to`, `name`, `values` (2–12), `selectableCount?` | Send native WhatsApp poll. |
| 8 | **`wa_set_presence`** | `POST /set-presence` | `to`, `presence` (`composing`\|`recording`\|`paused`), `ttlMs?` | Update typing/recording indicator (ref-counted by `turnId`). |
| 9 | **`wa_react`** | `POST /send-reaction` | `to`, `messageId`, `emoji` | React with emoji (or `""` to clear). |
| 10 | **`wa_group_info`** | `POST /group-info` | `groupJid` | Group subject, description, admins, and participant PN + LID list. |
| 11 | **`wa_check_number`** | `POST /check-number` | `phone`, `includeProfile?` | Validate WhatsApp registration (`sock.onWhatsApp`) + optional bio, avatar presence, and business profile. |
| 12 | **`wa_chat_context`** | `POST /chat-context` | `chatJid?`, `aroundMessageId?`, `beforeMessageId?`, `before?`, `after?`, `limit?` | Pull-based chat history recall around a quoted message or paginated backward (chat-locked in sandboxed mode). |
| 13 | **`wa_search_messages`** | `POST /search-messages` | `chatJid?`, `query?`, `sender?`, `mediaType?`, `sinceTs?`, `limit?` | Fast SQLite FTS5 search with LIKE fallback across the chat. |
| 14 | **`wa_get_media`** | `POST /get-media` | `messageId` | Lazy-download and return local path + metadata for media from any message in this chat. |
| 15 | **`wa_session_history`** | `POST /session-history` | `chatJid?`, `limit?` | Retrieve compact overviews of recent past `!agent` sessions in this chat. |
| 16 | **`wa_send_event`** | `POST /send-event` | `to`, `name`, `startDate`, `endDate?`, `description?`, `location?`, `call?` | Send native WhatsApp Calendar Event card with RSVP buttons. |
| 17 | **`wa_send_location`** | `POST /send-location` | `to`, `latitude`, `longitude`, `name?`, `address?`, `quoteMessageId?` | Send native clickable WhatsApp map pin. |
| 18 | **`wa_send_contact`** | `POST /send-contact` | `to`, `fullName`, `phone`, `organization?`, `quoteMessageId?` | Send native vCard contact card. |
| 19 | **`wa_get_profile_picture`** | `POST /get-profile-picture` | `target`, `highRes?` | Download HD profile picture into session sandbox `inbox/` for `read_file` or sticker conversion. |
| 20 | **`wa_forward_message`** | `POST /forward-message` | `to`, `messageId`, `force?` | Forward an existing message/media without re-uploading. |
| 21 | **`wa_pin_message`** | `POST /pin-message` | `to`, `messageId`, `action?`, `durationSeconds?` | Pin/unpin a message (24h/7d/30d). Enforces Group Admin RBAC in groups. |
| 22 | **`wa_send_group_status`** | `POST /send-group-status` | `to`, `text?`, `filePath?`, `backgroundColor?`, `font?`, `mentions?` | Post official Group Status Story (`groupStatusMessageV2`) for regular & Community sub-groups. Default open to all members (anti-spam rate-limited; admin-only on announcement groups; toggleable via `!groupstatus`). |
| 23 | **`wa_group_admin`** | `POST /group-admin` | `groupJid`, `action`, `participants?`, `subject?`, `description?`, `enabled?`, `messageId?` | Group moderation (`add`, `remove`, `promote`, `demote`, subject/desc, announcement/locked, invite links, delete member message, `list_join_requests`, `approve_join_requests`, `reject_join_requests`). Strictly enforces `senderIsGroupAdmin && botIsGroupAdmin` per turn. |
| 24 | **`wa_memory_recall`** | `POST /memory-recall` | `query?`, `keys?`, `category?`, `limit?` | Search/fetch isolated memories strictly for the current `chat_jid` (FTS5 + access tracking). |
| 25 | **`wa_memory_list`** | `POST /memory-list` | `limit?` | List saved memory keys, categories, triggers, and previews for the current `chat_jid`. |
| 26 | **`wa_memory_save`** | `POST /memory-save` | `key`, `category?`, `triggers?`, `content`, `protected?` | Upsert a concise memory (≤350 chars) isolated to current `chat_jid` with anti-poisoning validation. |
| 27 | **`wa_memory_delete`** | `POST /memory-delete` | `key?`, `id?` | Delete a memory in current `chat_jid` (collaborative for non-protected; Admin/Owner only for protected). |
| 28 | **`wa_schedule_message`** | `POST /schedule-message` | `to?`, `text`, `runAt?`, `delaySeconds?`, `recurrence?`, `mentions?` | Schedule a 24/7 one-shot, daily, or weekly reminder managed by `agent-daemon`. |
| 29 | **`wa_list_schedules`** | `POST /list-schedules` | `chatJid?` | List pending scheduled messages/reminders for the current chat. |
| 30 | **`wa_cancel_schedule`** | `POST /cancel-schedule` | `scheduleId` | Cancel a pending schedule (creator, Group Admin, or Owner). |
