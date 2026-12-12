# Process 1: WhatsApp Baileys v7 Gateway (`wa-gateway`)

> **Status:** Authoritative Reference  
> **Target Module:** `src/gateway/` (`index.js`, `auth-store.js`, `jid-resolver.js`, `media-store.js`, `presence.js`, `actions.js`, `logout-guard.js`)

---

## 1. Runtime Role & Decoupling

`src/gateway/index.js` runs as an independent PM2 service (`wa-gateway`, configured with `autorestart: true`, `stop_exit_codes: [42]`, `max_memory_restart: "1200M"`, and `node_args: "--max-old-space-size=2048"`). It owns **only** WhatsApp transport responsibilities:
- Baileys v7 WebSocket lifecycle (`fetchLatestWaWebVersion()` → `fetchLatestBaileysVersion()` fallback → pinned fallback `[2, 3000, 1056633114]`), Pairing Code login, and SQLite Auth Store.
- Adaptive `bot_mode` resolution (`auto` → `self` or `dedicated`) and SQLite-backed JID/LID mapping.
- Controlled offline backlog draining with V8 heap backpressure.
- Non-blocking ingestion of incoming messages into `data/bot.db` (SQLite WAL + FTS5) and `chats` directory sync without eager media downloads.
- Executing 23 Baileys RPC actions over the authenticated Unix Domain Socket (`data/gateway.sock`).
- It contains **zero** AI prompt, routing, session TTL, or `agy` process logic.

**CLI Flags:** `--pair-only` (pairs via Pairing Code, saves credentials, and exits `0` without starting IPC/DB/GC), `--ignore-sentinel` (bypasses `data/logged-out.json` check on startup).

---

## 2. SQLite Auth Store & Session Chain Pruning (`src/gateway/auth-store.js`)

Replaces `useMultiFileAuthState` with a single transactional SQLite database (`data/wa-auth.db`) using Node.js native `node:sqlite` (`WAL`, `NORMAL`, `busy_timeout = 5000`, tables `auth_creds` and `auth_keys`):
- Serializes keys and credentials with Baileys' `BufferJSON.replacer` / `BufferJSON.reviver` and reconstructs `app-state-sync-key` entries with `proto.Message.AppStateSyncKeyData.fromObject()`.
- **Automatic Signal DH Ratchet Chain Pruning (`pruneSessionRecordChains`):** Automatically prunes bloated Signal session records on `keys.get("session")` and `keys.set("session")` when chain count exceeds `DEFAULT_MAX_SESSION_CHAINS = 64`, trimming down to `DEFAULT_KEEP_SESSION_CHAINS = 32` while always preserving the active sending chain, last remote ephemeral receiving chain, and `chainType === 1` chains.
- **Non-Destructive Legacy Auto-Import (`importFromMultiFileAuth`):** On first boot, if `data/wa-auth.db` has no credentials and `auth_info/creds.json` exists, automatically imports credentials and all 10 legacy key categories (`sender-key-memory`, `app-state-sync-version`, `app-state-sync-key`, `account-settings`, `lid-mapping`, `device-list`, `sender-key`, `pre-key`, `session`, `tctoken`) with colon-to-dash fallback lookup.
- **Instant Overwrite (`wipeSqliteAuthStore`):** Cleanly unlinks `wa-auth.db`, `-wal`, and `-shm` during `npm run relogin`.

---

## 3. Adaptive `bot_mode`, JID/LID Resolver & Offline Backlog Drain

### 3.1 JID/LID Resolver (`src/gateway/jid-resolver.js`)
- Maintains bidirectional PN (`@s.whatsapp.net`) ↔ LID (`@lid`) maps backed by SQLite `lid_map` (with a one-time fallback seed from `logs/lid-cache.json` if present) and propagates Owner/Bot identities across PN↔LID pairs.
- Learns mappings continuously from `lid-mapping.update`, `contacts.upsert`, `contacts.update`, `group-participants.update`, message stanza keys (`remoteJidAlt`, `participantAlt`, `senderPn`, `participantPn`), and lazy queries to `sock.signalRepository.lidMapping`.
- **`resolveAdaptiveBotMode(configuredMode, userObj)`:** When `BOT_MODE=auto`, expands `sock.user.id` and `sock.user.lid` via `lid_map` and compares against `OWNER_JIDS` / `OWNER_LIDS`. A match selects `self`; a mismatch selects `dedicated`.

### 3.2 Bounded Caches & Offline Backlog Draining (`src/gateway/index.js`)
- **Bounded In-Memory Caches:** `sentMessageIds` (max 1,500, anti-self-loop in `self` mode), `processedInboundIds` (max 2,000, deduplication), `messageStore` (max 1,200, raw Baileys messages for retries/media/forwards).
- **Offline Backlog Drain:** Listens to `CB:ib,,offline_preview` and `CB:ib,,offline`. When offline backlog exceeds 100 stanzas, drains in batches (`OFFLINE_BATCH_SIZE = 50`, `OFFLINE_BATCH_INTERVAL_MS = 2500ms`, up to 1,000 extra batches) and doubles the batch delay whenever V8 `heapUsed` exceeds `OFFLINE_HEAP_PAUSE_BYTES` (`650 MiB`).
- **Inbound Filtering:** Drops `status@broadcast`, messages older than 120 seconds, `sentMessageIds` echoes, `fromMe` echoes in `dedicated` mode, reaction/protocol-only stanzas, and duplicate message IDs.

---

## 4. Lazy Media, Async `ffmpeg`, WebP EXIF, Presence & Chunking

### 4.1 Lazy On-Demand Media Downloads (`src/gateway/media-store.js`)
- `unwrapMessageContent` unwraps up to 8 nested wrapper layers (`ephemeralMessage`, `viewOnceMessage*`, `documentWithCaptionMessage`, `deviceSentMessage`, `editedMessage`), while `inspectMessageContent` extracts lightweight text/caption/media metadata without downloading bytes (preserving content piggybacked with `senderKeyDistributionMessage` on first-time group messages).
- Bytes are downloaded lazily via RPC `download_media(messageId, expectedChatJids)` with a **25 MiB** inbound cap and fail-closed chat-scope validation against both SQLite and in-memory `messageStore`.
- **CDN Resilience:** Overrides placeholder `a.whatsapp.net` URLs with `mmg.whatsapp.net`; retries via `mmg.whatsapp.net` if `directPath` exists; and calls `sock.updateMediaMessage()` as fallback on HTTP `404`/`410` or network errors.
- **Garbage Collection:** `cleanupTempMedia()` runs on startup and every 60 minutes, removing files older than `TEMP_MEDIA_TTL_HOURS` (default `24`) and pruning oldest files down to 75% of `TEMP_MEDIA_MAX_MB` (default `200 MB`) if over quota.

### 4.2 Non-Blocking Async `ffmpeg` & Pure-JS Sticker EXIF
- `convertToStickerWebpAsync()` (512x512 padded WebP, 15fps, `libwebp` q=70) and `convertToVoiceNoteOpusAsync()` (OGG `libopus` 48k VBR for `ptt: true`) run via `child_process.spawn("ffmpeg", ...)` with a 25-second `SIGKILL` timeout so the Baileys event loop is never blocked.
- `injectWebpStickerExif()` injects WhatsApp sticker EXIF metadata (`packName`, `author`, `emojis`; defaults `"AgenticBot"` / `"agy"` / `["🤖"]`) directly into RIFF/WebP containers (supporting VP8, VP8L, and animated VP8X).

### 4.3 Upload Caps, Retry Reconciliation & Group Metadata Cache (`src/gateway/actions.js`)
- **Outbound Caps:** `MAX_GROUP_STATUS_MEDIA_BYTES = 16 MiB`, `MAX_STICKER_INPUT_BYTES = 32 MiB`, `MAX_MEDIA_UPLOAD_BYTES = 64 MiB`, `MAX_DOCUMENT_UPLOAD_BYTES = 100 MiB`.
- **Signal Retry Reconciliation (`resolveRetryMessage`):** Only retries `fromMe` messages within a 24-hour window and reconciles edited text so Signal retry requests deliver the latest edited content.
- **Group Metadata Cache:** 60-second TTL (`GROUP_META_TTL_MS = 60000`), invalidated automatically on `group_admin` mutations and bypassed when `forceRefresh: true`.

### 4.4 Ref-Counted Presence (`src/gateway/presence.js`) & Code-Fence-Safe Chunking
- `PresenceManager` tracks active `turnId` tokens per chat with a 10-second heartbeat and safety TTL (default 180s, clamped 5s–360s). Sending progress bubbles, intermediate messages, or media never drops typing presence; `"paused"` is emitted only when the last active `turnId` in that chat releases its token.
- `splitLongMessage(text, 3800)` splits long replies on paragraph/line boundaries and automatically closes/reopens ```` ``` ```` code fences across chunks.

---

## 5. Disconnect Classification & Exit Code `42` (`src/gateway/logout-guard.js`)

| Status Code | Classification | Behavior |
| :--- | :--- | :--- |
| `401` (`loggedOut`), `403` (`forbidden`), `411` (`multideviceMismatch`) | Fatal (`needsRelogin: true`) | Writes `data/logged-out.json` atomically, broadcasts `gateway.state = logged_out`, sends out-of-band alert (`ALERT_WEBHOOK_URL` [Discord/Slack/ntfy/generic] and/or Telegram), exits with **`42`**. |
| `440` (`connectionReplaced`) | Fatal (`needsRelogin: false`) | Same hard stop; recover with `npm run relogin -- --clear-lock` after stopping the duplicate instance. |
| `500` (`badSession`) | Escalating | Retries up to 2 times; **3 consecutive** `500` disconnects escalate to Fatal Exit Code **`42`** (`bad_session_repeated`). |
| `515` (`restartRequired`) | Immediate reconnect | Standard Baileys post-pairing restart. |
| Transient network errors | Exponential backoff | Reconnects with backoff (`2s`, 1.5x factor, capped at `30s`). |
