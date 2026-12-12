# AgenticWhatsappBot v2 — System Architecture, IPC & Storage Specification

> **Status:** Authoritative Reference  
> **Applicability:** `src/shared/`, `src/gateway/`, `src/agent-daemon/`, `src/mcp/`, `src/cli/`, `ecosystem.config.cjs`

---

## 1. Directory Tree & Access Control Matrix

| Path / Artifact | Sandboxed `agy` (`📦`) | Mod Bot `agy` (`🛡️`) | Elevated Owner `agy` (`🔒` / `🔓` Owner turn) | `wa-gateway` | `agent-daemon` | Purpose & Constraints |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`src/`** | **Denied** (Bot Kitchen) | **Denied** (Bot Kitchen) | Full (Owner turn) | Execute (`gateway/`) | Execute (`agent-daemon/`) | Modular v2 runtime source code. |
| **`AGENTS.md` / `.agents/` / `test/` / `.git/` / `package.json` / `ecosystem.config.*`** | **Denied** (Bot Kitchen) | **Denied** (Bot Kitchen) | Full (Owner turn) | — | Read (config/hooks) | Bot Kitchen files protected deterministically by `sandbox-guard-hook.js`. |
| **`data/`** | **Denied** | **Denied** | **Denied** (by policy) | R/W (`wa-auth.db`, `bot.db`, `gateway.sock`, `logged-out.json`) | R/W (`bot.db`, `ipc.secret`) | Private runtime databases, credentials, IPC socket (`0o600`), and secrets. |
| **`.env` / `.env.*`** | **Denied** | **Denied** | **Denied** (by policy) | Read-Only | Read-Only | Environment secrets and default parameters. |
| **`logs/`** | **Denied** (Bot Kitchen) | **Denied** (Bot Kitchen) | Read-Only | Write (`wa-gateway.jsonl`) | Write (`agent-daemon.jsonl`) | Size-rotated structured Pino JSONL logs (default 10 MiB). |
| **`docs/`** | Read-Only (broad RO) | Read-Only (broad RO) | Read-Only (unless Owner instructs edits) | — | — | Authoritative technical specifications. |
| **`sandbox/sessions/<id>`** | Full R/W/X (own dir only; other sessions denied) | Full R/W/X (own dir only; other sessions denied) | Full R/W/X | Read (media send) | Create / Clean | Ephemeral isolated workspace per session; inbound media staged into `<sandboxDir>/inbox/`; cleaned on TTL expiry. |
| **`sandbox/projects/`** | Read-Only (broad RO; writes denied) | Read-Only (broad RO; writes denied) | Full R/W/X | Read (media send) | Create | Persistent workspace reserved for Owner elevated sessions. |
| **`temp/media/`** | **Denied** (direct path); staged to `inbox/` via MCP | **Denied** (direct path); staged to `inbox/` via MCP | Scoped via MCP | R/W / Hourly GC | Read (staging via bridge) | Lazy-downloaded inbound/quoted media cache (24h TTL / 200 MB quota). |

---

## 2. Two-Process Topology (PM2 Independent Services)

Configured in `ecosystem.config.cjs` (both `exec_mode: "fork"`, `instances: 1`, `watch: false`):

```
+---------------------------------------------------------------------------------------------------+
| Process 1: wa-gateway (PM2: autorestart: true, stop_exit_codes: [42], max_memory_restart: 1200M)  |
|  - Baileys v7 WebSocket + SQLite Auth Store (data/wa-auth.db) with DH ratchet chain pruning       |
|  - Adaptive bot_mode detection (auto -> self | dedicated) + persistent JID/LID sync               |
|  - Offline backlog batch drainer (V8 heap backpressure at 650 MiB)                                |
|  - Inbound message ingestion into data/bot.db (SQLite WAL + FTS5) WITHOUT eager media downloads   |
|  - Lazy media download, async ffmpeg (stickers + WebP EXIF / Opus PTT), ref-counted Presence      |
|  - Exposes Authenticated Unix Domain Socket IPC Server: data/gateway.sock (mode 0600)             |
+---------------------------------------------------------------------------------------------------+
                                             ^
                                             | NDJSON over Unix Socket (Auth Secret + 23 RPCs + 4 Events)
                                             v
+---------------------------------------------------------------------------------------------------+
| Process 2: agent-daemon (PM2: autorestart: true, 24/7 nonstop)                                    |
|  - Auto-reconnecting IPC Client (pauses cleanly on logged_out / disconnect without restarting)    |
|  - Multi-prefix Router (! / . / /) + Two-Axis RBAC (User / Group Admin / Mod Bot / Owner Bot)     |
|  - Parallel SessionManager (FIFO per-session queue, sliding TTL or pure LRU, micro-summaries)     |
|  - Pre-Warm AgyProcessPool (up to 3 standby profiles: sandboxed, mod_elevated, elevated)          |
|  - Hybrid TurnFeedbackController (delayed bubble, edit-in-place for text, delete for media)       |
|  - Active Memory, 24/7 MessageScheduler, Group Triggers, Owner Approval Gate (!gate), !usage      |
|  - 24/7 AgyHistoryCleaner + 15-minute maintenance reaper (runs even while paused)                 |
|  - Authenticated Loopback HTTP Bridge: 127.0.0.1:${INTERNAL_BRIDGE_PORT} (default 39173)          |
+---------------------------------------------------------------------------------------------------+
                                             ^
                                             | HTTP + Authorization: Bearer <AGY_SESSION_TOKEN>
                                             v
+---------------------------------------------------------------------------------------------------+
| src/mcp/wa-mcp-server.js (Stdio MCP Server, 37 Baileys-Aware Tools)                               |
|  - Spawned per agy process over stdio JSON-RPC                                                    |
+---------------------------------------------------------------------------------------------------+
```

---

## 3. Unix Socket IPC Contract (`src/shared/ipc-protocol.js`)

- **Transport:** Newline-delimited JSON (NDJSON) over `data/gateway.sock` (`chmod 0o600`, stale socket unlinked on server start).
- **Authentication:** First frame from client MUST be `{"kind":"auth","secret":"<hex>"}` (secret from `IPC_SHARED_SECRET` env or auto-generated 32-byte hex in `data/ipc.secret` with `0o600`). Server enforces a 5-second auth timeout and replies `{"kind":"auth_ok"}` (or `auth_error` and destroys the socket).
- **Keepalive & Reconnect:** Client sends `ping` every 15s (server replies `pong`). On disconnect, client rejects all pending RPCs (default RPC timeout 25s) and reconnects with exponential backoff (`500ms`, 1.5x factor, capped at `3000ms`).

### 3.1 Gateway → Agent Events (`{"kind":"event","event":...,"payload":...}`)
1. **`gateway.state`**: `{ state: "starting"|"connecting"|"connected"|"disconnected"|"logged_out", configuredBotMode, effectiveBotMode, botJid, botLid, uptimeSeconds, reason?, statusCode? }`
2. **`gateway.pairing_code`**: `{ code, phoneNumber }`
3. **`message.received`**: `{ id, key, chatJid, chatAlt, senderJid, senderLid, senderName, fromMe, isOwner, isGroup, isBotMentioned, mentionedJids, effectiveBotMode, text, quoted, media, timestamp }`
4. **`group.participants_update`**: `{ groupJid, action: "add"|"remove"|"promote"|"demote", participants, author }`

### 3.2 Agent → Gateway RPC Methods (`src/gateway/actions.js` — 23 Methods)
| # | Method | Key Params | Response |
| :-: | :--- | :--- | :--- |
| 1 | `status` | `{}` | Gateway state snapshot (`state`, `effectiveBotMode`, `botJid`, `uptimeSeconds`). |
| 2 | `send_message` | `{ to, text, quoteMessageId?, mentions?, ephemeral? }` | `{ ok, messageId, messageIds }` (auto-chunked > 3,800 chars; indexed unless `ephemeral`). |
| 3 | `send_media` | `{ to, filePath, caption?, mimetype?, fileName?, asDocument?, ptt?, quoteMessageId? }` | `{ ok, messageId, mimetype }` (64 MB preview / 100 MB document cap). |
| 4 | `send_sticker` | `{ to, filePath, quoteMessageId?, packName?, author?, emojis? }` | `{ ok, messageId }` (32 MB input cap; async `ffmpeg` 512x512 WebP + EXIF). |
| 5 | `edit_message` | `{ to, messageId, text, mentions?, key?, requireFromMe?, promoteToIndexed? }` | `{ ok, messageId }`. |
| 6 | `delete_message` | `{ to, messageId, key?, requireFromMe? }` | `{ ok, messageId }`. |
| 7 | `mark_read` | `{ to, messageId, key? }` | `{ ok }` (skips `fromMe`). |
| 8 | `send_poll` | `{ to, name, values, selectableCount? }` | `{ ok, messageId }` (2–12 options). |
| 9 | `send_reaction` | `{ to, messageId, emoji, key? }` | `{ ok }`. |
| 10 | `set_presence` | `{ to, presence, turnId, ttlMs? }` | `{ ok, presence }` (ref-counted by `turnId`; `"*"` releases all). |
| 11 | `list_groups` | `{}` | `{ ok, data: [...] }` (`groupFetchAllParticipating`, syncs `chats` table). |
| 12 | `group_info` | `{ groupJid }` | `{ ok, data: { id, subject, owner, desc, size, participants } }`. |
| 13 | `check_number` | `{ phone, includeProfile? }` | `{ ok, data: { phone, exists, jid, lid, bio?, hasProfilePicture?, isBusiness?, business? } }`. |
| 14 | `download_media` | `{ messageId, expectedChatJids? }` | `{ ok, data: { messageId, mediaType, mimetype, fileName, filePath, sizeBytes, cached } }`. |
| 15 | `group_roles` | `{ groupJid, senderJid?, senderLid?, forceRefresh? }` | `{ ok, data: { senderIsGroupAdmin, senderIsMember, botIsGroupAdmin, isAnnouncementOnly, ... } }`. |
| 16 | `send_event` | `{ to, name, startDate, endDate?, description?, location?, call?, extraGuestsAllowed? }` | `{ ok, messageId }`. |
| 17 | `send_location` | `{ to, latitude, longitude, name?, address?, quoteMessageId? }` | `{ ok, messageId }`. |
| 18 | `send_contact` | `{ to, fullName, phone, organization?, quoteMessageId? }` | `{ ok, messageId }` (vCard 3.0). |
| 19 | `get_profile_picture` | `{ target, highRes? }` | `{ ok, data: { filePath, targetJid } }` (downloads to `temp/media/`). |
| 20 | `pin_message` | `{ to, messageId, action?, durationSeconds?, key? }` | `{ ok, messageId }` (24h / 7d / 30d). |
| 21 | `forward_message` | `{ to, messageId, force?, expectedChatJids? }` | `{ ok, messageId }`. |
| 22 | `send_group_status` | `{ to, text?, filePath?, mimetype?, backgroundColor?, font?, mentions? }` | `{ ok, messageId }` (`groupStatusMessageV2`, 16 MB media cap). |
| 23 | `group_admin` | `{ groupJid, action, participants?, subject?, description?, enabled?, messageId? }` | `{ ok, data }` (14 actions incl. join requests; anti-sabotage guards). |

---

## 4. Unified SQLite Schema (`data/bot.db`)

Managed by `src/shared/db.js` using Node.js native `node:sqlite` (`DatabaseSync`) with PRAGMAs `journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`, `foreign_keys = ON`.

Total: **17 base tables + 2 FTS5 virtual tables = 19 tables**:

1. **`messages`** & 2. **`messages_fts` (FTS5):** Full chat history (both inbound user messages and outbound bot replies) with `unicode61 remove_diacritics 2` triggers syncing `text`, `quoted_text`, `sender_name`, and `media_filename`. `pruneOldRawPayloads(14d)` nulls `raw_msg_json`/`raw_key_json` while retaining text & FTS5 search.
3. **`lid_map`:** Persistent bidirectional `lid <-> pn` mapping table.
4. **`sessions`:** Tracks `session_id`, `chat_jid`, `initiator_jid`, `initiator_name`, `is_owner_initiator`, `is_elevated`, `owner_only`, `session_tier` (`sandboxed | mod_shared | owner_shared | owner_admin`), `model`, `effort`, `agy_conversation_id`, `sandbox_dir`, `status` (`active | expired_unnotified | unbound`), `turn_count`, and timestamps.
5. **`session_messages`:** Maps every same-chat bot `wa_msg_id` to its `session_id` (cross-chat sends never bind); deleted atomically by `unbindSession(sessionId)` after the first expired reply receives `❌`.
6. **`session_overviews`:** Compact session summaries retained per chat (latest 10 per chat).
7. **`chat_settings`:** Per-chat `muted`, `allowed`, `model`, `effort`, and `group_status_policy` overrides (with LID↔PN fallback lookup).
8. **`group_status_audit`:** Tracks Group Status posts (`chat_jid`, `sender_jid`, `wa_msg_id`, `media_type`, `created_at`) for per-user cooldown and per-group hourly rate limits.
9. **`chat_memories`** & 10. **`chat_memories_fts` (FTS5):** Per-chat isolated active memory (`chat_jid`, `mem_key`, `category`, `triggers`, `content`, `protected`, `access_count`) synced to FTS5 via triggers.
11. **`scheduled_messages`:** 24/7 pending/sent/cancelled reminders (`id`, `chat_jid`, `created_by_jid`, `text`, `mentions_json`, `run_at`, `recurrence`, `status`, `last_error`).
12. **`blocked_users`:** Global blocked user JIDs (`user_jid`, `reason`, `created_at`).
13. **`system_settings`:** Key-value runtime overrides (`access_mode`, `session_ttl_ms`, `owner_alerts_enabled`).
14. **`group_triggers`:** Per-group static `welcome_enabled`/`welcome_template` and `goodbye_enabled`/`goodbye_template`.
15. **`bot_agy_sessions`:** Tracks every bot-owned `agy` `conversation_id` for safe 24/7 disk cleanup.
16. **`chats`:** Chat & group directory (`chat_jid`, `chat_alt`, `is_group`, `name`, `participant_count`, `bot_is_admin`, `last_message_at`, `last_sender_name`) powering `!chats`/`!groups` and `wa_list_chats`/`wa_list_groups`.
17. **`bot_roles`:** Persistent Mod Bot registry (`user_jid`, `user_lid`, `role`, `scope_type`, `allowed_chats_json`, `permissions_json`, `added_by`, `note`, `revoked_at`).
18. **`audit_logs`:** Structured audit trail (`timestamp`, `actor_jid`, `actor_name`, `actor_role`, `source_chat_jid`, `target_chat_jid`, `channel`, `action`, `params_summary`, `outcome`, `reason`, `session_id`).
19. **`approval_requests`:** Owner Approval Gate (`!gate`) queue with immutable `payload_json`, reusable active `slot_no` (partial unique index `WHERE status IN ('pending', 'granted')`), and atomic `claimApprovalForGrant`.

---

## 5. Authenticated Loopback HTTP Bridge (`src/agent-daemon/bridge-server.js`)

Listens strictly on `127.0.0.1:${INTERNAL_BRIDGE_PORT}` (default `39173`), rejects non-loopback IPs (`403`), caps JSON payloads at 2 MB, and requires `Authorization: Bearer <AGY_SESSION_TOKEN>` (registered and `bound: true`) on every request:

- **Internal Hook Contract:** `GET /internal/turn-policy`, `POST /internal/hook-audit`
- **Status & Discovery:** `GET /status`, `POST /list-chats`, `/list-groups`
- **Messaging & Rich Media:** `POST /send-message`, `/send-media`, `/send-sticker`, `/edit-message`, `/delete-message`, `/send-poll`, `/set-presence`, `/send-reaction`, `/send-event`, `/send-location`, `/send-contact`, `/get-profile-picture`, `/forward-message`, `/pin-message`, `/send-group-status`
- **Recall & Info:** `POST /group-info`, `/check-number`, `/chat-context`, `/search-messages`, `/get-media`, `/session-history`
- **Group Moderation:** `POST /group-admin`
- **Active Memory & Scheduler:** `POST /memory-recall`, `/memory-list`, `/memory-save`, `/memory-delete`, `/schedule-message`, `/list-schedules`, `/cancel-schedule`
- **Control Plane & Approval Gate:** `POST /admin-settings`, `/admin-sessions`, `/admin-roles`, `/admin-audit`, `/request-approval`

All authorization is enforced **server-side per turn** via `effectiveTier = min(sessionTier, turnSender.botRole)` (see [`docs/06-RBAC-AND-CONTROL-PLANE.md`](./06-RBAC-AND-CONTROL-PLANE.md)).

---

## 6. Exit Code `42` Pause & Zero-Restart Relogin Flow

1. On `DisconnectReason.loggedOut` (`401`), `403`, `411`, `440`, or 3 consecutive `500` (`badSession`) errors, `wa-gateway` writes `data/logged-out.json`, broadcasts `gateway.state = logged_out`, dispatches optional out-of-band alerts (`ALERT_WEBHOOK_URL` / Telegram), and exits with code **`42`**.
2. PM2 (`ecosystem.config.cjs`) configures `wa-gateway` with `autorestart: true` and **`stop_exit_codes: [42]`**, so transient crashes restart automatically while Exit Code `42` halts `wa-gateway` cleanly without restart loops.
3. `agent-daemon` receives `logged_out` (or IPC disconnect), switches `SessionManager` to **`PAUSED_WAITING_GATEWAY`**, stays online 24/7, and keeps running its 15-minute maintenance reaper (expired session GC, approval expiry, raw payload pruning, `AgyHistoryCleaner`, and stale sandbox cleanup).
4. Owner runs **`npm run relogin`**: stops `wa-gateway`, wipes `data/wa-auth.db` and `data/logged-out.json`, spawns `src/gateway/index.js --pair-only --ignore-sentinel` for Pairing Code login, and restarts **only `wa-gateway`** via PM2.
5. `agent-daemon` automatically reconnects to `data/gateway.sock`, receives `gateway.state = connected`, unpauses, triggers `scheduler.tick()`, and resumes serving WhatsApp without restarting.
