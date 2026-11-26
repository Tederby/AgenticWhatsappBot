# AgenticWhatsappBot Architecture & Technical Overview

> **Version:** 0.2.0  
> **Status:** Authoritative Reference  
> **Target Runtime:** Node.js `>=20.0.0` (ESM), Linux Container / VPS (deployment)

---

## 1. Core Vision & System Concept

`AgenticWhatsappBot` is an autonomous, sandboxed agentic AI platform natively integrated with WhatsApp. It combines Google Antigravity CLI (`agy`) with Baileys v7 and a local Model Context Protocol (MCP) server around five design pillars:

1. **Self-Aware WhatsApp Entity:** The agent understands it operates inside WhatsApp, using WhatsApp-native formatting (`*bold*`, `_italic_`, code blocks), reply quotes, emoji reactions, typing indicators (`composing` / `recording`), live-edited status bubbles, polls, and accurate media MIME types.
2. **Isolated Sandbox & Persistent Owner Workspace (`sandbox/`):** Heavy work (repository cloning, `.docx`/`.pdf`/`.xlsx` document generation, media processing, untrusted scripts) executes inside ephemeral `sandbox/runs/<taskId>` directories, while Owners additionally have a persistent workspace in `sandbox/projects/`.
3. **Structured WhatsApp MCP Server:** Instead of blindly piping stdout to WhatsApp, the agent invokes 12 explicit MCP tools over stdio (`wa_send_message`, `wa_send_media`, `wa_send_sticker`, `wa_edit_message`, `wa_delete_message`, `wa_send_poll`, `wa_set_presence`, `wa_group_info`, `wa_react`, `wa_read_logs`, `wa_get_media`, `wa_status`).
4. **Controlled Meta-Coding Rights:** The agent may patch Baileys connection and serialization logic strictly inside `whatsapp/` on an isolated `agent/*` branch, verified with `npm run check` and gated by Owner confirmation before deployment. Core orchestration, credentials, and configuration remain untouchable by Worker agents.
5. **Low-Latency 3-Tier Execution with Clean History:** Uses Gemini 4 Hydrogen models with a warm persistent `stream-json` Dispatcher pool (eliminating 10-18s cold-start latency) alongside a 3-slot Heavy Worker Pool, and tracks only bot-owned `agy` conversations so the Owner's personal `agy` chat list stays clean.

---

## 2. Phone Number Modes (`BOT_MODE`)

| Mode | Configuration | Operational Mechanics | Loop Prevention Strategy |
| :--- | :--- | :--- | :--- |
| **`self`** | `BOT_MODE=self` | Uses the owner's personal WhatsApp number as both user and bot. | Outbound bot messages arrive back with `fromMe: true`. `whatsapp/index.js` maintains a bounded `sentMessageIds` ring buffer (max 1,000 IDs) and drops echoes immediately. Direct DM auto-trigger is disabled in `self` mode so prefix/mention is always required. |
| **`dedicated`** | `BOT_MODE=dedicated` | Uses a separate WhatsApp phone number reserved strictly for the bot. | Owner messages arrive with `fromMe: false`; all `fromMe: true` echoes are discarded. Uses `OWNER_JIDS`, `OWNER_LIDS`, and `BOT_JIDS`. |

---

## 3. Inbound Trigger Mechanics

`whatsapp/index.js` evaluates every inbound message (ignoring historical messages older than 2 minutes and `status@broadcast`) against three trigger paths:

1. **Command Prefix Trigger:** Matches configured prefixes (`TRIGGER_PREFIX`, `TRIGGER_PREFIXES`, including `!agent` and `!ai`). The matched prefix is stripped into `promptText`.
2. **Direct `@mention` Tagging:** When `ALLOW_MENTION_TRIGGER=true`, triggers if the bot JID/LID is explicitly tagged in `contextInfo.mentionedJid`. Passive quoted replies without an explicit tag or prefix do not trigger the bot.
3. **Owner Direct Message (DM) Bypass:** When `ALLOW_OWNER_DM_DIRECT=true` and `BOT_MODE=dedicated`, 1-on-1 DMs from an authenticated owner trigger automatically without prefix.

---

## 4. JID / LID Synchronization (Baileys v7)

WhatsApp accounts have both a Phone Number JID (`<number>@s.whatsapp.net`) and a Linked ID (`<id>@lid`). `whatsapp/jid-resolver.js` resolves and caches bidirectional PN <-> LID mappings from message metadata, `sock.signalRepository.lidMapping`, live contact/LID events, and `logs/lid-cache.json`. Ownership and mention checks evaluate both PN and LID identities.

---

## 5. 3-Tier Agent & Dual-Lane Concurrency Model

```
+-------------------------------------------------------------------------+
| core/orchestrator.js                                                    |
|                                                                         |
|  [Fast Lane - Tier 1 Dispatcher]                                        |
|   - Warm persistent agy pool (--input/output-format stream-json)        |
|   - Model: gemini-4-hydrogen-low (effort: low) + 1 pre-warmed standby   |
|   - Parallel across chats (capped by MAX_CONCURRENT_FAST_TURNS=5)       |
|   - Handles light Q&A, mentions, stickers, polls, or triages heavy jobs |
|                                                                         |
|  [Heavy Worker Pool - Tier 2 Specialist]                                |
|   - Ephemeral 1-shot agy (--output-format stream-json)                  |
|   - Model: gemini-4-hydrogen-medium (effort: medium)                    |
|   - Up to MAX_CONCURRENT_WORKERS=3 parallel slots                       |
|   - Overflow queued with Owner priority & live queue position notice    |
|   - Live-edited thinking/progress status bubble via edit_message        |
|                                                                         |
|  [Supervisor Compactor - Tier 3 Offline]                                |
|   - core/compactor.js (Model: gemini-4-hydrogen-low, messaging disabled)|
|   - Summarizes Owner sessions into overview.md (<= 2,000 chars)         |
+-------------------------------------------------------------------------+
```

Obvious heavy requests (such as `git clone`, GitHub/YouTube/TikTok URLs, document generation like `.docx`/`.pdf`/`.xlsx`, or downloads) take a **Fast-Path** straight into the Heavy Worker Pool without a Tier 1 triage hop.

---

## 6. Chat Logs, Temporary Media & Bot Session Hygiene

1. **Structured Chat Logging (`logs/messages.jsonl`):** Append-only JSONL recording normalized chat JIDs, sender PN/LID, text, rich quoted metadata, and media IDs.
2. **Temporary Media (`temp/media/`):** Downloads inbound and quoted media up to 25 MB, indexed in `temp/media/index.jsonl`. Pruned every 60 minutes by TTL (`TEMP_MEDIA_TTL_HOURS=24`) and FIFO quota (`TEMP_MEDIA_MAX_MB=200`).
3. **Bot-Only `agy` History Tracking (`logs/bot-agy-sessions.json`):** Every conversation ID created by the bot is tracked separately from the Owner's personal `agy` sessions. Under `AGY_HISTORY_MODE=auto` (default), bot sessions are removed from `~/.gemini/antigravity-cli/{brain,conversations,annotations}` immediately on completion/idle; under `AGY_HISTORY_MODE=manual`, they are retained until flushed via `!flush` or `npm run flush`.

---

## 7. Trust Boundaries & Security Controls

### A. Mechanical Owner vs. Non-Owner Separation
- **Owner (`isOwner: true`):** Full workspace access, persistent `sandbox/projects/`, Owner priority in the heavy queue, built-in admin commands (`!status`, `!flush`, `!purge`, `!abort`, `!restart-wa`), `overview.md` persistence, and controlled meta-coding in `whatsapp/`.
- **Non-Owner (`isOwner: false`):**
  - Executed with `agy --sandbox` (terminal sandbox restrictions enforced by CLI).
  - Working directory restricted to `sandbox/` (Fast Lane) or ephemeral `sandbox/runs/<taskId>` (Heavy Worker), with shorter timeout (`NON_OWNER_WORKER_TIMEOUT_MS=120000`).
  - MCP environment enforces `AGY_IS_OWNER=false` and `AGY_ALLOWED_CHAT_JID`, blocking outbound messages, media, polls, or log/media reads targeting any other chat.
  - Never persisted into `overview.md` and cannot use Owner warm standby sessions.

### B. Per-Chat Session Purge
- Each chat session is recycled independently when reaching `MAX_SESSION_TURNS` (default: 10) or `IDLE_PURGE_MS` (default: 10 minutes), without resetting unrelated active chats.

### C. WhatsApp Logout Hard Stop (Exit Code `42`)
- On `DisconnectReason.loggedOut` (HTTP 401), `whatsapp/index.js` exits with code `42`. The orchestrator transitions to `STOPPED_LOGGED_OUT`, aborts all active turns/workers, disposes warm sessions, and halts cleanly for manual Pairing Code re-authentication.
