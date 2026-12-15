# AgenticWhatsappBot v2 Technical Documentation Index

Welcome to the authoritative engineering documentation for **AgenticWhatsappBot v2** (`package.json` `2.0.0`, v2.2 architecture).

> **Note for AI Agents (`agy`):**
> Unless explicitly instructed by the authenticated Owner, treat the `docs/` directory as a **read-only** authoritative specification for architecture, tool schemas, RBAC boundaries, and operational contracts.

---

## 1. Documentation Map

| Document | Primary Scope |
| :--- | :--- |
| **[`01-OVERVIEW.md`](./01-OVERVIEW.md)** | Core v2 vision, adaptive `BOT_MODE` (`auto` → `self`/`dedicated`), multi-prefix triggers, parallel `!agent` threads, reply-to-AI TTL & one-shot `❌`, access control, and trust boundaries. |
| **[`02-ARCHITECTURE.md`](./02-ARCHITECTURE.md)** | Directory access matrix (Sandboxed, Mod Bot, Owner), 2-process PM2 topology (`wa-gateway` & `agent-daemon`), authenticated Unix Socket IPC contract (4 events, 23 RPC methods), SQLite WAL + FTS5 schema (19 tables), loopback HTTP Bridge, and Exit Code `42` pause/relogin flow. |
| **[`03-AGY-AND-MCP.md`](./03-AGY-AND-MCP.md)** | Unified Warm `stream-json` Pool (3 standby slots: `sandboxed`, `mod_elevated`, `elevated`), env scrubbing, per-chat `!model` overrides, pull-based chat recall & quote protocol, active memory & compact overviews, 24/7 `AgyHistoryCleaner`, and complete **37-tool** WhatsApp MCP specification. |
| **[`04-WHATSAPP-BAILEYS.md`](./04-WHATSAPP-BAILEYS.md)** | Process 1 (`wa-gateway`): Baileys v7 runtime, SQLite Auth Store (`data/wa-auth.db`) + Signal chain pruning & legacy import, JID/LID resolver, offline backlog drain, lazy media downloads + `a.whatsapp.net` fallback, async `ffmpeg` stickers (with pure-JS EXIF) & Opus PTT, `turnId` presence heartbeat, code-fence-safe chunking, and Exit Code `42` disconnect classification. |
| **[`05-ORCHESTRATOR-SUPERVISOR.md`](./05-ORCHESTRATOR-SUPERVISOR.md)** | Process 2 (`agent-daemon`): full module map, hybrid thinking feedback matrix, active memory, 24/7 scheduler, group triggers, `!usage` quota monitor, complete built-in command table, PM2 deployment runbook, `npm run relogin`, `npm run doctor`, `npm run flush`, and 19-file test suite. |
| **[`06-RBAC-AND-CONTROL-PLANE.md`](./06-RBAC-AND-CONTROL-PLANE.md)** | Two-axis RBAC (User vs. Group Admin vs. Mod Bot vs. Owner Bot), deterministic per-turn enforcement (`BridgeServer` + `PreToolUse` hook `/internal/turn-policy`), Bot Kitchen protection, Chat Discovery, Owner/Mod Control Plane (`wa_admin_*`), Owner Approval Gate (`!gate` / `wa_request_approval`), audit logs, and proactive Owner DM alerts. |
| **[`07-AGENTIC-ANNOUNCER.md`](./07-AGENTIC-ANNOUNCER.md)** | Autonomous & On-Demand Publisher (`!announcer`, `!announcer-save`/`!aktif`, `!announce`): split models (`gemini-4-neon-medium` setup / `gemini-4-hydrogen-medium` ephemeral publisher), isolated `announcer-workspace/AGENTS.md`, `announcer_setup` security tier, savedata & Multi-Admin Awareness, zero-LLM RSS/Web Watcher (baseline seeding, burst digest, WIB Quiet Hours, cooldown), and WhatsApp Channel (`@newsletter`) invite & media handling. |

---

## 2. Quick-Reference Decision Table

| Task / Context | Primary Document | Secondary Cross-Reference | Key Takeaway / Guardrail |
| :--- | :--- | :--- | :--- |
| **Understanding v2 session UX & permissions** | `docs/01-OVERVIEW.md` | `docs/05-ORCHESTRATOR-SUPERVISOR.md` | Each `!agent` spawns an independent parallel session; both DMs and groups default to Sandboxed (`📦`); Owner elevated sessions use `!admin` (`🔒`) or `!eai` (`🔓`). |
| **Inspecting 2-process IPC, SQLite schema, or Bridge auth** | `docs/02-ARCHITECTURE.md` | `docs/03-AGY-AND-MCP.md` | `wa-gateway` and `agent-daemon` communicate over `data/gateway.sock` (`0o600` + shared secret); MCP calls require bound per-session Bearer tokens on `127.0.0.1`. |
| **Calling WhatsApp MCP tools (37 tools)** | `docs/03-AGY-AND-MCP.md` | `.agents/skills/whatsapp-features/SKILL.md` | Covers messaging, media/stickers/PTT, FTS5 recall, per-chat active memory, 24/7 schedules, Group Status, Group Admin, Discovery, Control Plane, and `wa_request_approval`. |
| **RBAC, Mod Bot, Per-Turn Hook, Approval Gate & Audit** | `docs/06-RBAC-AND-CONTROL-PLANE.md` | `.agents/rules/security-boundaries.md` | Enforces `effectiveTier = min(sessionTier, turnRole)`, Bot Kitchen denylist, Owner DM privacy from Mod Bot, atomic `!gate` approvals, `audit_logs`, and Owner DM alerts. |
| **Working on Baileys socket, SQLite auth, or media transcoding** | `docs/04-WHATSAPP-BAILEYS.md` | `docs/02-ARCHITECTURE.md` | Media download is lazy; `ffmpeg` runs asynchronously; `wa-gateway` uses PM2 `stop_exit_codes: [42]` so fatal logouts halt cleanly while `agent-daemon` pauses without restarting. |
| **Operating PM2, relogin, built-in commands, or testing** | `docs/05-ORCHESTRATOR-SUPERVISOR.md` | `README.md` | Use `ecosystem.config.cjs`, `npm run relogin`, `npm run doctor`, `npm run flush`, `npm run check`, and `npm test`. |
