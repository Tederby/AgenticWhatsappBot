# AgenticWhatsappBot v2 — Architecture & Technical Overview

> **Status:** Authoritative Reference  
> **Target Runtime:** Node.js `>= 22.5.0` (Node 24 LTS with native `node:sqlite`), Linux Container / VPS

---

## 1. Core Vision & Design Pillars

`AgenticWhatsappBot v2` integrates **Google Antigravity CLI (`agy`)** natively into WhatsApp via **Baileys v7** (`@whiskeysockets/baileys`), **Node.js native SQLite (`node:sqlite` + FTS5)**, and **Model Context Protocol (MCP)**.

1. **Thread-Based Parallel `!agent` Sessions:** Every `!agent` (or `.agent`, `/agent`, `!ai`, `.ai`, `/ai`) starts a fresh, independent parallel session with its own warm `agy` process and isolated sandbox workspace (`sandbox/sessions/<sessionId>`). Multiple users in the same group run concurrently up to `MAX_ACTIVE_SESSIONS` (default `5`, plus `OWNER_RESERVED_SESSION_SLOTS=1` overflow slot for the Owner), while replies to the same session serialize through a bounded FIFO queue (`MAX_SESSION_QUEUE_SIZE=3`).
2. **Seamless Reply-to-AI Continuation & Anti-Spam Expiry:** Every final bot message carries a continuation footer (e.g., `> Balas chat ini untuk melanjutkan sesi chat` for sandboxed sessions, or `🔒`/`🔓`/`🛡️` badges for elevated sessions). Replying to any message from an active session continues that session and refreshes its sliding TTL (default 10 minutes; `0` disables TTL for pure LRU). Once expired, the **very first** stale reply receives a single `❌` reaction and atomically unbinds all message listeners (`session_messages`) for that session so subsequent replies produce zero noise.
3. **Pull-Based Chat Context (Like `git log`):** Prompts carry only clean user text, sender identity/role, attachment/quote metadata, a compact Turn-1 memory trigger index, and recent session topic hints. Instead of dumping chat history into every prompt, the agent pulls context on demand via `wa_chat_context` (especially 5–7 messages surrounding a quoted message) and searches full chat history (including bot replies) via `wa_search_messages` (SQLite FTS5 with `LIKE` fallback).
4. **Baileys-Native Capabilities & Hybrid Thinking Feedback:** Through 37 MCP tools, the agent can send multiple messages per turn, check phone registration (`wa_check_number`), download older media lazily (`wa_get_media`), transcode Opus voice notes (`ptt: true`) and WebP stickers with EXIF metadata (`packName`/`author`), send lossless documents (`asDocument: true`), post Group Status Stories (`wa_send_group_status`), manage per-chat active memory and 24/7 reminders, and moderate groups (when both sender and bot are Group Admins). Live thinking bubbles edit in-place for short text answers or cleanly self-delete when output involves chunking or media uploads.
5. **Two-Process Resilience & Zero-Clutter Hygiene:** `wa-gateway` (Baileys transport) and `agent-daemon` (Agent runtime) run as independent PM2 processes. On fatal WhatsApp logout (`401`), `wa-gateway` exits with code **`42`** (halted via PM2 `stop_exit_codes: [42]`) while `agent-daemon` transitions cleanly to **`PAUSED_WAITING_GATEWAY`** without restarting, continuing its 24/7 TTL/session reaper and bot-only `agy` history cleanup. Recovery is a single `npm run relogin` command.

---

## 2. Adaptive Phone Number Modes (`BOT_MODE`)

| Mode | Configuration | Detection & Loop Prevention |
| :--- | :--- | :--- |
| **`auto`** *(Default)* | `BOT_MODE=auto` | On `connection === "open"`, `wa-gateway` compares `sock.user` (normalized PN and LID expanded via `lid_map`) against `OWNER_JIDS` / `OWNER_LIDS`. If matched → operates as **`self`**; otherwise → operates as **`dedicated`**. |
| **`self`** | `BOT_MODE=self` (or auto-detected) | Bot shares the Owner's WhatsApp account. `wa-gateway` tracks outbound message IDs in a bounded cache (`sentMessageIds`, max 1,500) to drop echoes while allowing Owner self-commands. |
| **`dedicated`** | `BOT_MODE=dedicated` (or auto-detected) | Bot runs on a separate WhatsApp number. All `fromMe: true` echoes are dropped; Owner messages arrive as `fromMe: false` matched via `OWNER_JIDS` / `OWNER_LIDS` + `lid_map`. |

---

## 3. Multi-Prefix Triggers & Routing Order

- **Configurable Prefixes (`COMMAND_PREFIXES=!,.,/`):** Both AI triggers and built-in commands work with `!`, `.`, or `/` using longest-prefix-first, strict word-boundary parsing (`^([a-zA-Z0-9_-]+)(?:(?:\s+)([\s\S]*))?$`), so words like `!air` or `.agentic` never false-trigger.
- **Evaluation Order (`src/agent-daemon/router.js`):**
  1. **Role Resolution (`src/shared/rbac.js`):** Resolves `owner` (`.env` immutable root of trust), `mod` (SQLite `bot_roles` + `MOD_JIDS`/`MOD_LIDS` + `lid_map`), or `user`.
  2. **Built-in Commands:**
     - Owner-only commands (`!model`, `!ttl`, `!access`, `!flush`, `!mod`, `!alerts`, `!gate`) always work for Owner, even in muted or non-whitelisted chats.
     - Mod/Owner commands (`!status`, `!sessions`, `!usage`, `!mute`/`!block`, `!unmute`/`!unblock`, `!blockuser`, `!unblockuser`, `!groupstatus`, `!chats`, `!groups`, `!audit`) work for Owner and unblocked Mod (within assigned scope), including in muted chats so a Mod can inspect or unmute.
     - General built-ins (`!help`, `!end`/`!cancel`, `!memory`, `!schedules`, `!trigger`) are blocked if the user is globally blocked, or if the chat is muted/non-whitelisted (unless sender is Owner or an in-scope Mod).
  3. **Access Control for AI Triggers & Replies:** Blocked users are ignored (Owner exempt); muted chats are ignored for non-owners (Owner consistently bypasses `!mute`); under `access_mode = whitelist`, non-whitelisted chats are ignored for non-owners.
  4. **Explicit AI Triggers:**
     - `!agent` / `!ai` → `sandboxed` (`📦`) in both DMs and Groups (unless Owner passes leading `--elevated` → `owner_admin` `🔒`).
     - `!admin` → Owner-only `owner_admin` (`🔒`); non-owners receive `🔒` rejection + audit/alert.
     - `!eai` / `!eagent` → Owner gets `owner_shared` (`🔓`); Mod (within scope) gets `mod_shared` (`🛡️`); regular users receive `🔒` rejection.
     - `!sadmin` / `!sudo` → Owner-only `owner_shared` (`🔓`); Mod and regular users receive `🔒` rejection.
  5. **Reply-to-AI Continuation:** Looks up `session_messages` in SQLite and enforces **same-chat equivalence (`areEquivalentChats`)** before continuing, rejecting `🔒` on `owner_only` sessions, or firing 1x `❌` and unbinding on `expired_unnotified` sessions.
  6. **Optional Triggers:** Mention trigger (`ALLOW_MENTION_TRIGGER`, default `false`) and direct Owner DM without prefix (`ALLOW_OWNER_DM_DIRECT`, default `false`, `dedicated` mode only) both start `sandboxed` sessions when enabled.

---

## 4. Trust Boundaries & Security Controls

### A. Four Session Tiers
| Tier | Trigger | Badge | Who Can Initiate | Who Can Reply | Workspace & Runtime Boundary |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`sandboxed`** | `!agent`, `!ai` (default everywhere) | `📦` | Any allowed user | Any allowed participant in chat | `cwd = sandbox/sessions/<id>`, scrubbed env, Bot Kitchen denied, chat-locked Bearer token. |
| **`mod_shared`** | `!eai`, `!eagent` | `🛡️` | Mod Bot (in scope) | Any allowed participant in chat (per-turn downgrade for `[User]`) | `cwd = sandbox/sessions/<id>`, scrubbed env, Bot Kitchen & writes outside sandbox **100% denied**, scoped Control Plane (Owner DM hidden). |
| **`owner_shared`** | `!eai`, `!eagent`, `!sadmin`, `!sudo` | `🔓` | Owner only | Any allowed participant in chat (deterministic per-turn downgrade) | `cwd = rootDir`; on non-owner turns, `PreToolUse` hook deterministically blocks `SHELL_TOOLS` and out-of-sandbox writes, and `BridgeServer` downgrades `effectiveTier = min(sessionTier, turnRole)`. |
| **`owner_admin`** | `!admin`, `!agent --elevated` | `🔒` | Owner only | Owner only (`owner_only = true`; non-owner replies rejected with `🔒`) | Full Owner privilege (`cwd = rootDir`, full Control Plane, persistent `sandbox/projects/`). |

### B. Server-Side Bearer Token Bridge & PreToolUse Hook
- Every `agy` worker receives a unique 192-bit random `AGY_SESSION_TOKEN` bound server-side on `BridgeServer` (`127.0.0.1:${INTERNAL_BRIDGE_PORT}`).
- Unbound standby tokens return HTTP `403`. Every bridge request and every `PreToolUse` hook invocation (`/internal/turn-policy`, 400ms timeout, fail-closed to `sandboxed`) evaluates `effectiveTier = min(sessionTier, turnSender.botRole)` on the active turn.
- See [`docs/06-RBAC-AND-CONTROL-PLANE.md`](./06-RBAC-AND-CONTROL-PLANE.md) for the complete permission matrix, Bot Kitchen denylist, Owner Approval Gate (`!gate`), and audit/alert architecture.

### C. Low-Token Session Overviews & 24/7 History Hygiene
- Before expiring an idle session, `SessionManager` disables outbound WhatsApp tools on its bridge token (`disabled: true`) and captures a compact summary (≤ 380 chars) into SQLite `session_overviews` while the `agy` process is still warm.
- Only a compact topic list (up to 3 topics from the last 24h) is hinted on new sessions in the same chat; full summaries are pulled on demand via `wa_session_history`.
- Every bot-created `agy` `conversation_id` is recorded in SQLite `bot_agy_sessions` and purged automatically from `~/.gemini/antigravity-cli/{brain,conversations,annotations}` without ever touching the Owner's personal `agy` conversations.
