# AgenticWhatsappBot System Architecture & Process Specification

> **Status:** Authoritative Reference  
> **Applicability:** `core/orchestrator.js`, `core/agy-runner.js`, `core/wa-mcp-server.js`, `core/compactor.js`, `core/flush-agy.js`, `whatsapp/index.js`

---

## 1. Directory Tree & Access Control Matrix

| Path / Artifact | Worker `agy` (Owner) | Worker `agy` (Non-Owner) | Supervisor `agy` | Core Runtime | Purpose & Constraints |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`core/`** | Denied / Read-Only | Denied | Read-Only | Read / Execute | Master orchestrator, warm runner, MCP server, compactor, config, CLI flush. |
| **`auth_info/`** | Denied | Denied | Denied | Read / Write (`whatsapp/` only) | Baileys multi-device credentials. Never exposed to AI. |
| **`.env`** | Denied | Denied | Denied | Read-Only | Runtime secrets, JIDs, models, and feature flags. |
| **`AGENTS.md` / `.agents/`** | Read-Only | Read-Only | Read-Only | Read-Only | Agent rules, skills, and MCP configuration. |
| **`docs/`** | Read-Only | Read-Only | Read-Only | Read-Only | Authoritative engineering specifications. |
| **`overview.md`** | Read-Only | Denied | Read / Write | Read-Only | Living Owner context summary (capped at 2,000 chars). |
| **`whatsapp/`** | Mutable (Controlled) | Denied | Read-Only | Read / Execute | Baileys socket child, JID/LID resolver, MIME/media helpers. Requires `agent/*` branch + `npm run check`. |
| **`sandbox/runs/<taskId>`** | Full R/W/X | Full R/W/X (`--sandbox`) | Read / Clean | Create / Clean | Ephemeral per-task working directory deleted on task completion. |
| **`sandbox/projects/`** | Full R/W/X | Denied | Read-Only | Create | Persistent workspace reserved for Owner multi-session projects. |
| **`temp/media/`** | Read-Only (via MCP) | Chat-Scoped MCP Only | Denied | R/W/Delete | Inbound and quoted media storage (24h TTL / 200 MB quota). |
| **`logs/`** | Read-Only (via MCP) | Chat-Scoped MCP Only | Read-Only | R/W | `messages.jsonl`, `lid-cache.json`, and `bot-agy-sessions.json`. |

---

## 2. Process Topology & Communication Architecture

```
+---------------------------------------------------------------------------------------------------+
| core/orchestrator.js (Master Parent Process)                                                      |
|                                                                                                   |
|  - Operational State: RUNNING | COMPACTING | STOPPED_LOGGED_OUT                                   |
|  - Dual-Lane Concurrency:                                                                         |
|      1. Fast Lane: Per-chat FIFO, parallel across chats (max MAX_CONCURRENT_FAST_TURNS=5)         |
|      2. Heavy Pool: MAX_CONCURRENT_WORKERS=3 parallel slots + Owner-priority FIFO queue           |
|  - Per-Turn Outbound Tracking: outboundByTurnId (X-Turn-Id) + lastDispatcherOutboundPerChat       |
|  - Internal Localhost HTTP Bridge: 127.0.0.1:${INTERNAL_BRIDGE_PORT} (default 39173)              |
|                                                                                                   |
|   +-----------------------------------+       +-----------------------------------------------+   |
|   | whatsapp/index.js (Forked Child)  |       | core/agy-runner.js                            |   |
|   | - Baileys v7 socket & auth_info/  |       | - WarmDispatcherPool (persistent stream-json) |   |
|   | - JID/LID resolver + lid-cache    |       |   + 1 pre-warmed Owner standby                |   |
|   | - Accurate MIME & quoted media    |       | - 1-shot Heavy Workers (stream-json progress) |   |
|   | - Ref-counted presence heartbeat  |       | - Bot session registry (bot-agy-sessions.json)|   |
|   | - Edit/delete/poll/sticker/react  |       +-----------------------------------------------+   |
|   +-----------------------------------+                       ^                                   |
|            ^                    ^                             | stdio (JSON-RPC)                  |
|            | Node.js IPC        | Loopback HTTP               v                                   |
|            |                    |             +-----------------------------------------------+   |
|            |                    +-----------> | core/wa-mcp-server.js (stdio MCP Server)      |   |
|            |                                  | - 12 WhatsApp tools                           |   |
|            |                                  | - Sends X-Turn-Id & X-Agy-Role headers        |   |
|            |                                  | - Enforces AGY_ALLOWED_CHAT_JID for non-owner |   |
|            |                                  +-----------------------------------------------+   |
|            |                                                                                      |
|   +-----------------------------------+                                                           |
|   | core/compactor.js (Forked Child)  |  (Spawned only when Fast Lane & Heavy Pool are drained)   |
|   | - Updates overview.md (<=2000 ch) |                                                           |
|   | - Emergency whatsapp/ rollback    |                                                           |
|   +-----------------------------------+                                                           |
+---------------------------------------------------------------------------------------------------+
```

---

## 3. Parent-Child IPC Contract (`orchestrator.js` <-> `whatsapp/index.js`)

### 3.1 Child -> Parent Messages

```typescript
// 1. Socket Connection Status
{
  type: "status",
  payload: {
    status: "connecting" | "connected" | "disconnected" | "logged_out",
    botMode?: "self" | "dedicated",
    botJid?: string | null,
    botLid?: string | null,
    reason?: string,
    statusCode?: number
  }
}

// 2. Pairing Code Event (during initial linking)
{
  type: "pairing_code",
  payload: { code: string, phoneNumber: string }
}

// 3. Inbound WhatsApp Message
{
  type: "incoming_message",
  payload: {
    id: string,
    key: object,
    remoteJid: string,
    remoteJidAlt?: string | null,
    chatResolved: { raw: string, normalized: string, pn: string | null, lid: string | null },
    senderJid: string,
    senderLid?: string | null,
    senderName?: string | null,
    isOwner: boolean,
    isGroup: boolean,
    isMentioned: boolean,
    triggerMatched: boolean,
    triggerType: "prefix" | "mention" | "owner_dm" | "none",
    text: string,
    promptText: string,
    quoted?: {
      id: string,
      senderJid: string | null,
      text: string,
      mediaType: string | null,
      mimetype: string | null,
      fileName: string | null,
      hasMedia: boolean,
      mediaInfo?: object
    } | null,
    mediaInfo?: {
      mediaId: string,
      mediaType: string,
      mimetype: string,
      fileName: string,
      filePath: string,
      sizeBytes: number,
      isFromQuoted?: boolean
    } | null,
    timestamp: number
  }
}

// 4. Action Dispatch Result
{
  type: "action_result",
  payload: {
    requestId: string,
    ok: boolean,
    messageId?: string,
    data?: object,       // Populated for group_info
    mimetype?: string,   // Populated for send_media
    presence?: string,   // Populated for set_presence
    error?: string
  }
}

// 5. Child Error Event
{
  type: "error",
  payload: { message: string, stack?: string }
}
```

### 3.2 Parent -> Child Messages

| `type` | Payload Fields | Purpose |
| :--- | :--- | :--- |
| `send_message` | `{ requestId, to, text, quoteMessageId?, mentions? }` | Send text/reply with auto-extracted and explicit `@mentions`. |
| `send_media` | `{ requestId, to, filePath, caption?, mimetype?, fileName?, asDocument?, ptt?, quoteMessageId? }` | Send document, image, video, audio/voice note, or sticker with resolved MIME type. |
| `send_sticker` | `{ requestId, to, filePath, quoteMessageId? }` | Send WebP or auto-convert image/video via `ffmpeg` (`execFileSync`) into a 512x512 WebP sticker. |
| `edit_message` | `{ requestId, to, messageId, text, mentions?, key? }` | Edit a previously sent bot message in place (used for live thinking/progress bubbles). |
| `delete_message` | `{ requestId, to, messageId, key? }` | Revoke/delete a previously sent bot message. |
| `send_poll` | `{ requestId, to, name, values, selectableCount? }` | Send a native WhatsApp poll (2-12 options). |
| `set_presence` | `{ requestId, to, presence, ttlMs? }` | Control `composing`, `recording`, or `paused` presence with ref-counted heartbeat. |
| `send_reaction` | `{ requestId, to, messageId, emoji, key? }` | React to a message; terminal completion/error emojis also release presence. |
| `group_info` | `{ requestId, groupJid }` | Fetch group metadata, owner, description, and participant admin roles. |
| `shutdown` | `{}` | Cleanly clear presence timers, close Baileys socket, and exit with code `0`. |

---

## 4. Internal Bridge HTTP Routes & Outbound Isolation

The orchestrator listens exclusively on `127.0.0.1:${INTERNAL_BRIDGE_PORT}` (rejecting non-loopback IPs with HTTP `403`):

- `GET /status`
- `POST /send-message`
- `POST /send-media`
- `POST /send-sticker`
- `POST /edit-message`
- `POST /delete-message`
- `POST /send-poll`
- `POST /set-presence`
- `POST /send-reaction`
- `POST /group-info`

### Per-Turn Outbound Isolation (`X-Turn-Id` & `X-Agy-Role`)
When multiple Heavy Workers or a Fast Dispatcher run concurrently in the same group chat, per-chat timestamps would cause false positives where Worker A's reply hides Worker B's fallback stdout. To prevent this:
- `core/agy-runner.js` injects `AGY_TURN_ID` and `AGY_ROLE` into the agent environment.
- `core/wa-mcp-server.js` forwards `X-Turn-Id` and `X-Agy-Role` headers to the bridge.
- `core/orchestrator.js` records `outboundByTurnId.add(turnId)` per task/turn and keeps `lastDispatcherOutboundPerChat` strictly separated from `worker` traffic.

---

## 5. Exit Code `42` Protocol & Compaction Lock

1. **Exit Code `42` (Logged Out Hard Stop):** On `DisconnectReason.loggedOut` (401), `whatsapp/index.js` exits with code `42`. The orchestrator aborts active turns and workers, disposes warm sessions, closes the bridge, and terminates cleanly without looping. Transient crashes retry up to 3 times within 2 minutes before halting (and optionally rolling back uncommitted `whatsapp/` changes if `AUTO_ROLLBACK_ON_CRASH=true`).
2. **Two-Way Anti-Race Compaction Lock:**
   - Supervisor compaction (`core/compactor.js`) only runs when `activeHeavyWorkers.size === 0` and `activeChatTurns.size === 0`.
   - During `COMPACTING`, new messages remain queued and outbound WhatsApp messaging routes return HTTP `403`.
   - Compaction processes only Owner session logs (`s.isOwner === true`) and purges only those compacted Owner sessions rather than clearing unrelated user chats.

---

## 6. End-to-End Execution Flows

### Flow A: Light Message (Warm Fast Lane)
1. User sends `!ai halo` -> `whatsapp/index.js` starts `composing` presence and emits `incoming_message`.
2. `core/orchestrator.js` enqueues in chat queue -> acquires per-chat `WarmAgySession` (or claims pre-warmed Owner standby) -> writes NDJSON user turn to `stdin`.
3. `agy` (`gemini-4-hydrogen-low`) responds in ~2s via `wa_send_message` or stdout -> `whatsapp/index.js` clears `composing` presence -> orchestrator sends completion reaction.

### Flow B: Heavy Task (Fast-Path or Tier 1 Delegation -> 3-Slot Heavy Worker Pool)
1. User sends `!agent buatkan makalah tentang AI dalam bentuk .docx` (or `git clone ...`).
2. Fast-Path (or Tier 1 `<<<DEEP_WORKER_TASK>>>`) dispatches to Heavy Worker Pool:
   - If 3/3 slots are busy: task enters `heavyTaskQueue` (Owner prioritized ahead of Non-Owner), user receives a live status bubble with queue position (`#N`) and queued reaction.
   - When a slot opens: orchestrator creates `sandbox/runs/<taskId>`, sets active-worker reaction, sends/updates live status bubble (`Sedang berpikir & menyiapkan sandbox...`), and spawns `agy --output-format stream-json` (`gemini-4-hydrogen-medium`, with `--sandbox` if Non-Owner).
3. `step_update` events throttle-edit the status bubble (`edit_message`) as tools run.
4. Worker generates `.docx` and calls `wa_send_media` (resolved to `application/vnd.openxmlformats-officedocument.wordprocessingml.document`).
5. On exit: ephemeral `sandbox/runs/<taskId>` is deleted, bot `agy` session is cleaned (if `AGY_HISTORY_MODE=auto`), status bubble is updated to completion, reaction updates to completion status, and the next queued heavy task starts.
