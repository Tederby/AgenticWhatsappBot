# Baileys v7 Child Process, JID/LID Resolver & Meta-Coding Guide

> **Status:** Stage 4 Specification Reference  
> **Target Module:** `whatsapp/` (Mutable by Worker `agy` under strict supervision)

---

## 1. Baileys v7 Runtime & Handshake Lifecycle

`whatsapp/index.js` encapsulates the WhatsApp Web Multi-Device protocol using `@whiskeysockets/baileys` (v7).

### 1.1 Authentication & Session State
- Session credentials, keys, and signal ratchets are persisted in `auth_info/` via `useMultiFileAuthState(path.resolve("auth_info"))`.
- **Untouchable Storage:** AI agents (Worker and Supervisor) must **NEVER** inspect, read, or alter files in `auth_info/`.
- Initial authentication is performed using WhatsApp Pairing Codes via `sock.requestPairingCode(cleanPhoneNumber)` (no QR scanning required).

### 1.2 Socket Connection & Error Handling
```
[ Socket Lifecycle ]
           |
           +---> !creds.registered --------> Request Pairing Code & display in console
           |
           +---> connection === "open" ----> Status: "connected", learn bot identity
           |
           +---> disconnect (515) ---------> DisconnectReason.restartRequired -> Auto-reconnect immediately
           |
           +---> connection === "close" ---> Inspect statusCode (lastDisconnect)
                                                 |
                                                 +-- DisconnectReason.loggedOut (401)
                                                 |   --> Emit { type: "status", status: "logged_out" }
                                                 |   --> process.exit(42) [HARD STOP]
                                                 |
                                                 +-- Other Transient Errors (515, 503, 408)
                                                     --> Emit { type: "status", status: "disconnected" }
                                                     --> Exponential backoff (2s, 5s, 10s, max 30s)
```

- **Exit Code 42 Protocol:** When the remote WhatsApp server invalidates session keys (`DisconnectReason.loggedOut` / 401), the socket child emits an IPC logout status and halts with `process.exit(42)`. Automated reconnect loops on 401 are strictly prohibited.

---

## 2. JID / LID Synchronization Strategy (`whatsapp/jid-resolver.js`)

### 2.1 The Multi-Identifier Challenge in Baileys v7
WhatsApp accounts possess two address formats:
- **Phone Number JID (`PN JID`):** e.g., `6281234567890@s.whatsapp.net`
- **Linked Device ID (`LID`):** e.g., `273849102834@lid`

In group stanzas, reactions, and device-routed direct messages, Baileys v7 frequently emits the sender's LID instead of their Phone Number JID. Naive string matching against static `.env` `OWNER_JIDS` will fail when an owner sends a message identified by their LID.

### 2.2 The 4-Source Bidirectional Resolver
`whatsapp/jid-resolver.js` integrates four complementary sources to establish and persist bidirectional PN <-> LID mappings:
1. **Live Message Metadata:** Inspects incoming `key.remoteJidAlt`, `key.participantAlt`, `key.senderPn`, and `key.participantPn` fields present in v7 stanzas.
2. **Socket Signal Repository:** Asynchronously queries `sock.signalRepository.lidMapping.getPNForLID(lid)` or `getLIDForPN(pn)` as a fallback lookup.
3. **Live Sync Events:** Intercepts `lid-mapping.update`, `contacts.upsert`, and `contacts.update` socket events.
4. **Persistent On-Disk Cache (`logs/lid-cache.json`):** Automatically reloaded on startup and updated via debounced writes, ensuring learned pairs survive service restarts.

---

## 3. Dual Bot Modes (`BOT_MODE`) & Anti-Self-Loop Guardrails

### 3.1 Self Mode (`BOT_MODE=self`)
- The bot runs on the owner's personal WhatsApp account.
- **The Loop Problem:** Any message sent by the bot is received back by the socket event loop as an inbound message with `fromMe: true`. If not guarded, the bot will process its own output as an instruction and reply to itself indefinitely.
- **Ring Buffer Protection (`sentMessageIds`):** Whenever `whatsapp/index.js` dispatches a message (`send_message` or `send_media`), the resulting message ID (`wamid`) is added to a bounded Set (`sentMessageIds`, max 1,000 entries). When processing `messages.upsert`, any message with an ID present in `sentMessageIds` is immediately dropped.

### 3.2 Dedicated Mode (`BOT_MODE=dedicated`)
- The bot operates on a dedicated SIM / phone number.
- Inbound messages from the owner arrive with `fromMe: false`.
- Any inbound message with `fromMe: true` is treated as a bot echo and discarded.

---

## 4. Inbound Trigger Evaluation Matrix

To prevent unauthorized or unintended activations, incoming messages are evaluated against three explicit trigger paths:

| Trigger Mechanism | Conditions Evaluated | Payload Parsing |
| :--- | :--- | :--- |
| **Command Prefix** | `text.toLowerCase().startsWith(TRIGGER_PREFIX.toLowerCase())` | Strips prefix into `promptText`. Allowed for owners and non-owners (if `ANALYZE_NON_OWNER=true`). |
| **Direct `@mention`** | `ALLOW_MENTION_TRIGGER=true` AND `isBotDirectlyMentioned(sock, mentionedJids)` | Extracts mention tags from `contextInfo.mentionedJid`. **Strictly requires direct tag**; passive quotes are ignored. |
| **Owner Direct DM** | `ALLOW_OWNER_DM_DIRECT=true` AND `!isGroup` AND `isOwner` | **Self Mode Safeguard:** In `self` mode, `remoteJid` MUST be the owner's own self-chat ("Message Yourself"). Regular chats with friends in 1-on-1 DMs will NOT trigger the bot without a prefix or mention. |

---

## 5. Chat Logging & Temporary Media Storage

### 5.1 Append-Only Chat Log (`logs/messages.jsonl`)
Every incoming message processed by `whatsapp/index.js` is appended as a JSON line:
```json
{
  "timestamp": 1732448400000,
  "id": "3EB0ABC123456789",
  "chatJid": "6281234567890@s.whatsapp.net",
  "chatAlt": "12345678@lid",
  "senderJid": "6281234567890@s.whatsapp.net",
  "senderLid": "12345678@lid",
  "senderName": "Owner",
  "fromMe": false,
  "isGroup": false,
  "text": "!agent status report",
  "quoted": { "id": "3EB0PREV", "senderJid": "...", "text": "..." },
  "mediaId": "med_1732448400000_abc",
  "mediaType": "image"
}
```

### 5.2 Inbound Media Handling & Cleanup (`temp/media/`)
- Inbound media (images, videos, audio notes, documents, stickers) is downloaded and saved to `temp/media/<mediaId>.<ext>`.
- Individual downloads are capped at 25 MB; larger payloads are skipped with a warning log.
- Metadata is appended to `temp/media/index.jsonl`.
- **Scheduled Cleanup (`cleanupTempMedia`):**
  - Runs on startup and every 60 minutes (`.unref()` timer).
  - Deletes media files exceeding `TEMP_MEDIA_TTL_HOURS` (default: 24h).
  - Enforces `TEMP_MEDIA_MAX_MB` (default: 200MB) quota by pruning oldest files.
  - Never deletes `.gitkeep` or `index.jsonl`.

---

## 6. Meta-Coding Invariants for Worker `agy`

When Worker `agy` is instructed to modify files in `whatsapp/`:
1. **Branch Hygiene:** Switch to an `agent/<feature>` branch before modifying any code.
2. **ESM Compliance:** Use native ECMAScript Modules (`import`/`export`), strict Node.js `>=20.0.0` syntax.
3. **IPC Schema Integrity:** Never alter the structure of `incoming_message`, `status`, or `action_result` without updating `core/orchestrator.js`.
4. **Hard Stop Invariant:** Never remove or bypass `process.exit(42)` on `DisconnectReason.loggedOut`.
5. **Pre-Commit Verification:** Run `node --check whatsapp/<modified-file>.js`. Commit only if check passes cleanly.
6. **Owner Approval:** Notify the owner via `wa_send_message` with the git diff and await explicit confirmation before any restart request.
