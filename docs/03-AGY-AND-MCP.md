# Antigravity CLI (`agy`), Warm Pool, Active Memory & 37-Tool MCP Specification

> **Status:** Authoritative Reference  
> **Applicability:** `src/agent-daemon/agy-pool.js`, `src/agent-daemon/prompt-builder.js`, `src/agent-daemon/memory-engine.js`, `src/agent-daemon/history-cleaner.js`, `src/mcp/wa-mcp-server.js`

---

## 1. Unified Warm `stream-json` Execution Model

Every `!agent` session runs on a dedicated warm `agy` process communicating via NDJSON `stream-json`:

```bash
agy --project <whatsapp-bot | whatsapp-bot-mod | whatsapp-bot-owner> \
    --model <normalized-model> \
    [--effort <low|medium|high|xhigh|max>] \       # omitted for suffixed models like gemini-4-hydrogen-medium
    [--sandbox] \                                  # only when SANDBOX_USE_OS_SANDBOX=true (default: false)
    [--settings '{"allowNonWorkspaceAccess":true}'] \ # non-elevated workers
    [--add-dir <path> ...] \                       # only when SANDBOX_RO_MODE=curated
    --dangerously-skip-permissions \
    --input-format stream-json \
    --output-format stream-json
```

### 1.1 Pre-Warm Standby Pool & Worker Isolation (`src/agent-daemon/agy-pool.js`)
- **Three Runtime Profiles & Standby Slots:**
  - **`sandboxed`** (`PREWARM_SANDBOXED=true` by default): `cwd = sandbox/sessions/<id>`, scrubbed env, `--project whatsapp-bot`.
  - **`mod_elevated`** (`PREWARM_MOD=false` by default): `cwd = sandbox/sessions/<id>`, scrubbed env, `AGY_SESSION_MODE=mod_elevated`, `--project whatsapp-bot-mod`.
  - **`elevated`** (`PREWARM_OWNER=true` by default): `cwd = rootDir`, full env, `--project whatsapp-bot-owner` (used for `owner_admin` and `owner_shared`).
- **Environment Scrubbing (`buildScrubbedWorkerEnv`):** Non-elevated workers (`sandboxed` and `mod_elevated`) inherit only a safe OS allowlist (`PATH`, `HOME`, `USER`, `LANG`, `TZ`, `TERM`, `XDG_*`, proxy vars, `LC_*`, `NVM_*`, etc.) plus explicit bridge/sandbox variables (`INTERNAL_BRIDGE_PORT`, `AGY_SESSION_TOKEN`, `AGY_ROLE=session`, `AGY_SESSION_MODE`, `AGY_SANDBOX_DIR`, `AGY_BOT_ROOT`, `AGY_RO_MODE`, `AGY_RO_PATHS`, and `TMPDIR`/`TEMP`/`TMP` redirected to `<sandboxDir>/tmp`). Sensitive `.env` secrets are stripped. Optional `WORKER_UID`/`WORKER_GID` can further drop OS privileges on Linux.
- **Standby Claiming & Per-Chat `!model`:** Each standby process receives a unique random `AGY_SESSION_TOKEN` registered as `bound: false` on `BridgeServer`. When `AgyProcessPool.claim()` matches the requested profile and `(model, effort)` against an idle standby, it binds the token to `{ sessionId, chatJid, sessionTier, isOwner, isElevated, sandboxDir }` and replenishes the standby asynchronously. If a chat has a custom per-chat `!model` override, `claim()` spawns a fresh warm process with that exact `(model, effort)`, and subsequent replies in that session remain warm.

### 1.2 NDJSON Stream Protocol & Dual Timeouts
- **Boot:** Waits up to `40,000ms` for `{"event":"init"}`, captures `conversation_id`, and registers it in SQLite `bot_agy_sessions`.
- **Stdin (`agent-daemon` → `agy`):** `{"event":"user","message":{"role":"user","content":"<prompt>"}}`
- **Stdout (`agy` → `agent-daemon`):**
  - `step_update`: Resets the inactivity watchdog, accumulates `agent_response` text deltas, and maps tool calls via `describeStepProgress()` into localized progress labels for `TurnFeedbackController`.
  - `result`: Delivers final `response`, `status` (`"SUCCESS"`), `duration_seconds`, and `usage`.
- **Dual Timeout Watchdogs:** Each turn enforces both a **hard cap** (`TURN_TIMEOUT_MS=1800000` [30m] for elevated, `SANDBOXED_TURN_TIMEOUT_MS=900000` [15m] for sandboxed) and an **inactivity watchdog** (`TURN_INACTIVITY_TIMEOUT_MS=300000` [5m] without stdout activity). On timeout/abort/dispose, `WarmAgyProcess` closes `stdin`, sends `SIGTERM`, and escalates to `SIGKILL` after `1,500ms`.

---

## 2. Clean Prompting, Quote Protocol, Active Memory & Compact Overviews

1. **Turn 1 (`buildInitialSessionPrompt`):** Sends structured session metadata (chat JID, sender name/JID/role, group admin status, sandbox dir, staged `inbox/` media paths), a **thin Turn-1 memory index** (up to 25 keys + first 3 triggers, no content), any triggered `<chat_memory_data>` matches (top 3 hits via word-boundary Unicode regex), up to 3 recent session overview topics from the last 24h, and the user's clean request.
2. **Special Quoted Context Handling:** When a user quotes a message, `[QUOTED MESSAGE - KONTEKS UTAMA]` includes the quoted message ID, sender, text, and staged quoted media, instructing the agent to pull surrounding messages via `wa_chat_context(aroundMessageId, before: 5, after: 2)` if surrounding context matters and paginate backward only if the topic continues.
3. **Follow-Up Turns (`buildFollowUpPrompt`):** Compact `[LANJUTAN SESI]` carrying the verified sender role tag (`[Owner Bot]`, `[Mod Bot]`, or `[User]`), deterministic downgrade warnings for shared elevated sessions, staged media, and any newly triggered chat memories.
4. **Per-Chat Active Memory (`src/agent-daemon/memory-engine.js`):** Supports 5 categories (`person`, `inside_joke`, `preference`, `fact`, `rule`), max 60 entries per chat (`MAX_MEMORIES_PER_CHAT`), content 3–350 chars, up to 8 triggers, and 8 anti-poisoning regex rules blocking prompt injection, RBAC bypass, or secret-file references. Non-protected entries are collaboratively editable; `protected` entries require Owner, Mod, or WhatsApp Group Admin.
5. **Pre-Purge Micro-Summary (`buildCompactSummaryPrompt`):** On sliding TTL expiry, `SessionManager` sets `disabled: true` on the bridge token (blocking all outbound/write routes), runs a 20-second summary prompt on the warm process, parses `Topik:` + summary (≤ 380 chars), and stores it in `session_overviews`.

---

## 3. 24/7 Bot-Owned `agy` History Hygiene (`src/agent-daemon/history-cleaner.js`)

To ensure WhatsApp sessions never clutter the Owner's personal `agy` conversations:
1. Every bot-spawned `conversation_id` (validated against `/^[a-zA-Z0-9_-]+$/`) is recorded in SQLite `bot_agy_sessions`.
2. On session expiry (under `AGY_HISTORY_MODE=auto` and `CLEANUP_AGY_HISTORY=true`) or manual flush (`!flush` / `npm run flush`), `AgyHistoryCleaner` removes **only** bot-recorded IDs from:
   - `~/.gemini/antigravity-cli/brain/<conversationId>`
   - `~/.gemini/antigravity-cli/conversations/<conversationId>*`
   - `~/.gemini/antigravity-cli/annotations/<conversationId>*`
3. A 15-minute maintenance reaper runs continuously inside `agent-daemon` (even while paused during WhatsApp logout) and also cleans stale directories strictly inside `sandbox/sessions/`. Personal `agy` conversations are never touched.

---

## 4. WhatsApp MCP Server — Complete 37-Tool Specification (`src/mcp/wa-mcp-server.js`)

Runs as `McpServer({ name: "whatsapp", version: "2.0.0" })` over `StdioServerTransport` (never writes to `stdout`). Every tool forwards `Authorization: Bearer ${AGY_SESSION_TOKEN}` to `http://127.0.0.1:${INTERNAL_BRIDGE_PORT || 39173}` with a 20s default timeout (60s for media/sticker/group-status, 30s for profile picture, 25s for `list_groups`).

### 4.1 Messaging, Media & Presence (Tools 1–9)
| # | Tool | Bridge Endpoint | Parameters (`zod`) | Purpose & Notes |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **`wa_status`** | `GET /status` | None | Daemon/gateway health, adaptive `bot_mode`, active sessions, pool, DB stats. **Mod/Owner only** (`403` for sandboxed). |
| 2 | **`wa_send_message`** | `POST /send-message` | `to`, `text`, `quoteMessageId?`, `mentions?` | Send text (auto-chunked > 3,800 chars, code-fence safe) with quote and `@phone`/`@lid` mentions. |
| 3 | **`wa_send_media`** | `POST /send-media` | `to`, `filePath`, `caption?`, `mimetype?`, `fileName?`, `asDocument?`, `ptt?`, `quoteMessageId?` | Send image, video, Opus voice note (`ptt: true`), or lossless document (`asDocument: true`, up to 100 MB; preview media up to 64 MB). |
| 3b | **`wa_send_album`** | `POST /send-album` | `to`, `items` (2–30 paths or `{ filePath, caption?, mimetype? }`), `caption?`, `quoteMessageId?` | Send a native Baileys v7 WhatsApp album (`albumMessage` parent + child media with `albumParentKey`), max 64 MB/file & 256 MB total. |
| 4 | **`wa_send_sticker`** | `POST /send-sticker` | `to`, `filePath`, `quoteMessageId?`, `packName?`, `author?`, `emojis?` | Send WebP or async-convert image/video (up to 32 MB) via `ffmpeg` to 512x512 WebP with injected EXIF metadata (defaults: `"AgenticBot"` / `"agy"`). |
| 5 | **`wa_edit_message`** | `POST /edit-message` | `to`, `messageId`, `text`, `mentions?` | Edit a bot-authored (`fromMe === true`) text message in place. |
| 6 | **`wa_delete_message`** | `POST /delete-message` | `to`, `messageId` | Revoke a bot-authored (`fromMe === true`) message. Non-bot messages are rejected (`403`). |
| 7 | **`wa_send_poll`** | `POST /send-poll` | `to`, `name`, `values` (2–12), `selectableCount?` (1–12, default 1) | Send a native WhatsApp poll. |
| 8 | **`wa_set_presence`** | `POST /set-presence` | `to`, `presence` (`composing`\|`recording`\|`paused`), `ttlMs?` (5000–300000) | Update typing/recording indicator (ref-counted by `turnId`). |
| 9 | **`wa_react`** | `POST /send-reaction` | `to`, `messageId`, `emoji` | React with emoji (or `""` to clear). |

### 4.2 Recall, Info & Native Rich WhatsApp Features (Tools 10–23)
| # | Tool | Bridge Endpoint | Parameters (`zod`) | Purpose & Notes |
| :-: | :--- | :--- | :--- | :--- |
| 10 | **`wa_group_info`** | `POST /group-info` | `groupJid` | Group subject, description, admins, and participant PN + LID list. |
| 11 | **`wa_check_number`** | `POST /check-number` | `phone`, `includeProfile?` (default `true`) | Check WhatsApp registration (`sock.onWhatsApp`) + optional bio, avatar presence, and business profile. Sandboxed rate-limited to 5 recon calls/turn. |
| 12 | **`wa_chat_context`** | `POST /chat-context` | `chatJid?`, `aroundMessageId?`, `beforeMessageId?`, `before?` (0–30, def 5), `after?` (0–20, def 2), `limit?` (1–50, def 10) | Pull-based chat history recall around a quoted message or paginated backward (chat-locked in sandboxed mode). |
| 13 | **`wa_search_messages`** | `POST /search-messages` | `chatJid?`, `query?`, `sender?`, `mediaType?` (`image`\|`video`\|`audio`\|`document`\|`sticker`), `sinceTs?`, `limit?` (1–50, def 20) | SQLite FTS5 search with `LIKE` fallback across user and bot messages. |
| 14 | **`wa_get_media`** | `POST /get-media` | `messageId` | Lazy-download media (up to 25 MB) with fail-closed chat scope and stage into `<sandboxDir>/inbox/`. |
| 15 | **`wa_session_history`** | `POST /session-history` | `chatJid?`, `limit?` (1–10, def 5) | Retrieve compact overviews of recent past `!agent` sessions in the chat. |
| 16 | **`wa_send_event`** | `POST /send-event` | `to`, `name`, `description?`, `startDate`, `endDate?`, `location?`, `call?` (`audio`\|`video`), `extraGuestsAllowed?` | Send a native WhatsApp Calendar Event card with RSVP buttons. |
| 17 | **`wa_send_location`** | `POST /send-location` | `to`, `latitude`, `longitude`, `name?`, `address?`, `quoteMessageId?` | Send a native clickable WhatsApp map pin. |
| 18 | **`wa_send_contact`** | `POST /send-contact` | `to`, `fullName`, `phone`, `organization?`, `quoteMessageId?` | Send a native vCard 3.0 contact card. |
| 19 | **`wa_get_profile_picture`** | `POST /get-profile-picture` | `target`, `highRes?` (default `true`) | Download profile picture into `<sandboxDir>/inbox/`. Sandboxed shares the 5 recon calls/turn cap. |
| 20 | **`wa_forward_message`** | `POST /forward-message` | `to`, `messageId`, `force?` | Forward an existing message/media with fail-closed source chat scope validation. |
| 21 | **`wa_pin_message`** | `POST /pin-message` | `to`, `messageId`, `action?` (`pin`\|`unpin`, def `pin`), `durationSeconds?` (86400\|604800\|2592000, def 604800) | Pin or unpin a message. In groups, enforces live WA Group Admin RBAC per turn. |
| 22 | **`wa_send_group_status`** | `POST /send-group-status` | `to`, `text?`, `filePath?`, `mimetype?`, `backgroundColor?`, `font?` (0–5), `mentions?` | Post Group Status Story (`groupStatusMessageV2`, 16 MB media cap) for regular & Community sub-groups. Default open to all members (3m/user cooldown, 6/hr/group; admin-only on announcement groups; configurable via `!groupstatus`). |
| 23 | **`wa_group_admin`** | `POST /group-admin` | `groupJid`, `action` (14 actions), `participants?`, `subject?`, `description?`, `enabled?`, `messageId?` | Group moderation: `add`, `remove`, `promote`, `demote`, `update_subject`, `update_description`, `set_announcement`, `set_locked`, `get_invite_link`, `revoke_invite_link`, `delete_member_message`, `list_join_requests`, `approve_join_requests`, `reject_join_requests`. Strictly requires live `senderIsGroupAdmin && botIsGroupAdmin` per turn. |

### 4.3 Per-Chat Active Memory & 24/7 Scheduler (Tools 24–30)
| # | Tool | Bridge Endpoint | Parameters (`zod`) | Purpose & Notes |
| :-: | :--- | :--- | :--- | :--- |
| 24 | **`wa_memory_recall`** | `POST /memory-recall` | `chatJid?`, `query?`, `keys?`, `category?`, `limit?` (1–30, def 10) | FTS5/key recall of isolated chat memories (`chatJid` cross-chat allowed for Owner & in-scope Mod). |
| 25 | **`wa_memory_list`** | `POST /memory-list` | `chatJid?`, `limit?` (1–100, def 60) | List memory keys, categories, triggers, and previews for the chat. |
| 26 | **`wa_memory_save`** | `POST /memory-save` | `chatJid?`, `key` (2–64), `category?` (def `fact`), `triggers?`, `content` (3–350), `protected?` | Upsert a concise memory with anti-poisoning validation (max 60/chat). |
| 27 | **`wa_memory_delete`** | `POST /memory-delete` | `chatJid?`, `key?`, `id?` | Delete a memory (collaborative for non-protected; Owner/Mod/Group Admin for `protected`). |
| 28 | **`wa_schedule_message`** | `POST /schedule-message` | `to?`, `text` (1–2000), `runAt?`, `delaySeconds?` (min 10), `recurrence?` (`once`\|`daily`\|`weekly`), `mentions?` | Schedule a 24/7 reminder (10s to 90d horizon; max 5/user [Owner/Mod exempt], max 15/chat). |
| 29 | **`wa_list_schedules`** | `POST /list-schedules` | `chatJid?` | List pending scheduled reminders for the chat. |
| 30 | **`wa_cancel_schedule`** | `POST /cancel-schedule` | `scheduleId` | Cancel a pending schedule (creator, Group Admin, Mod, or Owner). |

### 4.4 Discovery, Control Plane & Owner Approval Gate (Tools 31–37)
| # | Tool | Bridge Endpoint | Parameters (`zod`) | Purpose & Notes |
| :-: | :--- | :--- | :--- | :--- |
| 31 | **`wa_list_chats`** | `POST /list-chats` | `type?` (`all`\|`group`\|`dm`, def `all`), `query?`, `onlyMuted?`, `onlyWhitelisted?`, `limit?` (1–100, def 40) | **Mod/Owner only.** Lists indexed chats from SQLite `chats` (Owner private DM hidden from Mod). |
| 32 | **`wa_list_groups`** | `POST /list-groups` | `query?`, `refresh?` (def `true`), `onlyMuted?`, `onlyWhitelisted?`, `limit?` (1–100, def 50) | **Mod/Owner only.** Lists groups with optional live `groupFetchAllParticipating` refresh. |
| 33 | **`wa_admin_settings`** | `POST /admin-settings` | `action` (16 actions), `chatJid?`, `userJid?`, `reason?`, `policy?`, `welcomeEnabled?`, `welcomeTemplate?`, `goodbyeEnabled?`, `goodbyeTemplate?`, `model?`, `effort?`, `mode?`, `ttl?`, `enabled?` | **Mod/Owner Control Plane.** Mod (in scope): `mute`, `unmute`, `blockuser`, `unblockuser`, `list_blocked`, `set_groupstatus`, `get_trigger`, `set_trigger`, `reset_trigger`. Owner-only: `set_model`, `reset_model`, `set_access_mode`, `whitelist_allow`, `whitelist_disallow`, `set_ttl`, `set_alerts`. |
| 34 | **`wa_admin_sessions`** | `POST /admin-sessions` | `action?` (`list`\|`end`, def `list`), `sessionId?` | **Mod/Owner only.** Lists or terminates active sessions (Mod cannot view Owner DM sessions or end `owner_admin`/`owner_shared` sessions). |
| 35 | **`wa_admin_roles`** | `POST /admin-roles` | `action?` (`list`\|`add_mod`\|`set_scope`\|`remove_mod`, def `list`), `userJid?`, `scopeType?` (`global`\|`chats`), `allowedChats?`, `note?` | **Owner-only.** Manages Mod Bot roles and scopes in SQLite `bot_roles`. |
| 36 | **`wa_admin_audit`** | `POST /admin-audit` | `actorJid?`, `actorRole?`, `action?`, `outcome?` (`allowed`\|`denied`\|`error`), `targetChatJid?`, `limit?` (1–100, def 25) | **Mod/Owner only.** Queries SQLite `audit_logs` (Mod restricted to own `actorJid`). |
| 37 | **`wa_request_approval`** | `POST /request-approval` | `actionType` (`escalated_prompt`\|`cross_chat_send`\|`tool_action`), `summary` (3–300), `payload` (`object`), `ttlSeconds?` (60–86400) | Submits an immutable escalation request to the Owner Approval Gate (`!gate`). Rate-limited to 2 requests/turn; Owner approves/vetoes solely via `!gate` in WhatsApp. |
