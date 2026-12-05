# AgenticWhatsappBot v2 — System Architecture, IPC & Storage Specification

> **Version:** 2.2.0  
> **Status:** Authoritative Reference  
> **Applicability:** `src/shared/`, `src/gateway/`, `src/agent-daemon/`, `src/mcp/`, `src/cli/`, `ecosystem.config.cjs`

---

## 1. Directory Tree & Access Control Matrix

| Path / Artifact | Sandboxed `agy` Session | Elevated Owner `agy` Session | `wa-gateway` | `agent-daemon` | Purpose & Constraints |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`src/`** | Denied | Read-Only (Controlled) | Execute (`gateway/`) | Execute (`agent-daemon/`) | Modular v2 runtime source code. |
| **`data/`** | Denied | Denied | R/W (`wa-auth.db`, `bot.db`, `gateway.sock`, `logged-out.json`) | R/W (`bot.db`, `ipc.secret`) | Private runtime databases, credentials, IPC socket (`0o600`), and secrets. Never exposed to AI. |
| **`.env`** | Denied | Denied | Read-Only | Read-Only | Environment secrets and default parameters. |
| **`AGENTS.md` / `.agents/` / `docs/`** | Read-Only | Read-Only | — | — | Agent rules, skills, MCP config, and technical docs. |
| **`sandbox/sessions/<id>`** | Full R/W/X (`--sandbox`) | Full R/W/X | Read (media send) | Create / Clean | Ephemeral isolated workspace per `!agent` session; cleaned on TTL expiry. |
| **`sandbox/projects/`** | Denied | Full R/W/X | Read (media send) | Create | Persistent workspace reserved for Owner elevated sessions. |
| **`temp/media/`** | Scoped via MCP | Scoped via MCP | R/W/GC | Read (via bridge) | Lazy-downloaded inbound/quoted media (24h TTL / 200 MB quota). |
| **`logs/`** | Denied | Read-Only | Write (`wa-gateway.jsonl`) | Write (`agent-daemon.jsonl`) | Rotated structured Pino JSONL logs. |

---

## 2. Two-Process Topology (PM2 Independent Services)

```
+---------------------------------------------------------------------------------------------------+
| Process 1: wa-gateway (PM2, autorestart: false)                                                   |
|  - Baileys v7 WebSocket + SQLite Auth Store (data/wa-auth.db)                                     |
|  - Adaptive bot_mode detection (auto -> self | dedicated) + JID/LID sync                          |
|  - Inbound message ingestion into data/bot.db (SQLite WAL + FTS5) WITHOUT eager media downloads   |
|  - Lazy media download, async ffmpeg (stickers/Opus PTT), ref-counted PresenceManager (by turnId) |
|  - Exposes Authenticated Unix Domain Socket IPC Server: data/gateway.sock (mode 0600)             |
+---------------------------------------------------------------------------------------------------+
                                             ^
                                             | NDJSON over Unix Socket (Auth Secret + RPC + Events)
                                             v
+---------------------------------------------------------------------------------------------------+
| Process 2: agent-daemon (PM2, autorestart: true, 24/7 nonstop)                                    |
|  - Auto-reconnecting IPC Client (pauses cleanly on LOGGED_OUT without exiting or restarting)      |
|  - Multi-prefix Router (! / .) + Access Control (open/mute/blockuser/whitelist)                   |
|  - Parallel SessionManager (keyed by sessionId, sliding TTL, compact overview capture)            |
|  - Pre-Warm AgyProcessPool (1 sandboxed + 1 elevated standby, dynamic per-chat !model spawns)     |
|  - Hybrid TurnFeedbackController (delayed bubble, edit-in-place for text, delete for media)       |
|  - 24/7 AgyHistoryCleaner (prunes bot_agy_sessions & stale sandbox dirs even while paused)        |
|  - Authenticated Loopback HTTP Bridge: 127.0.0.1:${INTERNAL_BRIDGE_PORT} (Bearer Token per proc)  |
+---------------------------------------------------------------------------------------------------+
                                             ^
                                             | HTTP + Authorization: Bearer <AGY_SESSION_TOKEN>
                                             v
+---------------------------------------------------------------------------------------------------+
| `src/mcp/wa-mcp-server.js (stdio MCP Server v2.2.0, 36 Baileys-Aware Tools)`                        |
|  - Spawned per agy process over stdio JSON-RPC                                                    |
+---------------------------------------------------------------------------------------------------+
```

---

## 3. Unix Socket IPC Contract (`src/shared/ipc-protocol.js`)

Transport: Newline-delimited JSON (NDJSON) over `data/gateway.sock` (`chmod 0o600`).
Authentication: First frame from client MUST be `{"kind":"auth","secret":"<256-bit-hex>"}`; server replies `{"kind":"auth_ok"}` (or disconnects within 5s). Keepalive heartbeat uses `ping`/`pong` every 15s.

### 3.1 Gateway → Agent Events (`{"kind":"event","event":...,"payload":...}`)
- **`gateway.state`**: `{ state: "starting"|"connecting"|"connected"|"disconnected"|"logged_out", configuredBotMode, effectiveBotMode, botJid, botLid, uptimeSeconds, reason?, statusCode? }`
- **`gateway.pairing_code`**: `{ code, phoneNumber }`
- **`message.received`**: `{ id, key, chatJid, chatAlt, senderJid, senderLid, senderName, fromMe, isOwner, isGroup, isBotMentioned, mentionedJids, effectiveBotMode, text, quoted, media, timestamp }`

### 3.2 Agent → Gateway RPC Methods (`{"kind":"rpc_req","id":...,"method":...,"params":...}`)
| Method | Params | Response |
| :--- | :--- | :--- |
| `status` | `{}` | Gateway snapshot (`state`, `effectiveBotMode`, `botJid`, `uptimeSeconds`). |
| `send_message` | `{ to, text, quoteMessageId?, mentions? }` | `{ ok, messageId, messageIds }` (auto-chunked >3,800 chars). |
| `send_media` | `{ to, filePath, caption?, mimetype?, fileName?, asDocument?, ptt?, quoteMessageId? }` | `{ ok, messageId, mimetype }`. |
| `send_sticker` | `{ to, filePath, quoteMessageId? }` | `{ ok, messageId }` (async `ffmpeg` WebP 512x512). |
| `edit_message` | `{ to, messageId, text, mentions?, key? }` | `{ ok, messageId }`. |
| `delete_message` | `{ to, messageId, key? }` | `{ ok, messageId }`. |
| `send_poll` | `{ to, name, values, selectableCount? }` | `{ ok, messageId }`. |
| `send_reaction` | `{ to, messageId, emoji, key? }` | `{ ok }`. |
| `set_presence` | `{ to, presence, turnId, ttlMs? }` | `{ ok, presence }` (ref-counted by `turnId`). |
| `group_info` | `{ groupJid }` | `{ ok, data: { id, subject, owner, desc, size, participants } }`. |
| `check_number` | `{ phone, includeProfile? }` | `{ ok, data: { phone, exists, jid, lid, bio?, hasProfilePicture?, isBusiness?, business? } }`. |
| `download_media` | `{ messageId }` | `{ ok, data: { messageId, mediaType, mimetype, fileName, filePath, sizeBytes, cached } }`. |

---

## 4. Unified SQLite Schema (`data/bot.db`, WAL Mode)

Managed by `src/shared/db.js` using Node 24 native `node:sqlite`:
- **`messages` + `messages_fts` (FTS5):** Full chat history with triggers syncing `text`, `quoted_text`, `sender_name`, and `media_filename` for instant full-text search and `aroundMessageId` / `beforeMessageId` cursor pagination.
- **`lid_map`:** Persistent bidirectional `lid <-> pn` table.
- **`sessions`:** Tracks `session_id`, `chat_jid`, `initiator_jid`, `is_elevated`, `owner_only`, `session_tier` (`sandboxed | mod_shared | owner_shared | owner_admin`), `model`, `effort`, `agy_conversation_id`, `sandbox_dir`, `status` (`active | expired_unnotified | unbound`), `turn_count`, and timestamps.
- **`session_messages`:** Maps every bot `wa_msg_id` to its `session_id` (same-chat only; cross-chat sends never bind); deleted atomically by `unbindSession(sessionId)` after the first expired reply receives `❌`.
- **`session_overviews`:** Compact ≤400-char summaries (retaining latest 10 per chat).
- **`chat_settings`:** Per-chat `muted`, `allowed`, `model`, `effort`, and `group_status_policy` overrides (with LID↔PN fallback lookup).
- **`chats`:** Chat & group directory (`chat_jid`, `chat_alt`, `is_group`, `name`, `participant_count`, `bot_is_admin`, `last_message_at`, `last_sender_name`) powering `wa_list_chats` / `wa_list_groups`.
- **`bot_roles`:** Persistent Mod Bot registry (`user_jid`, `user_lid`, `role`, `scope_type`, `allowed_chats_json`, `added_by`, `note`, `revoked_at`).
- **`audit_logs`:** Structured audit trail of cross-chat actions, moderation, Control Plane updates, and PreToolUse hook denials.
- **`blocked_users`** & **`system_settings`** (`access_mode`, `session_ttl_ms`, `owner_alerts_enabled`).
- **`bot_agy_sessions`:** Tracks every bot-owned `agy` `conversation_id` for safe 24/7 cleanup.

---

## 5. Authenticated Loopback HTTP Bridge (`src/agent-daemon/bridge-server.js`)

Listens strictly on `127.0.0.1:${INTERNAL_BRIDGE_PORT}` and requires `Authorization: Bearer <AGY_SESSION_TOKEN>` on every request:
- `GET /internal/turn-policy`, `POST /internal/hook-audit` (per-turn deterministic PreToolUse hook contract)
- `GET /status` (Mod/Owner only)
- `POST /send-message`, `/send-media`, `/send-sticker`, `/edit-message`, `/delete-message`, `/send-poll`, `/set-presence`, `/send-reaction`
- `POST /group-info`, `/check-number`, `/chat-context`, `/search-messages`, `/get-media`, `/session-history`
- `POST /send-event`, `/send-location`, `/send-contact`, `/get-profile-picture`, `/forward-message`, `/pin-message`, `/send-group-status`, `/group-admin`
- `POST /memory-recall`, `/memory-list`, `/memory-save`, `/memory-delete`, `/schedule-message`, `/list-schedules`, `/cancel-schedule`
- `POST /list-chats`, `/list-groups`, `/admin-settings`, `/admin-sessions`, `/admin-roles`, `/admin-audit`

Security enforcement happens **strictly server-side per-turn** via `effectiveTier = min(sessionTier, turnSender.botRole)` (see `docs/06-RBAC-AND-CONTROL-PLANE.md`).

---

## 6. Exit Code `42` Pause & Zero-Restart Relogin Flow

1. On `DisconnectReason.loggedOut` (`401`), `403`, `411`, `440`, or 3x `500`, `wa-gateway` writes `data/logged-out.json`, emits `gateway.state = logged_out`, dispatches optional out-of-band alerts, and exits cleanly with code **`42`**.
2. `agent-daemon` receives `logged_out` (or IPC disconnect), switches `SessionManager` to **`PAUSED_WAITING_GATEWAY`**, stays online 24/7, and keeps running its TTL expiration & `AgyHistoryCleaner` sweeps.
3. Owner runs **`npm run relogin`**: stops `wa-gateway`, overwrites `data/wa-auth.db` and clears the sentinel, runs interactive Pairing Code login (`--pair-only`), and restarts **only `wa-gateway`** via PM2.
4. `agent-daemon` automatically reconnects to `data/gateway.sock`, receives `gateway.state = connected`, unpauses, and resumes serving WhatsApp without ever restarting.
