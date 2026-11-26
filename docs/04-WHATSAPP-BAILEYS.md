# Process 1: WhatsApp Baileys v7 Gateway (`wa-gateway`)

> **Version:** 2.0.0  
> **Status:** Authoritative Reference  
> **Target Module:** `src/gateway/` (`index.js`, `auth-store.js`, `jid-resolver.js`, `media-store.js`, `presence.js`, `actions.js`, `logout-guard.js`)

---

## 1. Runtime Role & Decoupling

`src/gateway/index.js` runs as an independent PM2 service (`wa-gateway`, `autorestart: false`). It owns **only** WhatsApp transport responsibilities:
- Baileys v7 WebSocket lifecycle, Pairing Code login, and SQLite Auth Store.
- Adaptive `bot_mode` resolution (`auto` → `self` or `dedicated`) and SQLite-backed JID/LID mapping.
- Non-blocking ingestion of incoming message metadata into `data/bot.db` (indexed immediately by FTS5).
- Executing Baileys RPC actions over the authenticated Unix Domain Socket (`data/gateway.sock`).
- It contains **zero** AI prompt, routing, session TTL, or `agy` process logic.

---

## 2. SQLite Auth Store (`src/gateway/auth-store.js`)

Replaces `useMultiFileAuthState` (which accumulated 7,000+ loose JSON files) with a single transactional SQLite database (`data/wa-auth.db`) using Node 24's `node:sqlite`:
- Serializes keys and credentials with Baileys' `BufferJSON.replacer` / `BufferJSON.reviver` and reconstructs `app-state-sync-key` entries with `proto.Message.AppStateSyncKeyData.fromObject()`.
- **Non-Destructive Legacy Auto-Import:** On first startup, if `data/wa-auth.db` has no credentials yet and `auth_info/creds.json` exists, `importFromMultiFileAuth()` imports credentials and keys automatically (with colon-to-dash fallback lookup) so cutover from v1 requires zero re-pairing.
- **Instant Overwrite for `relogin`:** `wipeSqliteAuthStore()` cleanly removes `wa-auth.db` (`-wal`, `-shm`) in milliseconds during `npm run relogin`.

---

## 3. Adaptive `bot_mode` & JID/LID Resolver (`src/gateway/jid-resolver.js`)

- Persists bidirectional PN (`@s.whatsapp.net`) ↔ LID (`@lid`) mappings in SQLite `lid_map` (with 1x legacy seed import from `logs/lid-cache.json` if present).
- Learns mappings from `lid-mapping.update`, `contacts.upsert`, `contacts.update`, message stanzas (`remoteJidAlt`, `participantAlt`, `senderPn`, `participantPn`), and `sock.signalRepository.lidMapping`.
- **`resolveAdaptiveBotMode(configuredMode, sockUser)`:** When `BOT_MODE=auto`, compares `sock.user.id` and `sock.user.lid` (expanded through `lid_map`) against `OWNER_JIDS` / `OWNER_LIDS`. A match selects `self`; a mismatch selects `dedicated`.

---

## 4. Lazy Media, Async `ffmpeg`, Presence & Auto-Chunking

### 4.1 Lazy On-Demand Media Downloads (`src/gateway/media-store.js`)
- Incoming messages are inspected for lightweight metadata (`inspectMessageContent`) and stored in SQLite **without downloading media bytes** for non-triggered group traffic.
- Bytes are downloaded on demand via RPC `download_media(messageId)` only when a triggered/active session needs attached/quoted media or when the agent invokes `wa_get_media`.
- Enforces a 25 MB per-file cap and hourly garbage collection (`TEMP_MEDIA_TTL_HOURS=24`, `TEMP_MEDIA_MAX_MB=200`).

### 4.2 Non-Blocking Async `ffmpeg` Transcoding
- `convertToStickerWebpAsync()` (512x512 WebP sticker) and `convertToVoiceNoteOpusAsync()` (`libopus` 48k OGG for `ptt: true`) run via `child_process.spawn("ffmpeg", ...)` with a 25-second timeout, never blocking the Baileys event loop.

### 4.3 Ref-Counted Presence by `turnId` (`src/gateway/presence.js`)
- `PresenceManager` tracks active `turnId` tokens per chat with a 10-second heartbeat and safety TTL.
- Sending status bubbles, intermediate progress messages, or media **never** cancels typing presence; `"paused"` is emitted only when the last active `turnId` in that chat releases its token.

### 4.4 Code-Fence-Safe Message Chunking & Baileys RPC (`src/gateway/actions.js`)
- `splitLongMessage(text, 3800)` splits long replies cleanly on paragraph/line boundaries and automatically balances unclosed ```` ``` ```` code fences across chunks.
- `check_number` calls `sock.onWhatsApp()` and optionally queries `fetchStatus` (bio), `profilePictureUrl`, and `getBusinessProfile`.

---

## 5. Disconnect Classification & Exit Code `42` (`src/gateway/logout-guard.js`)

| Status Code | Classification | Behavior |
| :--- | :--- | :--- |
| `401` (`loggedOut`), `403`, `411` | Fatal (`needsRelogin: true`) | Writes `data/logged-out.json`, emits `gateway.state = logged_out`, sends out-of-band alert, exits with **`42`**. |
| `440` (`connectionReplaced`) | Fatal (`needsRelogin: false`) | Same hard stop; recover with `npm run relogin -- --clear-lock` after stopping duplicate instance. |
| `500` (`badSession`) | Escalating | Retries up to 2 times; 3 consecutive failures escalate to Fatal Exit Code `42`. |
| `515` (`restartRequired`) | Immediate reconnect | Standard Baileys post-pairing restart. |
| Transient network errors | Exponential backoff | Reconnects with backoff (2s → 30s cap). |
