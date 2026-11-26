# AgenticWhatsappBot Technical Documentation Index

Welcome to the internal engineering documentation for **AgenticWhatsappBot**.

> **CRITICAL RULE FOR AI AGENTS (Worker `agy`):**  
> The entire `docs/` directory is an **authoritative, read-only** technical specification.  
> Worker agents must **NEVER** modify, overwrite, delete, or create files within `docs/`. Use these documents strictly as reference ground truth to inform code generation, debugging, and tool interactions.

---

## 1. Documentation Map

| Document | Primary Scope | Status |
| :--- | :--- | :--- |
| **[`01-OVERVIEW.md`](./01-OVERVIEW.md)** | Core vision, phone number modes (`self` vs. `dedicated`), trigger mechanics, 3-tier Hydrogen architecture, WhatsApp MCP concept, and trust boundaries. | Current |
| **[`02-ARCHITECTURE.md`](./02-ARCHITECTURE.md)** | Directory access control matrix, multi-process topology, IPC JSON contracts, Dual-Lane concurrency, per-turn outbound tracking, and data flow diagrams. | Current |
| **[`03-AGY-AND-MCP.md`](./03-AGY-AND-MCP.md)** | `agy` Warm persistent `stream-json` protocol, 1-shot streaming workers, `--sandbox` isolation, 12 WhatsApp MCP tools schema, and tracked bot-only history flush. | Current |
| **[`04-WHATSAPP-BAILEYS.md`](./04-WHATSAPP-BAILEYS.md)** | Baileys v7 socket child process, JID/LID resolver, accurate MIME dispatch, quoted media download, live typing presence heartbeat, meta actions, and meta-coding invariants. | Current |
| **[`05-ORCHESTRATOR-SUPERVISOR.md`](./05-ORCHESTRATOR-SUPERVISOR.md)** | Master orchestrator, 3-slot Heavy Worker Pool with Owner priority queue, live-edited status bubbles, built-in commands (`!status`, `!jobs`, `!cancel`, `!flush`, `!purge`, `!abort`), Supervisor compaction, and Linux/PM2 runbook. | Current |

---

## 2. "When to Read What" Decision Table

Consult this decision matrix before taking action:

| Task / Context | Primary Document | Secondary Cross-Reference | Key Takeaway / Guardrail |
| :--- | :--- | :--- | :--- |
| **Waking up in a fresh session / Self-orientation** | `docs/README.md` | `overview.md` | Review runtime facts and active owner tasks before inspecting code. |
| **Editing or fixing `whatsapp/` code** | `docs/04-WHATSAPP-BAILEYS.md` | `docs/02-ARCHITECTURE.md` | Meta-coding is permitted only in `whatsapp/` on an `agent/*` branch. Run `npm run check` and await owner sign-off before restart. |
| **Investigating IPC contracts, concurrency, or crashes** | `docs/02-ARCHITECTURE.md` | `docs/05-ORCHESTRATOR-SUPERVISOR.md` | Validate IPC schemas, `X-Turn-Id` outbound tracking, and Exit Code `42` (`loggedOut` hard stop). |
| **Executing WhatsApp actions via MCP tools** | `docs/03-AGY-AND-MCP.md` | `docs/04-WHATSAPP-BAILEYS.md` | Use the 12 MCP tools (`wa_send_message`, `wa_send_media`, `wa_send_sticker`, `wa_edit_message`, `wa_send_poll`, `wa_set_presence`, etc.). |
| **Handling incoming or quoted media and chat logs** | `docs/04-WHATSAPP-BAILEYS.md` | `docs/01-OVERVIEW.md` | Media lives in `temp/media/` (24h TTL / 200MB quota). Logs reside in `logs/messages.jsonl`. |
| **Cloning repos, generating `.docx`/`.pdf`, or testing untrusted code** | `docs/01-OVERVIEW.md` | `docs/02-ARCHITECTURE.md` | Heavy jobs run inside ephemeral `sandbox/runs/<taskId>`. Owner persistent work may use `sandbox/projects/`. |
| **Processing messages from non-owner senders** | `docs/01-OVERVIEW.md` | `docs/03-AGY-AND-MCP.md` | Non-owner turns run with `agy --sandbox`, isolated `cwd`, and `AGY_ALLOWED_CHAT_JID` enforcement. Never persisted into `overview.md`. |
| **Managing `agy` session history and compaction** | `docs/03-AGY-AND-MCP.md` | `docs/05-ORCHESTRATOR-SUPERVISOR.md` | Bot-owned sessions are tracked in `logs/bot-agy-sessions.json` (`AGY_HISTORY_MODE=auto\|manual`), flushable via `!flush` or `npm run flush`. |
