# STAGE 4 OF 5: Baileys v7 Child Process, JID/LID Resolver, Anti-Self-Loop & Media/Logs (`whatsapp/`)

You are executing **Stage 4 of 5** for `AgenticWhatsappBot`.
First, read `docs/01-OVERVIEW.md`, `docs/02-ARCHITECTURE.md`, `docs/03-AGY-AND-MCP.md`, `.agents/rules/baileys-modification.md`, and `core/wa-mcp-server.js` so that ALL log formats, media index formats, and IPC contracts match 100%.

**STRICT SCOPE RULE:** Execute ONLY Stage 4 deliverables (`docs/04-WHATSAPP-BAILEYS.md`, `whatsapp/jid-resolver.js`, `whatsapp/media-and-logs.js`, `whatsapp/index.js`, and updating `package.json` `"check"` script). Do NOT implement `core/orchestrator.js`, `core/agy-runner.js`, `core/compactor.js`, or `core/config.js` yet — those belong to Stage 5.

## Deliverables to Create in Stage 4

### 1. `docs/04-WHATSAPP-BAILEYS.md`
Write a clear, authoritative technical guide for the mutable `whatsapp/` module (this is the exact manual Worker `agy` will consult before meta-coding):
- **Baileys v7 Runtime & Handshake:** ESM-only Node >= 20, `useMultiFileAuthState` stored in `auth_info/` (untouchable by AI), QR rendering via `qrcode-terminal` (do NOT rely on deprecated `printQRInTerminal`), transient reconnect with exponential backoff, and strict hard-stop on `DisconnectReason.loggedOut` (401 -> emit `logged_out` IPC + `process.exit(42)`).
- **JID / LID Synchronization Strategy (`whatsapp/jid-resolver.js`):** Explain why Baileys v7 emits both `@s.whatsapp.net` (PN) and `@lid`, why `lid-mapping.update` alone is unreliable, and how the 4-source resolver works (`signalRepository.lidMapping`, `remoteJidAlt`/`participantAlt`/`senderPn`, live events, and persistent `logs/lid-cache.json`).
- **Dual Mode (`self` vs `dedicated`) & Anti-Self-Loop:** Explain how `sentMessageIds` prevents infinite self-reply loops when `BOT_MODE=self` receives `fromMe: true` echoes.
- **Trigger Evaluation Rules:** Exact rules for prefix (`!agent`), direct `@mention` via `contextInfo.mentionedJid` (strictly direct mentions, NEVER passive quote-replies), and `ALLOW_OWNER_DM_DIRECT`.
- **Chat Logs & Temp Media (`whatsapp/media-and-logs.js`):** Exact JSONL schema for `logs/messages.jsonl` and `temp/media/index.jsonl` (matching `core/wa-mcp-server.js`), plus automatic TTL & max-MB cleanup.
- **Meta-Coding Invariants:** Bulleted checklist of what Worker `agy` MUST preserve whenever patching `whatsapp/`.

### 2. `whatsapp/jid-resolver.js`
Implement a clean ESM class `JidResolver`:
- Helper `normalizeJid(jid)`: strips device suffixes (e.g., `628123:14@s.whatsapp.net` -> `628123@s.whatsapp.net`, `123456:0@lid` -> `123456@lid`), lowercases domain, returns `null` for empty/invalid values.
- Helper `isLid(jid)` (`@lid`) and `isPn(jid)` (`@s.whatsapp.net`).
- Maintains bidirectional in-memory maps (`lidToPn`, `pnToLid`) loaded from and debounced-saved to `logs/lid-cache.json` (ensure `logs/` dir exists; never touch `auth_info/`).
- Accepts `.env` seeds (`OWNER_JIDS`, `OWNER_LIDS`, `BOT_JIDS`) and dynamic bot self IDs (`sock.user.id` and `sock.user.lid` once connected).
- `learnPair(jidA, jidB)`: whenever one is PN and one is LID, normalizes and stores both directions.
- `learnFromMessage(msg)`: inspects `msg.key.remoteJid`, `msg.key.remoteJidAlt`, `msg.key.participant`, `msg.key.participantAlt`, `msg.key.senderPn`, `msg.key.participantPn` to learn PN <-> LID pairs automatically.
- `attachSocketEvents(sock)`: safely listens to `lid-mapping.update` and `contacts.upsert` / `contacts.update` (defensively handling varying v7 payload shapes inside `try/catch`).
- `async resolve(sock, rawJid)`: normalizes JID, looks up cached PN/LID pair, and if missing tries `await sock?.signalRepository?.lidMapping?.getPNForLID(lid)` or `getLIDForPN(pn)` inside `try/catch`, caches any discovered mapping, and returns `{ raw, normalized, pn, lid }`.
- `isOwner(resolved)` and `async isBotDirectlyMentioned(sock, mentionedJids, botMode)`: resolves every JID in `mentionedJids` and matches against bot's known PN+LID (in `self` mode, bot identity = owner/self PN+LID; in `dedicated` mode, bot identity = `sock.user` + `BOT_JIDS`).

### 3. `whatsapp/media-and-logs.js`
Implement clean ESM utilities matching the exact paths & formats read by `core/wa-mcp-server.js` (from Stage 3):
- `appendChatLog(entry)`: ensures `logs/` exists and appends a single-line JSON entry to `logs/messages.jsonl` containing `{ timestamp, id, chatJid, chatAlt, senderJid, senderLid, senderName, fromMe, isGroup, text, quoted, mediaId, mediaType }`.
- `saveIncomingMedia(sock, msg, logger)`:
  - Unwraps `ephemeralMessage` / `viewOnceMessage` / `viewOnceMessageV2` containers before checking content type via `getContentType`.
  - Handles `imageMessage`, `videoMessage`, `audioMessage`, `documentMessage`, `stickerMessage`.
  - Enforces a safety cap of 25 MB per single file (skip download and log warning if larger).
  - Downloads buffer via `downloadMediaMessage(msg, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage })`.
  - Saves file to `temp/media/<mediaId>.<ext>` (safe sanitized filename) and appends metadata JSON line to `temp/media/index.jsonl` with `{ mediaId, messageId, chatJid, senderJid, mediaType, mimetype, fileName, filePath, sizeBytes, timestamp }`.
- `cleanupTempMedia({ ttlHours, maxMb })`:
  - Scans `temp/media/` (NEVER deletes `.gitkeep` or `index.jsonl`).
  - Deletes files older than `ttlHours`, then if total size still exceeds `maxMb`, deletes oldest media files until under limit.
  - Prunes `temp/media/index.jsonl` so removed files are cleaned from the index (or keeps it bounded).

### 4. `whatsapp/index.js` (Dedicated Child Process)
Implement the complete Baileys v7 child process:
- Loads `.env` via `dotenv/config`.
- Works both when forked by `core/orchestrator.js` (using `process.send` / `process.on("message")`) AND when run standalone via `node whatsapp/index.js` for manual QR pairing (guard `process.send` with a helper `sendIpc(payload)`).
- Auth path: `path.resolve("auth_info")` via `useMultiFileAuthState`.
- Connects using `makeWASocket({ auth: state, logger: pino({ level: "silent" }) /* keep terminal clean */, markOnlineOnConnect: false })`.
- Renders QR codes in terminal via `qrcode-terminal` (`qrcode.generate(qr, { small: true })`) when `update.qr` is emitted.
- **Anti-Self-Loop & Quote Cache:**
  - Bounded `sentMessageIds` Set (max 1,000 IDs, FIFO eviction) to ignore echoes of bot-sent messages when `BOT_MODE=self`.
  - Bounded `messageStore` Map (max 500 `messageId -> WAMessage` entries) so `send_message` with `quoteMessageId` can pass `{ quoted: messageStore.get(quoteMessageId) }`.
- **`connection.update` Handling:**
  - On `open`: registers `sock.user.id` & `sock.user.lid` in `JidResolver`, resets reconnect backoff, emits `{ type: "status", status: "connected", botMode, botJid, botLid }`.
  - On `close`: inspects `lastDisconnect?.error?.output?.statusCode`.
    - If `statusCode === DisconnectReason.loggedOut` (401): emits `{ type: "status", status: "logged_out", reason: "logged_out" }`, waits briefly for IPC flush, and immediately calls `process.exit(42)` WITHOUT reconnecting.
    - Otherwise: emits `{ type: "status", status: "disconnected", reason: String(statusCode || "unknown") }` and schedules reconnect with exponential backoff (2s, 5s, 10s, capped at 30s).
- **`messages.upsert` Handling (`type === "notify"`):**
  - Skip `status@broadcast`, empty `msg.message`, or any `msg.key.id` present in `sentMessageIds`.
  - Store `msg` in `messageStore` by `msg.key.id`.
  - Extract unwrapped text (`conversation`, `extendedTextMessage.text`, image/video/document `caption`), quoted message info (`contextInfo.stanzaId`, quoted text/participant), and direct mentions (`contextInfo.mentionedJid || []`).
  - Run `resolver.learnFromMessage(msg)` and resolve sender + chat JID/LID.
  - Determine `isOwner`:
    - In `self` mode: `msg.key.fromMe === true` (and not in `sentMessageIds`) OR `resolver.isOwner(senderResolved)`.
    - In `dedicated` mode: `msg.key.fromMe === false` AND `resolver.isOwner(senderResolved)`. (Ignore `fromMe: true` in `dedicated` mode).
  - Log every processed incoming message via `appendChatLog(...)` and download incoming media via `saveIncomingMedia(...)` (wrap in `try/catch` so media failures never drop text handling).
  - Trigger check:
    1. `prefixMatched`: text starts with `TRIGGER_PREFIX` (case-insensitive, e.g., `!agent`), stripping prefix into `promptText`.
    2. `mentionMatched`: `ALLOW_MENTION_TRIGGER === "true"` AND `await resolver.isBotDirectlyMentioned(sock, mentionedJids, botMode)` (strictly direct `@mention` in `mentionedJid`, NOT passive quote-replies).
    3. `ownerDmMatched`: `ALLOW_OWNER_DM_DIRECT === "true"` AND `!isGroup` AND `isOwner` (note: in `self` mode, for direct DM, check that `chatJid` is the owner's own self-chat / "Message Yourself" so chatting normally with friends in DMs does NOT trigger the bot unless `!agent` or `@mention` is used!).
  - Emit `{ type: "incoming_message", data: { id, remoteJid, remoteJidAlt, chatResolved, senderJid, senderLid, senderName, isOwner, isGroup, isMentioned: mentionMatched, triggerMatched, triggerType, text, promptText, quoted, mediaInfo, rawMessage, timestamp } }` via IPC whenever `triggerMatched` is true OR (`!isOwner && ANALYZE_NON_OWNER === "true"`).
- **Parent -> Child IPC Actions (`process.on("message")`):**
  - `send_message` (`{ requestId, to, text, quoteMessageId? }`): sends text (with optional `{ quoted }` from `messageStore`), records `sent.key.id` in `sentMessageIds`, replies `{ type: "action_result", requestId, ok: true, messageId: sent?.key?.id }`.
  - `send_media` (`{ requestId, to, filePath, caption? }`): reads file, detects type from extension (`.png/.jpg/.jpeg/.webp` -> `image`, `.mp4` -> `video`, `.mp3/.ogg/.m4a` -> `audio`, else `document` with `fileName` & `mimetype`), sends via `sock.sendMessage`, records `sent.key.id` in `sentMessageIds`, replies with `action_result`.
  - `shutdown`: cleanly closes socket, clears cleanup timer, exits `0`.
- **Periodic Cleanup:** Run `cleanupTempMedia` once on startup and every 60 minutes (`.unref()` the interval so it doesn't block clean shutdown).
- **Global Error Guard:** Catch `uncaughtException` / `unhandledRejection`, emit `{ type: "error", message, stack }` to parent, and exit non-zero (NOT `42`) so the orchestrator can handle crash recovery.

### 5. Update `package.json` `"check"` Script
Update `"check"` in `package.json` to syntax-check all created `.js` files:
`"check": "node --check core/wa-mcp-server.js && node --check whatsapp/jid-resolver.js && node --check whatsapp/media-and-logs.js && node --check whatsapp/index.js"`

## Verification & Stop Condition
1. Run `npm run check` and verify ZERO syntax errors across all 4 `.js` files.
2. Verify that in `BOT_MODE=self`, normal DMs to other people do NOT accidentally trigger the bot (only "Message Yourself" self-chat, `!agent`, or direct `@mention` trigger it).
3. Verify `DisconnectReason.loggedOut` exits with code `42` and never loops.
4. Provide a concise checklist of created/updated files and **STOP** to wait for Stage 5 instructions.