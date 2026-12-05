# AgenticWhatsappBot v2 Technical Documentation Index

Welcome to the authoritative engineering documentation for **AgenticWhatsappBot v2**.

> **CRITICAL RULE FOR AI AGENTS (`agy`):**
> The entire `docs/` directory is an **authoritative, read-only** technical specification.
> Agent sessions must **NEVER** modify, overwrite, delete, or create files within `docs/`. Use these documents strictly as ground truth for architecture, tool schemas, and operational contracts.

---

## 1. Documentation Map

| Document | Primary Scope | Version |
| :--- | :--- | :--- |
| **[`01-OVERVIEW.md`](./01-OVERVIEW.md)** | Core v2 vision, adaptive `BOT_MODE` (`auto` -> `self`/`dedicated`), multi-prefix triggers, parallel `!agent` threads, reply-to-AI TTL & one-shot `❌`, access control, and security boundaries. | v2.0.0 |
| **[`02-ARCHITECTURE.md`](./02-ARCHITECTURE.md)** | Directory access matrix, 2-process PM2 topology (`wa-gateway` & `agent-daemon`), authenticated Unix Socket IPC contract, SQLite WAL + FTS5 schema, Bearer-token HTTP bridge, and Exit Code `42` pause/relogin flows. | v2.0.0 |
| **[`03-AGY-AND-MCP.md`](./03-AGY-AND-MCP.md)** | Unified Warm `stream-json` Pool (sandboxed + elevated standbys), per-chat `!model` overrides, pull-based chat recall & quote protocol, compact session overviews, 24/7 `AgyHistoryCleaner`, and full 15-tool WhatsApp MCP schema. | v2.0.0 |
| **[`04-WHATSAPP-BAILEYS.md`](./04-WHATSAPP-BAILEYS.md)** | Process 1 (`wa-gateway`): Baileys v7 runtime, SQLite Auth Store (`data/wa-auth.db`) + legacy migration, JID/LID sync, lazy media downloads, async `ffmpeg` stickers & Opus PTT, `turnId` presence heartbeat, auto-chunking, and `check_number`. | v2.0.0 |
| **[`05-ORCHESTRATOR-SUPERVISOR.md`](./05-ORCHESTRATOR-SUPERVISOR.md)** | Process 2 (`agent-daemon`): Multi-prefix router, parallel `SessionManager`, hybrid thinking feedback controller (edit vs. delete for media), built-in commands, PM2 2-process deployment runbook, `npm run relogin`, `npm run doctor`, and testing. | v2.2.0 |
| **[`06-RBAC-AND-CONTROL-PLANE.md`](./06-RBAC-AND-CONTROL-PLANE.md)** | Two-axis RBAC (User vs Group Admin vs Mod Bot vs Owner Bot), deterministic per-turn enforcement (`BridgeServer` + `PreToolUse` hook `/internal/turn-policy`), Bot Kitchen protection, Chat Discovery (`wa_list_chats`/`wa_list_groups`), Owner/Mod Control Plane (`wa_admin_*`), audit logs, and proactive Owner DM alerts. | v2.2.0 |

---

## 2. "When to Read What" Decision Table

| Task / Context | Primary Document | Secondary Cross-Reference | Key Takeaway / Guardrail |
| :--- | :--- | :--- | :--- |
| **Understanding v2 session UX & permissions** | `docs/01-OVERVIEW.md` | `docs/05-ORCHESTRATOR-SUPERVISOR.md` | Each `!agent` spawns an independent parallel session; groups default to Sandboxed, Owner elevated sessions are `owner_only` (`🔒`). |
| **Inspecting 2-process IPC, SQLite schema, or Bridge auth** | `docs/02-ARCHITECTURE.md` | `docs/03-AGY-AND-MCP.md` | `wa-gateway` and `agent-daemon` communicate over `data/gateway.sock` (`0o600` + shared secret); MCP calls require per-session Bearer tokens. |
| **Calling WhatsApp MCP tools (36 tools)** | `docs/03-AGY-AND-MCP.md` | `.agents/skills/whatsapp-features/SKILL.md` | Use `wa_list_chats`/`wa_list_groups` & `wa_admin_*` for Owner/Mod Control Plane, `wa_chat_context` & `wa_search_messages` (FTS5) for recall, and `wa_send_media` for media/documents/PTT. |
| **RBAC, Mod Bot, Per-Turn Hook & Security Audit** | `docs/06-RBAC-AND-CONTROL-PLANE.md` | `.agents/rules/security-boundaries.md` | Enforces `effectiveTier = min(sessionTier, turnRole)`, Bot Kitchen denylist, Owner DM privacy from Mod Bot, `audit_logs`, and proactive Owner DM alerts. |
| **Working on Baileys socket, SQLite auth, or media transcoding** | `docs/04-WHATSAPP-BAILEYS.md` | `docs/02-ARCHITECTURE.md` | Media download is lazy; `ffmpeg` runs asynchronously; Exit Code `42` pauses `agent-daemon` without restarting it. |
| **Operating PM2, relogin, mute/model commands, or testing** | `docs/05-ORCHESTRATOR-SUPERVISOR.md` | `README.md` | Use `ecosystem.config.cjs`, `npm run relogin`, `npm run doctor`, `npm run flush`, and `npm test`. |
