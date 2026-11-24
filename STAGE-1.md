# STAGE 1 OF 5: Project Overview & Foundation (`AgenticWhatsappBot`)

You are starting **Stage 1 of 5** to build `AgenticWhatsappBot` from scratch.
**STRICT SCOPE RULE:** Execute ONLY Stage 1 deliverables listed below. Do NOT create `AGENTS.md`, `.agents/`, `core/*.js`, or `whatsapp/*.js` yet — those belong to Stages 2–5.

## Platform & Runtime Context
- **Development OS:** Windows
- **Deployment Target:** Existing Linux container (provisioned on a host workstation). Do NOT create a `Dockerfile` or `docker-compose.yml`.
- **Node.js:** `>=20.0.0`, strictly ESM (`"type": "module"`).
- **Line endings & paths:** Use LF line endings and cross-platform conventions everywhere.

## Deliverables to Create in Stage 1

### 1. `docs/01-OVERVIEW.md`
Write a clear, authoritative technical specification document covering ALL of the following concepts (this file will serve as the reference doc for future stages):
- **Core Vision:** An autonomous, sandboxed agentic AI connected to WhatsApp — inspired by Claude Web's isolated environment — where the AI is aware it lives inside a WhatsApp bot, can freely clone repositories and analyze code/payloads inside `sandbox/`, can interact with WhatsApp natively via MCP tools (sending messages/media, reading chat logs & quoted replies, inspecting temporary media), and has controlled meta-coding rights over the `whatsapp/` (Baileys) module ONLY.
- **Two Phone Number Modes (`BOT_MODE`):**
  - `self`: Uses the owner's secondary personal WhatsApp number as both user and bot. Must track bot-sent message IDs (`sentMessageIds`) to prevent `fromMe: true` infinite self-reply loops.
  - `dedicated`: Uses a separate WhatsApp number dedicated strictly to the bot.
- **Trigger Mechanics:**
  - Command prefix (e.g., `!agent <prompt>`).
  - Direct WhatsApp `@mention` tagging the bot/owner (via `contextInfo.mentionedJid`, strictly direct tags — NOT passive quote-replies).
  - Optional direct DM trigger from owner (`ALLOW_OWNER_DM_DIRECT`).
- **JID / LID Synchronization Requirement:** Document that Baileys v7 uses both Phone Number JIDs (`@s.whatsapp.net`) and Linked IDs (`@lid`), which can become desynced across group mentions, DMs, and `.env` configs. The system requires a dedicated JID/LID resolver in Stage 4.
- **WhatsApp as Native Tools (MCP):** Rather than piping raw CLI stdout blindly back to WhatsApp, `agy-cli` interacts with WhatsApp via a local stdio MCP server (`wa_send_message`, `wa_send_media`, `wa_read_logs`, `wa_get_media`, `wa_status`), letting the AI decide *what* and *when* to send within strict guardrails.
- **Chat Logs & Temporary Media:** Incoming messages (including quoted/reply context) are logged locally for tool inspection; incoming media is downloaded to `temp/media/` with automatic TTL and disk-size cleanup.
- **Dual `agy-cli` Model:**
  - **Worker `agy`:** Handles WhatsApp interactions, payload/repo analysis in `sandbox/`, and controlled meta-coding in `whatsapp/`.
  - **Supervisor `agy`:** Separate child process with stricter isolation; handles `overview.md` compaction, Worker session purging (after turn limit or idle timeout), and recovery/audit if Worker breaks `whatsapp/`.
- **Trust Boundaries & Anti-Jailbreak Strategy:**
  - Owner vs. Non-owner separation. Non-owner triggers are stateless (1-shot), treated strictly as untrusted data, and NEVER allowed to write to `overview.md`.
  - Periodic session purge + fresh sessions reading `overview.md` prevent multi-turn jailbreaks and context rot.
  - Hard-stop exception on `DisconnectReason.loggedOut` (never loop or ask AI to "fix" QR pairing).

### 2. `package.json`
Create a valid ESM `package.json`:
- `"name": "agentic-whatsapp-bot"`
- `"version": "0.1.0"`
- `"private": true`
- `"type": "module"`
- `"engines": { "node": ">=20.0.0" }`
- `"scripts"`:
  - `"start": "node core/orchestrator.js"`
  - `"check": "node --check core/orchestrator.js"` (we will expand this as files are added in later stages)
- `"dependencies"`:
  - `"@whiskeysockets/baileys": "latest"`
  - `"@modelcontextprotocol/sdk": "latest"`
  - `"dotenv": "^16.4.7"`
  - `"pino": "^9.6.0"`
  - `"qrcode-terminal": "^0.12.0"`
  - `"zod": "^3.24.2"`

### 3. `.gitignore`
- MUST NOT ignore `.agents/` or `docs/` (both must be committed to Git for Linux container deployment).
- MUST ignore:
  - `node_modules/`
  - `.env`
  - `overview.md`
  - `auth_info/*` and `!auth_info/.gitkeep`
  - `sandbox/*` and `!sandbox/.gitkeep`
  - `temp/*` and `!temp/.gitkeep`
  - `temp/media/*` and `!temp/media/.gitkeep`
  - `logs/*` and `!logs/.gitkeep`
  - `*.log`

### 4. `.env.example`
Include clean comments and sensible defaults for every environment variable:
- `BOT_MODE=self` (`self` or `dedicated`)
- `OWNER_JIDS=628xxxxxxxxxx@s.whatsapp.net` (comma-separated)
- `OWNER_LIDS=` (comma-separated, optional initial seed)
- `BOT_JIDS=` (optional, used in `dedicated` mode)
- `TRIGGER_PREFIX=!agent`
- `ALLOW_MENTION_TRIGGER=true`
- `ALLOW_OWNER_DM_DIRECT=true`
- `ANALYZE_NON_OWNER=false`
- `AGY_BIN=agy`
- `GEMINI_API_KEY=` (recommended over consumer login for automated bot usage)
- `MAX_SESSION_TURNS=10`
- `IDLE_PURGE_MS=600000`
- `OVERVIEW_MAX_CHARS=2000`
- `TEMP_MEDIA_TTL_HOURS=24`
- `TEMP_MEDIA_MAX_MB=200`
- `INTERNAL_BRIDGE_PORT=39173` (localhost-only internal bridge between `core/` and the local WA MCP server)
- `LOG_LEVEL=info`

### 5. `overview.template.md`
Create a concise Markdown template (strictly under 1,000 characters) with clearly separated sections:
- `## Deterministic Runtime Facts` (Baileys version, active `sandbox/` folders, last 5 git commits — auto-populated by script)
- `## Active Owner Context & Pending Tasks` (updated ONLY by the Supervisor `agy` compactor, max 2,000 chars total for the entire file)
- `## Known WhatsApp / Baileys Notes` (brief factual notes on recent patches or connection quirks)

### 6. Skeleton Directories
Create empty folders with `.gitkeep` files inside:
- `auth_info/.gitkeep`
- `sandbox/.gitkeep`
- `temp/media/.gitkeep`
- `logs/.gitkeep`
- `core/.gitkeep`
- `whatsapp/.gitkeep`

## Verification & Stop Condition
1. Verify all Stage 1 files exist and `package.json` is valid JSON.
2. Run `npm install` (or tell me explicitly if offline/blocked).
3. Summarize the created files in a short checklist and **STOP** to wait for Stage 2 instructions.