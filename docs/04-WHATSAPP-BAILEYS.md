# Baileys v7 Child Process, Media/MIME, Presence & Meta-Coding Guide

> **Status:** Authoritative Reference  
> **Target Module:** `whatsapp/` (`index.js`, `jid-resolver.js`, `media-and-logs.js`)

---

## 1. Baileys v7 Runtime & Handshake Lifecycle

`whatsapp/index.js` runs as a forked child process encapsulating `@whiskeysockets/baileys` (v7).

### 1.1 Authentication & Session State
- Multi-device keys are stored in `auth_info/` via `useMultiFileAuthState`.
- Initial authentication uses Pairing Codes (`sock.requestPairingCode(phoneNumber)`) configured via `PAIRING_PHONE_NUMBER` or interactive TTY prompt.
- AI agents must never read or modify `auth_info/`.

### 1.2 Socket Connection & Disconnect Policy
- `connection === "open"`: Registers bot identity in `JidResolver`, resets reconnect backoff, and emits `status: "connected"`.
- `DisconnectReason.restartRequired` (`515`): Immediately reconnects (standard after initial pairing).
- `DisconnectReason.loggedOut` (`401`): Clears presence timers, emits `status: "logged_out"`, and exits with **Exit Code `42`** (Hard Stop — no auto-reconnect).
- Other transient disconnects: Clears presence timers and retries with exponential backoff (starting at 2s, multiplier 1.5x, capped at 30s).

---

## 2. JID / LID Synchronization (`whatsapp/jid-resolver.js`)

Resolves and persists bidirectional Phone Number JID (`@s.whatsapp.net`) <-> Linked Device ID (`@lid`) pairs from four sources:
1. Live message stanza keys (`remoteJidAlt`, `participantAlt`, `senderPn`, `participantPn`).
2. Socket signal repository (`getPNForLID`, `getLIDForPN`).
3. Socket sync events (`lid-mapping.update`, `contacts.upsert`, `contacts.update`).
4. Persistent disk cache (`logs/lid-cache.json`) saved via debounced writes.

---

## 3. Dual Bot Modes, Anti-Loop & Trigger Matrix

- **`BOT_MODE=self`**: Bot shares the Owner's account. Bot-sent message IDs are tracked in `sentMessageIds` (bounded to 1,000 IDs) and dropped on echo. Direct DM auto-trigger is disabled so explicit prefix or `@mention` is always required.
- **`BOT_MODE=dedicated`**: Bot uses a dedicated number; all `fromMe: true` echoes are dropped; Owner DMs auto-trigger when `ALLOW_OWNER_DM_DIRECT=true`.
- **Supported Triggers:**
  - Prefix match against `TRIGGER_PREFIX` and `TRIGGER_PREFIXES` (defaults include `!agent` and `!ai`).
  - Direct `@mention` (`ALLOW_MENTION_TRIGGER=true` and `resolver.isBotDirectlyMentioned()`).
  - Owner DM direct (`ALLOW_OWNER_DM_DIRECT=true` and `BOT_MODE=dedicated`).
- Messages older than 2 minutes (`messageTimestamp`) and `status@broadcast` are dropped to avoid history replay on reconnect.

---

## 4. Accurate MIME Types, Quoted Media & Outbound Meta Actions

### 4.1 Accurate MIME Resolution (`whatsapp/media-and-logs.js`)
- `resolveMimeType(filePath, explicitMimetype)` maps common document, code, archive, image, video, and audio extensions (including `.docx`, `.doc`, `.xlsx`, `.pptx`, `.pdf`, `.csv`, `.md`, `.json`, `.zip`, `.opus`, `.svg`, etc.) to proper RFC MIME types instead of falling back to `application/octet-stream`.
- `send_media` supports:
  - Automatic payload routing (`sticker`, `image`, `video`, `audio`, `document`).
  - `asDocument: true` to dispatch images/videos uncompressed as documents.
  - `ptt: true` to send audio as a native WhatsApp voice note (`audio/ogg; codecs=opus`).
  - Explicit `mimetype`, custom `fileName`, and `quoteMessageId`.
- `send_sticker` uses `execFileSync("ffmpeg", [...])` (argument array without shell interpolation) to convert images/videos into 512x512 WebP stickers safely.

### 4.2 Rich Quoted Context & Quoted Media Download
- `unwrapMessageContent()` unwraps nested `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage`, and `editedMessage` wrappers.
- `extractQuotedDetails(contextInfo)` extracts quoted text/captions and media metadata (`mediaType`, `mimetype`, `fileName`) across text, image, video, document, audio, and sticker replies.
- When a triggered message replies to an older media message, `saveQuotedMedia()` downloads the quoted media into `temp/media/` (25 MB cap) and attaches it so workflows like replying to a photo with `!ai jadikan stiker` or replying to a PDF with `!ai rangkum` work automatically.

### 4.3 Live Presence Heartbeat (`composing` / `recording`)
- `whatsapp/index.js` manages a per-chat ref-counted presence table (`activePresences`) with a 10-second heartbeat interval and automatic expiry TTL (default 60s, max 300s).
- Automatically starts `composing` when forwarding a triggered message, and decrements/sends `paused` when outbound messages, media, stickers, polls, or terminal reactions are sent.
- Also controllable explicitly via IPC `set_presence` (`composing` | `recording` | `paused`).

### 4.4 Outbound Message Store & Baileys Meta Actions
- Both inbound and bot-sent messages are cached in `messageStore` (bounded to 500 entries) so the bot can quote, edit, or delete messages by `messageId`:
  - `edit_message`: Edits a previously sent bot message in place (`{ text, edit: targetKey }`).
  - `delete_message`: Revokes a previously sent bot message (`{ delete: targetKey }`).
  - `send_poll`: Sends a native WhatsApp poll (2-12 options).
  - `group_info`: Returns group metadata and participant admin roles.

---

## 5. Chat Logging & Temporary Media Lifecycle

- **Chat Logs (`logs/messages.jsonl`):** Append-only JSONL written by `appendChatLog()`.
- **Media Storage (`temp/media/`):** Indexed in `temp/media/index.jsonl`, 25 MB per-file download cap. `cleanupTempMedia()` runs on startup and every 60 minutes, pruning files older than `TEMP_MEDIA_TTL_HOURS` (24h) and enforcing `TEMP_MEDIA_MAX_MB` (200 MB) FIFO.

---

## 6. Meta-Coding Invariants for Worker `agy`

1. Always work on an `agent/<topic>` branch.
2. Maintain Node.js `>=20.0.0` ESM syntax and verify with `npm run check`.
3. Preserve IPC contract compatibility with `core/orchestrator.js`.
4. Never remove or weaken Exit Code `42` handling on `DisconnectReason.loggedOut`.
5. Request explicit Owner confirmation before live deployment or socket restart.
