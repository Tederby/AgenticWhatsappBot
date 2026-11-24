# Antigravity CLI (`agy`), MCP Integration & Tool Specification

> **Status:** Stage 3 Specification Reference  
> **Applicability:** `core/wa-mcp-server.js`, `.agents/`, `core/agy-runner.js`, `core/compactor.js`

---

## 1. `agy-cli` Headless Execution Model

`AgenticWhatsappBot` utilizes Google Antigravity CLI (`agy`) as its agent runtime. The system distinguishes two execution profiles:

### 1.1 Worker `agy` (Interactive Session)
- **Invocation Command:**
  ```bash
  agy -p "<prompt_payload>" -r <session_id>
  ```
- **Lifecycle:**
  - Carries conversational context across multiple turns for an active conversation thread using `-r <session_id>`.
  - Has access to the local WhatsApp MCP server (`whatsapp/*`), sandbox filesystem manipulation, and controlled meta-coding in `whatsapp/`.
  - Terminated and purged after reaching `MAX_SESSION_TURNS` (default: 10 turns) or when idle for `IDLE_PURGE_MS` (default: 10 minutes) to eliminate context rot and injection artifacts.

### 1.2 Supervisor `agy` (Maintenance & Compaction)
- **Invocation Command:**
  ```bash
  agy -p "<compaction_prompt>"
  ```
- **Lifecycle:**
  - Fresh, ephemeral, 1-shot process (never reuses a session ID).
  - Spawned strictly when Worker state is `IDLE` (under the orchestrator's anti-race lock).
  - Summarizes recent conversation history, updates `overview.md` strictly within `OVERVIEW_MAX_CHARS` (2,000 chars), and audits `whatsapp/` syntax.

### 1.3 Authentication & Headless Environment
- **Direct CLI Authentication:** In production Linux container deployments, `agy` runs natively using existing CLI credentials or environment tokens configured on the host/container without requiring a hardcoded consumer login.
- **Direct CLI Authentication:** The system relies directly on existing `agy-cli` authenticated profiles without requiring `GEMINI_API_KEY`.
- **Local Development Note (Windows):** If `agy` is not installed on the local Windows workstation, core files and the MCP server (`core/wa-mcp-server.js`) can still be verified with `npm run check`. Full agent execution is tested in the target Linux container.

---

## 2. Antigravity Customization Conventions

Antigravity uses structured filesystem discovery to load instructions, guardrails, and tools:

### 2.1 Rules (`.agents/rules/*.md`)
- **Structure:** Flat directory inside `.agents/rules/` (**no subdirectories**).
- **Frontmatter:** Strict YAML frontmatter with snake_case keys:
  - `trigger: always_on` — Injected into every prompt turn.
  - `trigger: glob` with `globs: "<pattern>"` — Injected when files matching the pattern are accessed or edited (patterns starting with `*` must be enclosed in quotes).
  - `trigger: model_decision` — Evaluated and loaded dynamically by the model when relevant.

### 2.2 Skills (`.agents/skills/<skill-name>/SKILL.md`)
- **Structure:** Each skill resides in its own subfolder containing a `SKILL.md`.
- **Frontmatter:** Strict YAML frontmatter with `name` (lowercase hyphenated) and `description` (third-person phrase detailing exact activation criteria).

---

## 3. Headless Permissions & The MCP Soft-Deny Gotcha

### 3.1 The Headless Soft-Deny Problem
When `agy` runs in headless non-interactive mode (`-p`), it cannot present interactive terminal confirmation prompts to a human operator. In Antigravity's permission model:
- Any tool, shell command, or MCP action categorized under `Ask` mode will **automatically fail with a soft-deny**.
- By default, third-party and local MCP tools start in `Ask` mode unless explicitly whitelisted.

### 3.2 Mitigation via Permissions Configuration
To ensure unattended 24/7 reliability, all authorized capabilities must be explicitly whitelisted in `permissions.allow`, while safety invariants are enforced via `permissions.deny`:

```
+-------------------------------------------------------------------------+
| permissions.allow (Explicit Whitelist)                                  |
|  - mcp(whatsapp/wa_status)                                              |
|  - mcp(whatsapp/wa_send_message)                                        |
|  - mcp(whatsapp/wa_send_media)                                          |
|  - mcp(whatsapp/wa_read_logs)                                           |
|  - mcp(whatsapp/wa_get_media)                                           |
|  - file reads: workspace-wide                                           |
|  - file writes: whatsapp/**, sandbox/**                                 |
|  - safe shell: node --check *, git status, git diff, git log, git add   |
+-------------------------------------------------------------------------+
                                    |
                                    v
+-------------------------------------------------------------------------+
| permissions.deny (Strict Blacklist)                                     |
|  - file writes: core/**, auth_info/**, .env*, docs/**, AGENTS.md        |
|  - file reads: .env*, auth_info/**                                      |
|  - destructive shell: rm -rf *, git push --force, git clean -fdx       |
+-------------------------------------------------------------------------+
```

### 3.3 Linux Container MCP Configuration Note
`agy` discovers MCP servers through `.agents/mcp_config.json`. Depending on the Antigravity CLI version installed in the Linux container, global configurations may also be resolved from `~/.gemini/config/mcp_config.json`. The container provisioning routine should symlink or copy `.agents/mcp_config.json` to `~/.gemini/config/mcp_config.json` if required.

---

## 4. WhatsApp MCP Server Tool Specifications (`core/wa-mcp-server.js`)

The WhatsApp MCP server runs over stdio and translates agent tool invocations into HTTP requests sent to the orchestrator's localhost bridge (`http://127.0.0.1:${INTERNAL_BRIDGE_PORT}`).

### 4.1 `wa_status`
- **Description:** Checks socket connectivity, bot status, and connection mode.
- **Parameters:** None.
- **Bridge Endpoint:** `GET /status`
- **Response Format:**
  ```json
  {
    "status": "connected",
    "botMode": "self",
    "ownerJid": "628xxxxxxxxxx@s.whatsapp.net",
    "botJid": "628xxxxxxxxxx@s.whatsapp.net",
    "uptimeSeconds": 1420
  }
  ```

### 4.2 `wa_send_message`
- **Description:** Sends a text message or reply quote to a WhatsApp recipient.
- **Parameters (`zod` schema):**
  - `to`: `z.string()` (Recipient JID)
  - `text`: `z.string().min(1)` (Text body)
  - `quoteMessageId`: `z.string().optional()` (Message ID to quote in reply)
- **Bridge Endpoint:** `POST /send-message`

### 4.3 `wa_send_media`
- **Description:** Sends an image, document, video, or audio file from allowed paths.
- **Parameters (`zod` schema):**
  - `to`: `z.string()` (Recipient JID)
  - `filePath`: `z.string()` (Local filesystem path)
  - `caption`: `z.string().optional()` (Text caption)
- **Path Boundary Validation:**  
  `filePath` MUST resolve strictly inside `sandbox/` OR `temp/media/`. Any attempt to send files from `auth_info/`, `.env`, `core/`, or root directory is rejected with an authorization error.
- **Bridge Endpoint:** `POST /send-media`

### 4.4 `wa_read_logs`
- **Description:** Safely reads historical chat logs from disk.
- **Parameters (`zod` schema):**
  - `chatJid`: `z.string().optional()` (Target conversation JID filter)
  - `limit`: `z.number().int().min(1).max(50).default(20)` (Number of messages to retrieve)
- **Execution Mechanism:** Safely reads JSONL entries from `logs/`, parsing records in reverse chronological order up to the specified `limit`.

### 4.5 `wa_get_media`
- **Description:** Lists or queries metadata for downloaded incoming media in `temp/media/`.
- **Parameters (`zod` schema):**
  - `mediaId`: `z.string().optional()` (Specific media UUID)
  - `limit`: `z.number().int().min(1).max(20).default(10)`
- **Execution Mechanism:** Reads `temp/media/index.jsonl` (or scans `temp/media/` folder), returning verified local file paths, file sizes, and MIME types.

---

## 5. Git & Remote Push Policy

When Worker `agy` performs controlled meta-coding on `whatsapp/`:
1. **Branch Isolation:** Changes must never be committed directly to `main` or `master`. The agent must branch from current HEAD into `agent/<topic>` (e.g., `agent/fix-baileys-retry`).
2. **Selective Staging:** Blind `git add -A` or `git add .` is strictly forbidden. The agent must stage only specific modified files in `whatsapp/`.
3. **Conventional Commits:** Commit messages must follow conventional commit formatting (e.g., `fix(whatsapp): update socket reconnection backoff`).
4. **Push Policy:**
   - Worker `agy` is permitted to push `agent/*` branches to the remote repository.
   - Pushing to `main` or `master` is **STRICTLY FORBIDDEN** unless the authenticated owner explicitly issues an instruction via WhatsApp to push or merge to `main`.
