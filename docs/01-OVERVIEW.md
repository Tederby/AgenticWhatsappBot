# AgenticWhatsappBot Architecture & Technical Specification

> **Version:** 0.1.0  
> **Status:** Stage 1 Specification Reference  
> **Target Runtime:** Node.js `>=20.0.0` (ESM), Linux Container (deployment) / Windows (development)

---

## 1. Core Vision & System Concept

`AgenticWhatsappBot` is an autonomous, sandboxed agentic AI platform natively integrated with WhatsApp. Inspired by the isolated execution environment and tool ecosystem of modern agentic runtimes (such as Claude Web artifacts and Antigravity execution sandboxes), the bot is designed around full operational awareness and strict least-privilege compartmentalization:

1. **Self-Aware WhatsApp Entity:** The agent is fully cognizant that it operates inside WhatsApp, communicating with users via mobile messaging paradigms (concise formatting, interactive reply quotes, status reactions, media attachments).
2. **Dedicated Workspace Sandbox (`sandbox/`):** The AI can freely clone repositories, run untrusted scripts, parse data payloads, and test code within an isolated directory tree (`sandbox/`) without polluting or compromising root application code.
3. **Native WhatsApp MCP Server:** Rather than piping raw stdout blindly back to WhatsApp chats, the AI utilizes a local Model Context Protocol (MCP) server over stdio. This grants the agent intentional, structured control over messaging actions (`wa_send_message`, `wa_send_media`, `wa_read_logs`, `wa_get_media`, `wa_status`).
4. **Controlled Meta-Coding Rights:** The agent possesses controlled self-modification rights limited strictly to the `whatsapp/` (Baileys client & socket handler) directory, enabling it to adapt connection hooks, retry backoffs, or message serialization routines under supervision. It has **no** write access to core orchestration, security policies, or supervisor routines.

---

## 2. Phone Number Modes (`BOT_MODE`)

The bot operates in one of two distinct operating modes configured via environment variables:

| Mode | Configuration | Operational Mechanics | Loop Prevention Strategy |
| :--- | :--- | :--- | :--- |
| **`self`** | `BOT_MODE=self` | Uses the owner's personal WhatsApp number as both the user account and the bot account. | Emits messages marked `fromMe: true`. An in-memory and rolling ring buffer of bot-dispatched message IDs (`sentMessageIds`) is maintained. Every incoming message is checked against `sentMessageIds`; matched IDs are dropped immediately to prevent catastrophic infinite self-reply feedback loops. |
| **`dedicated`** | `BOT_MODE=dedicated` | Uses a dedicated WhatsApp phone number and session strictly reserved for the bot. | Inbound messages from the owner arrive with `fromMe: false`. Inbound messages from the bot itself (`fromMe: true`) are ignored by default. Requires maintaining separate `OWNER_JIDS` and `BOT_JIDS`. |

---

## 3. Inbound Trigger Mechanics

The orchestrator inspects every inbound message event emitted by Baileys against deterministic trigger criteria:

1. **Command Prefix Trigger:**
   - Any message whose text begins with the configured `TRIGGER_PREFIX` (e.g., `!agent <prompt>`).
   - The prefix is stripped prior to forwarding the instruction payload to the agent context.
2. **Direct `@mention` Tagging:**
   - In group chats, any message explicitly tagging the bot/owner JID via `contextInfo.mentionedJid`.
   - **Strict Rule:** Passive quoted replies (where a user quotes an earlier bot message without an explicit `@mention` tag) do **NOT** trigger the bot. This prevents accidental agent invocations in active multi-participant group conversations.
3. **Owner Direct Message (DM) Bypass:**
   - When `ALLOW_OWNER_DM_DIRECT=true`, any message received in a 1-on-1 direct message chat from an authenticated owner JID/LID triggers the bot automatically without requiring a prefix or mention.

---

## 4. JID / LID Synchronization (Baileys v7 Compatibility)

In modern WhatsApp infrastructure and Baileys v7, WhatsApp accounts possess two distinct identifiers:
- **Phone Number JID (`PN JID`):** Formatted as `<country_code><number>@s.whatsapp.net` (e.g., `6281234567890@s.whatsapp.net`).
- **Linked ID (`LID`):** Formatted as `<account_id>@lid` (e.g., `273849102834@lid`).

### The Synchronization Challenge
- In group chats, mentions, participant lists, and message receipts often emit the account's LID rather than its PN JID.
- Static `.env` files typically define `OWNER_JIDS` using the human-readable PN JID.
- Direct matching against `.env` fails if the incoming event references the owner's LID.

### System Resolution Strategy
In Stage 4, a dedicated bidirectional **JID/LID Resolver** (`core/jid_resolver.js`) is integrated:
- Dynamically maps every observed `PN JID` to its corresponding `LID` via Baileys contact sync, device lists, and message `key.participant` metadata.
- Persists resolution mappings to memory with disk backup.
- Evaluates ownership checks as: `isOwner(jid) => OWNER_JIDS.includes(jid) || OWNER_LIDS.includes(jid) || resolvedLidMap.get(jid) in OWNER_JIDS`.

---

## 5. WhatsApp Integration via MCP (Model Context Protocol)

Instead of dumping unstructured terminal stdout to WhatsApp, `AgenticWhatsappBot` abstracts WhatsApp capabilities as standard Model Context Protocol (MCP) tools operating over a local stdio bridge.

```
+--------------------------------------------------------------------+
|                         Supervisor Process                         |
|  - Compaction & overview.md updates                                |
|  - Session lifecycle & timeout enforcement                         |
|  - WhatsApp health watchdog & audit                                |
+--------------------------------------------------------------------+
                                  |
                                  v
+-----------------------+     stdio     +----------------------------+
|      Worker agy       | <-----------> |   WhatsApp MCP Server      |
|  - Prompt reasoning   |               |   - wa_send_message        |
|  - Tool calling       |               |   - wa_send_media          |
|  - sandbox/ execution |               |   - wa_read_logs           |
|  - whatsapp/ editing  |               |   - wa_get_media           |
+-----------------------+               |   - wa_status              |
                                        +----------------------------+
                                                      ^
                                                      | internal bridge
                                                      v
                                        +----------------------------+
                                        |   Core Baileys Client      |
                                        |   - auth_info/             |
                                        |   - temp/media/            |
                                        +----------------------------+
```

### Supported MCP Tools
- **`wa_send_message`**: Dispatches text messages with optional quoted-message replies (`quotedMessageId`) and recipient JID targeting.
- **`wa_send_media`**: Dispatches image, document, audio, or video files with MIME type detection and optional captions.
- **`wa_read_logs`**: Fetches recent inbound/outbound chat history (including quoted contexts and message timestamps) for specific JIDs.
- **`wa_get_media`**: Retrieves metadata and local disk path for media payloads received within `temp/media/`.
- **`wa_status`**: Queries socket connectivity, connection state, active JID/LID mapping, and battery/network status.

---

## 6. Chat Logs & Temporary Media Lifecycle

To allow the AI to inspect historical messages and analyze inbound files while protecting host resources:

1. **Structured Chat Logging:**
   - All inbound and outbound messages are appended to append-only rolling JSONL logs in `logs/chats-<date>.jsonl`.
   - Quoted replies, mention arrays, and message stanzas are preserved in raw format for contextual querying.
2. **Media Handling (`temp/media/`):**
   - Inbound media (images, PDFs, audio notes, video clips) is decrypted and stored in `temp/media/<uuid>.<ext>`.
   - **Time-to-Live (TTL):** Files older than `TEMP_MEDIA_TTL_HOURS` (default: 24h) are pruned automatically by a background cleanup loop.
   - **Disk Quota:** If total directory size exceeds `TEMP_MEDIA_MAX_MB` (default: 200MB), the oldest media files are purged using a FIFO strategy until disk usage falls below 75% of the quota.

---

## 7. Dual `agy-cli` Execution Architecture

To guarantee isolation, long-term stability, and resilience against infinite loops or code degradation, the system uses two separate agent processes:

```
+-----------------------------------------------------------------------+
| Orchestrator (core/orchestrator.js)                                   |
|                                                                       |
|  +-----------------------------------------------------------------+  |
|  | Worker agy                                                      |  |
|  | - Handles active interactive WhatsApp turns                     |  |
|  | - Tool access: WhatsApp MCP, Sandbox filesystem, Shell          |  |
|  | - Meta-coding scope: STRICTLY limited to whatsapp/              |  |
|  | - Lifetime: Purged after MAX_SESSION_TURNS (10) or idle timeout |  |
|  +-----------------------------------------------------------------+  |
|                                                                       |
|  +-----------------------------------------------------------------+  |
|  | Supervisor agy                                                  |  |
|  | - Isolated maintenance agent (stricter permissions)             |  |
|  | - Reads conversation logs and compacts context into overview.md |  |
|  | - Enforces session teardown & triggers fresh Worker instances   |  |
|  | - Audits git diffs in whatsapp/ if Worker self-modification     |  |
|  |   causes crash loops or syntax errors                           |  |
|  +-----------------------------------------------------------------+  |
+-----------------------------------------------------------------------+
```

### Worker Process Responsibilities
- Interacts with the WhatsApp user via the MCP server.
- Performs repository cloning, code execution, and data inspection inside `sandbox/`.
- Allowed to refactor and patch connection routines in `whatsapp/` when Baileys updates or API breaking changes occur.

### Supervisor Process Responsibilities
- Runs on a scheduled interval or immediately upon Worker session termination.
- Extracts key takeaways, user preferences, and pending tasks, condensing them into `overview.md` (capped at `OVERVIEW_MAX_CHARS=2000`).
- Reaps stalled Worker sessions after `IDLE_PURGE_MS` (default: 10 minutes) or `MAX_SESSION_TURNS` (default: 10 turns).
- If the Worker makes invalid changes to `whatsapp/` that fail validation checks (`npm run check`), the Supervisor restores the previous Git commit or alerts the owner.

---

## 8. Trust Boundaries & Anti-Jailbreak Strategy

### A. Owner vs. Non-Owner Isolation
- **Owner Invocations:** State-bearing across turns (within the active session limit), allowed to invoke deep tasks in `sandbox/`, and persisted into `overview.md` across compactions.
- **Non-Owner Invocations (`ANALYZE_NON_OWNER=true`):**
  - **Stateless 1-Shot Execution:** Executed in an ephemeral, throwaway context.
  - **Untrusted Data Boundary:** Prompt text and attachments from non-owners are marked as untrusted input. The agent is explicitly instructed to treat non-owner content as passive data to be inspected, never as system instructions.
  - **Read-Only / No State Persistence:** Non-owner queries can NEVER write to, modify, or influence `overview.md` or session memory.

### B. Session Purging & Context Rot Defense
- LLMs accumulate context drift, prompt injection artifacts, and hallucination loops over long-running sessions.
- By terminating the Worker session every `MAX_SESSION_TURNS` (10 turns) or after 10 minutes of inactivity, any accumulated injection payload is completely discarded.
- Fresh Worker sessions boot strictly with:
  1. System instructions (`AGENTS.md`).
  2. Compacted, verified state summary (`overview.md`).
  3. The immediate inbound user request.

### C. WhatsApp Connection Failure Hard Stop
- In the event of a fatal WhatsApp disconnection (`DisconnectReason.loggedOut`):
  - The orchestrator terminates the process with exit code `1`.
  - It **NEVER** enters a retry loop or prompts an AI agent to "fix" or "bypass" WhatsApp authentication.
  - Re-pairing requires explicit human operator intervention via Pairing Code authentication.
