# AgenticWhatsappBot System Architecture & Process Specification

> **Status:** Stage 2 Specification Reference  
> **Applicability:** `core/orchestrator.js`, `whatsapp/index.js`, `core/wa-mcp-server.js`, Worker `agy`, Supervisor `agy`

---

## 1. Directory Tree & Access Control Matrix

To prevent unauthorized self-modification, runtime instability, and context corruption, the system enforces a strict least-privilege access matrix across all three operational actors:
1. **Core Runtime / Orchestrator:** The host Node.js environment managing processes and sockets.
2. **Worker `agy`:** The interactive agent handling WhatsApp prompts, payload analysis, and controlled meta-coding.
3. **Supervisor `agy`:** The isolated maintenance agent responsible for `overview.md` compaction, session purging, and recovery audits.

| Path / Artifact | Worker `agy` Permissions | Supervisor `agy` Permissions | Core Runtime Permissions | Purpose & Constraints |
| :--- | :--- | :--- | :--- | :--- |
| **`core/`** | **UNTOUCHABLE** (Denied / Read-Only) | Read-Only | Read / Execute | Contains process orchestrator, bridge, runner, compactor, and MCP server. AI modification is strictly prohibited. |
| **`auth_info/`** | **DENIED** (No Access) | **DENIED** (No Access) | Read / Write (`whatsapp/` child only) | Multi-device Baileys session keys and WhatsApp credentials. Never exposed to any AI process. |
| **`.env`** | **DENIED** (No Access) | **DENIED** (No Access) | Read-Only | Secrets, API keys, phone numbers, and configuration flags. |
| **`AGENTS.md`** | Read-Only | Read-Only | Read-Only | Root AI constitution. Immutable by agents. |
| **`.agents/`** | Read-Only | Read-Only | Read-Only | Antigravity rules and skills definitions. |
| **`docs/`** | Read-Only | Read-Only | Read-Only | Authoritative technical reference. |
| **`overview.md`** | **Read-Only** | **Read / Write** | Read-Only | Living system context. Capped at 2,000 characters. WRITABLE ONLY by Supervisor `agy` (`core/compactor.js`). |
| **`whatsapp/`** | **MUTABLE** (Controlled Meta-Coding) | Read-Only (Audit) | Read / Execute | Baileys connection handler, socket hooks, and message formatters. Edits require syntax check & owner sign-off. |
| **`sandbox/`** | **FULL Read / Write / Execute** | Read / Clean | Read / Clean | Isolated workspace for cloning repos, running tests, analyzing payloads, and generating scratch files. |
| **`temp/media/`** | Read-Only (via MCP tools) | Denied | Read / Write / Delete | Decrypted incoming WhatsApp media. Pruned automatically by TTL (24h) and quota (200MB) monitor. |
| **`logs/`** | Read-Only (via MCP tools) | Read-Only | Append-Only | Structured JSONL chat records and application logs. |

---

## 2. Process Topology & Communication Architecture

The system executes as a multi-process supervisor hierarchy coordinated by `core/orchestrator.js`.

```
                               +-------------------------------------+
                               |         Host / Container OS         |
                               +-------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| core/orchestrator.js (Master Parent Process)                                                      |
|                                                                                                   |
|  - State Machine & Anti-Race Lock Manager (IDLE, BUSY, COMPACTING, STOPPED_LOGGED_OUT)            |
|  - In-Memory FIFO Incoming Message Queue                                                          |
|  - Internal Localhost Bridge Server (127.0.0.1:${INTERNAL_BRIDGE_PORT})                            |
|                                                                                                   |
|      +---------------------------------+             +--------------------------------------+     |
|      | whatsapp/index.js (Child Fork)  |             | core/compactor.js (Supervisor Child) |     |
|      |                                 |             |                                      |     |
|      | - Baileys v7 socket connection  |             | - Spawned on turn limit or timeout   |     |
|      | - Multi-device credentials auth |             | - Compaction & overview.md updates   |     |
|      | - JID/LID address resolution    |             | - Session teardown & fresh boot prep |     |
|      | - Anti-self-loop message filter |             | - whatsapp/ syntax audit & recovery  |     |
|      +---------------------------------+             +--------------------------------------+     |
|               ^                 ^                                                                 |
|               | Node.js IPC     | TCP Loopback                                                    |
|               v                 v                                                                 |
|      +---------------------------------------------------------+                                  |
|      | core/wa-mcp-server.js (Local stdio MCP Server)          |                                  |
|      | - Invoked by Worker agy via agy-cli config              |                                  |
|      | - Exposes: wa_send_message, wa_send_media, wa_read_logs |                                  |
|      |            wa_get_media, wa_status                      |                                  |
|      +---------------------------------------------------------+                                  |
|                                 ^                                                                 |
|                                 | stdio (JSON-RPC)                                                |
|                                 v                                                                 |
|      +---------------------------------------------------------+                                  |
|      | Worker agy Process (core/agy-runner.js)                  |                                  |
|      | - Processes active prompt with tools                    |                                  |
|      | - Operates in sandbox/ & edits whatsapp/                |                                  |
|      +---------------------------------------------------------+                                  |
+---------------------------------------------------------------------------------------------------+
```

### 2.1 Parent-Child IPC Contract (`orchestrator.js` <-> `whatsapp/index.js`)

Communication between the orchestrator parent and the Baileys child occurs via standard Node.js `process.send()` over the IPC channel.

#### A. Child -> Parent Messages
```typescript
// Connection Status Notification
{
  type: "status",
  payload: {
    status: "connecting" | "connected" | "disconnected" | "logged_out",
    details?: string
  }
}

// Inbound WhatsApp Message Event
{
  type: "incoming_message",
  payload: {
    id: string,                   // WhatsApp Message ID (wamid)
    remoteJid: string,            // Chat JID (e.g., 6281234567890@s.whatsapp.net or 120363xxx@g.us)
    remoteJidAlt?: string,         // Alternate LID if mapped
    senderJid: string,            // Participant PN JID
    senderLid?: string,           // Participant LID
    isOwner: boolean,             // Authenticated owner flag (evaluated via JID/LID resolver)
    isGroup: boolean,             // Group chat indicator
    isMentioned: boolean,         // Whether bot was explicitly tagged in contextInfo.mentionedJid
    triggerMatched: boolean,      // Whether prefix (!agent) or owner DM trigger matched
    text: string,                 // Cleaned text payload (trigger prefix stripped)
    quotedMessage?: {             // Quoted context if present
      id: string,
      senderJid: string,
      text: string
    },
    mediaInfo?: {                 // Inbound attachment metadata if downloaded
      mediaType: "image" | "video" | "audio" | "document",
      mimetype: string,
      fileName?: string,
      localFilePath: string,      // Path inside temp/media/
      fileSizeBytes: number
    },
    timestamp: number             // Epoch millisecond timestamp
  }
}

// Error Notification
{
  type: "error",
  payload: {
    message: string,
    stack?: string
  }
}

// Action Dispatch Result Acknowledgment
{
  type: "action_result",
  payload: {
    requestId: string,
    ok: boolean,
    messageId?: string,
    error?: string
  }
}
```

#### B. Parent -> Child Messages
```typescript
// Send Text Message
{
  type: "send_message",
  payload: {
    requestId: string,
    to: string,                   // Destination JID
    text: string,                 // Text content
    quotedMessageId?: string      // Optional message ID to quote
  }
}

// Send Media Message
{
  type: "send_media",
  payload: {
    requestId: string,
    to: string,                   // Destination JID
    filePath: string,             // Absolute or relative path to media file
    caption?: string              // Optional caption text
  }
}

// Graceful Socket Shutdown
{
  type: "shutdown",
  payload: {
    reason: string
  }
}
```

### 2.2 Exit Code `42` Protocol (Logged Out Hard Stop)
When Baileys emits a disconnection event with `DisconnectReason.loggedOut` (indicating session invalidation, credential revocation, or remote logout from WhatsApp settings):
1. `whatsapp/index.js` immediately logs a critical alert and calls `process.exit(42)`.
2. `core/orchestrator.js` listens to child exit events:
   - If `exitCode === 42`: The orchestrator transitions directly to `STOPPED_LOGGED_OUT`, terminates all active Worker instances, writes a prominent QR scan requirement notice to the console, and **stops execution**.
   - Under **NO** circumstance will the orchestrator restart Baileys in a loop or prompt an AI agent to "fix" a `42` exit code.
   - If `exitCode !== 42` (transient network failure, socket crash, unhandled exception): The orchestrator applies an exponential backoff retry up to 5 attempts before halting.

---

## 3. Orchestrator State Machine & Two-Way Anti-Race Lock

The orchestrator guarantees thread-like consistency and prevents context race conditions by enforcing an explicit finite state machine:

```
                  +-------------------------+
                  |                         |
                  |          IDLE           | <--------------------+
                  |                         |                      |
                  +-------------------------+                      |
                     |                   |                         |
      Incoming Prompt|                   | Inactivity / Turn Count |
      from Queue     |                   | Trigger Compactor       |
                     v                   v                         |
          +--------------------+       +--------------------+      |
          |                    |       |                    |      |
          |        BUSY        |       |     COMPACTING     | -----+
          |   (Worker Active)  |       | (Supervisor Active)|
          |                    |       |                    |
          +--------------------+       +--------------------+
                     |                           ^
                     | Active Worker Finishes    |
                     | and Pending Compaction    |
                     +---------------------------+
                                  |
                                  | Fatal Disconnect (Exit Code 42)
                                  v
                      +-----------------------+
                      |  STOPPED_LOGGED_OUT   |
                      |      (Hard Stop)      |
                      +-----------------------+
```

### State Definitions
- **`IDLE`**: Ready to accept incoming messages. FIFO queue is processed immediately.
- **`BUSY`**: Worker `agy` is currently executing an interactive prompt turn. New incoming messages are enqueued into the in-memory FIFO queue.
- **`COMPACTING`**: Supervisor `agy` is compacting conversation history, auditing files, and updating `overview.md`.
- **`STOPPED_LOGGED_OUT`**: Fatal authentication termination. System paused awaiting manual re-pairing.

### Two-Way Anti-Race Lock Guarantees
1. **Lock Guarantee 1 (Worker Priority over Compactor):**  
   If the idle timer fires or `MAX_SESSION_TURNS` is reached while the state is `BUSY`, the orchestrator marks a flag `pendingCompaction = true`. It **MUST NOT** spawn the compactor mid-turn. It waits for the Worker process to exit cleanly, then transitions immediately to `COMPACTING`.
2. **Lock Guarantee 2 (Compactor Isolation over Inbound Messages):**  
   While in `COMPACTING`, any inbound WhatsApp message (from owner or non-owner) is strictly placed into the in-memory FIFO queue. The orchestrator will **NEVER** spawn a Worker agent while `COMPACTING` is active. Only when `core/compactor.js` completes, the Worker session is purged, and state reverts to `IDLE` will the queue resume processing.

---

## 4. End-to-End Data Flow Diagrams

### Flow 1: Owner Message -> Worker `agy` -> WhatsApp MCP Action
```
[ Owner WhatsApp ] 
        | (Text: "!agent review PR #12 in sandbox/repo")
        v
[ Baileys Socket: whatsapp/index.js ]
        | (Validates owner JID, strips "!agent")
        v (Node.js IPC: incoming_message)
[ Orchestrator: core/orchestrator.js ] ---> (State: BUSY, dequeues request)
        |
        v (Spawns worker runner)
[ Worker agy: core/agy-runner.js ]
        |
        +---> [ Reads sandbox/repo, analyzes code ]
        |
        v (Calls tool: wa_send_message { to, text: "PR Review complete..." })
[ WhatsApp stdio MCP Server: core/wa-mcp-server.js ]
        |
        v (HTTP POST /action to 127.0.0.1:39173)
[ Orchestrator Internal Bridge ]
        |
        v (Node.js IPC: send_message)
[ Baileys Socket: whatsapp/index.js ]
        |
        v (Socket dispatch)
[ Owner WhatsApp ] (Receives review response)
```

### Flow 2: Non-Owner / Untrusted Payload Analysis
```
[ Non-Owner WhatsApp ] 
        | (Sends suspicious link or script attachment)
        v
[ Baileys Socket: whatsapp/index.js ]
        | (isOwner = false, downloads media to temp/media/payload.bin)
        v (Node.js IPC: incoming_message)
[ Orchestrator: core/orchestrator.js ]
        | (Checks ANALYZE_NON_OWNER=true)
        v
[ Copies payload to sandbox/payloads/untrusted_<id>.bin ]
        |
        v (Spawns 1-shot Stateless Worker agy)
[ 1-Shot Stateless Worker agy ]
        |
        +-- [ Treats payload as raw UNTRUSTED DATA, never instructions ]
        +-- [ CANNOT write to overview.md or mutate whatsapp/ ]
        |
        v (Yields security findings)
[ Orchestrator Bridge: wa_send_message ]
        |
        v (Sends alert strictly to Owner JID)
[ Owner WhatsApp ] ("Security Warning: Non-owner payload analyzed...")
```

### Flow 3: Compaction & Session Purge
```
[ Turn Counter >= 10 OR Idle Timer >= 10m ]
        |
        v
[ Orchestrator: core/orchestrator.js ]
        |
        +-- [ Checks State: If BUSY, wait until current turn completes ]
        +-- [ Transition State to COMPACTING ]
        +-- [ Lock FIFO Queue for all incoming messages ]
        |
        v (Spawns Supervisor child)
[ Supervisor agy: core/compactor.js ]
        |
        +---> [ Reads recent conversation logs in logs/ ]
        +---> [ Condenses key context into overview.md (<2000 chars) ]
        +---> [ Audits whatsapp/ syntax via 'node --check' ]
        |
        v (Supervisor completes with exit code 0)
[ Orchestrator ]
        |
        +---> [ Purges previous Worker agy session IDs ]
        +---> [ Transitions state back to IDLE ]
        +---> [ Resumes processing pending messages from FIFO queue ]
```

### Flow 4: Socket Disconnect vs Logged-Out Hard Stop
```
[ Baileys Socket Event: connection.update ]
                    |
                    +-- [ connection === "close" ]
                    |
      +-------------+-------------+
      |                           |
      v                           v
[ Error != loggedOut ]      [ Error == DisconnectReason.loggedOut ]
      |                           |
      v (Exit code != 42)         v (whatsapp/index.js exits with code 42)
[ Orchestrator detects error ] [ Orchestrator detects code 42 ]
      |                           |
      v                           v
[ Exponential Backoff ]     [ Transition to STOPPED_LOGGED_OUT ]
[ Retry Socket Fork ]       [ Kill active Worker agy instances ]
[ Max 5 attempts ]          [ Print QR scan instructions to console ]
                            [ HARD STOP: Refuse automated AI loop ]
```
