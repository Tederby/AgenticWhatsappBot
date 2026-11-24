# Master Orchestrator, Supervisor Compactor & Linux Deployment Runbook

> **Status:** Stage 5 Specification Reference  
> **Target Module:** `core/` (Untouchable by Worker `agy`)

---

## 1. Core Module Architecture

The `core/` directory contains the supervisory and infrastructure layer that coordinates the agentic WhatsApp bot:

```
+-------------------------------------------------------------------------------+
| core/orchestrator.js (Master Process)                                         |
|  - Manages State Machine (IDLE, BUSY, COMPACTING, STOPPED_LOGGED_OUT)         |
|  - Enforces Two-Way Anti-Race Locking                                         |
|  - Binds Loopback-Only HTTP Bridge (127.0.0.1:39173)                          |
|  - Watches Baileys Child Process (exit code 42 protocol & crash backoff)      |
|  - Coordinates Worker agy and Supervisor agy Compactor                        |
+-------------------------------------------------------------------------------+
        |                                       |
        v child_process.fork()                  v child_process.spawn()
+-------------------------------+       +-------------------------------+
| whatsapp/index.js             |       | core/agy-runner.js            |
| - Baileys v7 socket           |       | - Abortable Worker agy runner |
| - auth_info/ state            |       | - Handles session continuation|
| - JID/LID resolver            |       | - Injects security banners    |
| - Inbound media / chat logs   |       +-------------------------------+
+-------------------------------+                       |
        ^                                               v child_process.fork()
        |                                       +-------------------------------+
        +-- (IPC commands: send_message/media)  | core/compactor.js             |
                                                | - Supervisor compaction       |
                                                | - Enforces <2000 chars cap    |
                                                | - Emergency rollback on crash |
                                                +-------------------------------+
```

### Component Roles
- **`core/config.js`**: Centralized, validated environment configuration with normalized JID arrays, timing thresholds, and absolute path constants.
- **`core/wa-mcp-server.js`**: Stdio Model Context Protocol server exposing `wa_status`, `wa_send_message`, `wa_send_media`, `wa_read_logs`, and `wa_get_media` to `agy-cli`.
- **`core/agy-runner.js`**: Wrapper around `child_process.spawn` for Worker `agy` invocations, supporting `AbortSignal`, execution timeouts, and prompt construction.
- **`core/compactor.js`**: Dedicated Supervisor process that summarizes conversation history, updates `overview.md`, and handles crash rollbacks.
- **`core/orchestrator.js`**: Master supervisor managing state machines, process lifecycles, and internal IPC bridges.

---

## 2. Built-In Owner Control Commands

To provide instant operational management without invoking LLM reasoning, the orchestrator intercepts four built-in commands when sent by an authenticated owner (`isOwner: true`):

| Command | Action Performed | Response Received |
| :--- | :--- | :--- |
| **`!status`** | Returns live telemetry: socket state, bot mode, orchestrator state, session turn count, queue length, and uptime. | Immediate text message sent directly via WhatsApp. |
| **`!restart-wa`** | Sends a clean `shutdown` command to `whatsapp/index.js` and immediately re-forks a fresh Baileys process. | System notification confirming socket restart. |
| **`!purge`** | Flags `pendingCompaction = true` and triggers a Supervisor compaction + Worker session reset as soon as current operations finish. | Confirmation that session purge and compaction are underway. |
| **`!abort`** | Triggers `AbortController.abort()` on any currently active Worker `agy` run, killing the process immediately. | System alert confirming process termination. |

---

## 3. Two-Way Anti-Race Locking & Session Lifecycle

The orchestrator enforces two deterministic locking invariants:

1. **Lock Invariant 1 (Worker Priority):**  
   If the idle timeout fires (`IDLE_PURGE_MS`) or `MAX_SESSION_TURNS` is exceeded while the state is `BUSY`, the orchestrator flags `pendingCompaction = true`. It **never** interrupts an active turn. It waits for the Worker process to finish, transitions to `COMPACTING`, and spawns `core/compactor.js`.
2. **Lock Invariant 2 (Compactor Isolation):**  
   While in `COMPACTING`, all newly arriving messages (from owners or non-owners) are queued in the in-memory FIFO queue. The orchestrator will **never** spawn a Worker agent while `COMPACTING` is active. Once the compactor writes `overview.md` atomically and exits, Worker session memory is cleared (`turnCount = 0`, `sessionId = null`), state returns to `IDLE`, and the queue resumes.

---

## 4. Linux Container Deployment & Operations Runbook

This section details how to deploy and run `AgenticWhatsappBot` inside an existing Linux container provisioned on a host workstation (without nested Docker).

### 4.1 Container Prerequisites
Ensure the Linux container has the required runtimes installed:
```bash
# Verify Node.js >= 20
node -v

# Verify Git
git --version

# Verify Antigravity CLI (agy) is available
agy --version
```

### 4.2 Code Checkout & Dependency Installation
```bash
# Clone or pull repository
git clone <repository-url> /opt/AgenticWhatsappBot
cd /opt/AgenticWhatsappBot

# Install production dependencies
npm install

# Validate all files
npm run check
```

### 4.3 Environment Configuration (`.env`)
Create `.env` based on `.env.example`:
```bash
cp .env.example .env
nano .env
```
Key configuration values:
```env
BOT_MODE=self
OWNER_JIDS=628xxxxxxxxxx@s.whatsapp.net
TRIGGER_PREFIX=!agent
ALLOW_MENTION_TRIGGER=true
ALLOW_OWNER_DM_DIRECT=true
AGY_BIN=agy
INTERNAL_BRIDGE_PORT=39173
```

### 4.4 Antigravity MCP Setup in Container
Ensure the Antigravity CLI discovers the WhatsApp MCP server:
```bash
# If your container agy installation reads from ~/.gemini/config/mcp_config.json:
mkdir -p ~/.gemini/config
cp .agents/mcp_config.json ~/.gemini/config/mcp_config.json
```

### 4.5 First-Time WhatsApp Pairing Code Authentication
Before launching the automated orchestrator service, run the Baileys client standalone once with `PAIRING_PHONE_NUMBER` configured in `.env` to receive a pairing code:
```bash
# Run standalone pairing mode
node whatsapp/index.js
```
1. Enter the formatted Pairing Code in your WhatsApp mobile app (**Linked Devices > Link a Device > Link with phone number**).
2. Wait until the console logs: `[whatsapp/index] Socket connected successfully`.
3. Press `Ctrl + C` to stop the standalone process. Session credentials are now saved in `auth_info/`.

### 4.6 Production 24/7 Execution via PM2
Run the orchestrator using a process manager.  
> **CRITICAL NOTE ON EXIT CODE 42:**  
> Use `--no-autorestart` or a wrapper script so that if WhatsApp credentials are revoked (Exit Code `42`), PM2 does not enter an infinite restart loop!

```bash
# Install PM2 globally if not present
npm install -g pm2

# Start orchestrator with PM2
pm2 start core/orchestrator.js --name agentic-wa-bot --no-autorestart

# Save PM2 process list
pm2 save
```

### 4.7 Maintenance & Recovery
- **Inspect Live Logs:** `pm2 logs agentic-wa-bot` or view `logs/messages.jsonl`.
- **Force Session Reset:** Send `!purge` to the bot on WhatsApp.
- **Re-Pairing if Logged Out:** If exit code 42 occurs, clear `auth_info/` contents (keeping `.gitkeep`), run `node whatsapp/index.js` to link via Pairing Code, then restart PM2.
