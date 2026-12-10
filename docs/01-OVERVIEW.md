# AgenticWhatsappBot v2 — Architecture & Technical Overview

> **Version:** 2.2.0  
> **Status:** Authoritative Reference  
> **Target Runtime:** Node.js `>=22.5.0` (Node 24 LTS with native `node:sqlite`), Linux Container / VPS

---

## 1. Core Vision & Design Pillars

`AgenticWhatsappBot v2` brings the full autonomous capabilities of **Google Antigravity CLI (`agy`)** natively into WhatsApp via **Baileys v7**, **SQLite (`node:sqlite` + FTS5)**, and **Model Context Protocol (MCP)**.

1. **Thread-Based Parallel `!agent` Sessions:** Every `!agent` (or `.agent`, `/agent`, `!ai`, `.ai`, `/ai`) starts a fresh, independent parallel session with its own warm `agy` process and isolated sandbox workspace (`sandbox/sessions/<sessionId>`). Multiple users in the same group never block each other.
2. **Seamless Reply-to-AI Continuation & Anti-Spam Expiry:** Every final bot message carries a continuation footer (`> Balas chat ini untuk melanjutkan sesi chat`). Replying to any message from an active session continues it (even by another participant in a collaborative group session) and refreshes its sliding TTL (default 10 minutes). Once expired, the **very first** stale reply receives a single `❌` reaction and atomically unbinds all message listeners for that session so subsequent spam replies produce zero noise.
3. **Clean Pull-Based Context (Like `git log`):** Prompts carry only the clean user text, sender identity/role, and attachment/quote metadata. Instead of dumping chat history into every prompt, the agent pulls context on demand via `wa_chat_context` (especially 5–7 messages surrounding a quoted message) and searches full chat history instantaneously via `wa_search_messages` (SQLite FTS5).
4. **True Baileys Awareness & Hybrid Thinking Feedback:** The agent can send multiple messages per turn, check phone number registration (`wa_check_number`), download older media lazily (`wa_get_media`), convert audio to Opus voice notes (`ptt: true`), send uncompressed documents (`asDocument: true`), or convert document images into media previews. Live thinking bubbles automatically edit into text answers or cleanly self-delete when output involves media uploads.
5. **Two-Process Resilience & Zero-Clutter Hygiene:** `wa-gateway` (Baileys) and `agent-daemon` (Agent runtime) run as completely independent PM2 processes. If WhatsApp logs out (`401`), `agent-daemon` pauses gracefully without restarting and continues running its 24/7 TTL reaper and bot-only `agy` history cleaner. Recovery is a single `npm run relogin` command.

---

## 2. Adaptive Phone Number Modes (`BOT_MODE`)

| Mode | Configuration | Detection & Loop Prevention |
| :--- | :--- | :--- |
| **`auto`** *(Default)* | `BOT_MODE=auto` | On `connection === "open"`, `wa-gateway` compares `sock.user` (normalized PN and LID) against `OWNER_JIDS` / `OWNER_LIDS`. If matched → operates as **`self`**; otherwise → operates as **`dedicated`**. |
| **`self`** | `BOT_MODE=self` (or auto-detected) | Bot shares the Owner's WhatsApp account. `wa-gateway` tracks outbound message IDs in a bounded ring buffer (`sentMessageIds`, max 1,500) to drop echoes. |
| **`dedicated`** | `BOT_MODE=dedicated` (or auto-detected) | Bot runs on a separate phone number. All `fromMe: true` echoes are dropped; Owner messages arrive as `fromMe: false` matched via `OWNER_JIDS` / `OWNER_LIDS`. |

---

## 3. Multi-Prefix Triggers & Built-In Commands

- **Configurable Prefixes (`COMMAND_PREFIXES=!,.,/`):** Both AI triggers and built-in commands work with `!`, `.`, or `/` using strict word-boundary parsing (`^([a-zA-Z0-9_-]+)(?:\s+|$)`) so words like `!air` or `.agentic` never false-trigger.
- **Evaluation Order (`src/agent-daemon/router.js`):**
  1. **Role Resolution (`src/shared/rbac.js`):** Resolves `owner` (`.env` immutable root of trust), `mod` (SQLite `bot_roles` + `lid_map`), or `user`.
  2. **Built-in Commands & Access Control:** Owner commands (`!model`, `!ttl`, `!access`, `!flush`, `!mod`, `!alerts`, `!gate`) always work even in muted/non-whitelisted chats. Mod commands (`!mute`, `!unmute`, `!blockuser`, `!chats`, `!groups`, `!status`, `!sessions`, `!usage`, `!groupstatus`, `!audit`) work within assigned scope. Regular user built-in commands (`!help`, `!memory`, `!schedules`, `!trigger`, `!end`) are strictly blocked when the user is blocked, chat is muted, or chat is outside whitelist.
  3. **AI Triggers:** `!agent` / `!ai` start a sandboxed (`📦`) session everywhere. Owner bypasses `!mute` consistently (like `whitelist`). Owner `!admin` / `!agent --elevated` starts `owner_admin` (`🔒`); Owner `!eai` / `!eagent` / `!sadmin` / `!sudo` starts `owner_shared` (`🔓` with deterministic per-turn downgrade for non-owners); Mod Bot `!eai` / `!eagent` starts `mod_shared` (`🛡️`, 100% locked out of Bot Kitchen).
  4. **Reply-to-AI Validation:** Checks `session_messages` in SQLite **and verifies same-chat equivalence (`boundSession.chatJid === msg.chatJid`)** before continuing or rejecting `🔒` / firing 1x `❌`.

---

## 4. Trust Boundaries & Security Controls

### A. Sandboxed-by-Default Everywhere vs. Explicit Elevated Sessions
- **Default Sandboxed (Both DMs & Groups):** Even in 1-on-1 Owner DMs, normal `!agent` / `!ai` sessions run sandboxed with an isolated `sandbox/sessions/<sessionId>` directory and a server-side chat-locked Bearer token.
- **Explicit Elevated Owner-Only Session (`!admin` / `!agent --elevated` anywhere):** Strictly verified `isOwner === true` and marked `owner_only = true` in SQLite (footer shows `🔒 Sesi Elevated (Owner-only)`). Any reply from a non-owner is rejected immediately with `🔒` and never reaches `agy`.
- **Explicit Elevated Shared Session (`!eai` / `!eagent` / `!sadmin` / `!sudo` anywhere):** Initiation is strictly verified `isOwner === true`, runs with `is_elevated = true` and `owner_only = false` (footer shows `🔓 Sesi Elevated (Terbuka)`), allowing any participant in the chat to reply and collaborate in the session.

### B. Server-Side Bearer Token Bridge Isolation
- Every `agy` process receives a unique 192-bit random `AGY_SESSION_TOKEN` bound on the server (`BridgeServer`) to `{ sessionId, chatJid, isOwner, isElevated, sandboxDir }`.
- Unbound standby tokens return HTTP `403`. Sandboxed tokens cannot call outbound tools targeting another chat, cannot read logs/media from another chat, and cannot access paths outside their session sandbox or `temp/media/` (enforced with `path.sep` boundary checks).

### C. Low-Token Session Overviews & 24/7 History Hygiene
- Before expiring an idle session, `SessionManager` disables outbound WhatsApp tools on its bridge token and captures a ≤350-character summary into SQLite `session_overviews` while the `agy` process is still warm.
- Only a compact 1-line topic index is hinted on new sessions in the same chat; full details are loaded only if the agent calls `wa_session_history`.
- Every bot-created `agy` `conversation_id` is tracked in SQLite `bot_agy_sessions` and purged automatically from `~/.gemini/antigravity-cli/{brain,conversations,annotations}` without ever touching the Owner's personal `agy` conversations.
