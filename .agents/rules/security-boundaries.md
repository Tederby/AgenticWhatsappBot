---
trigger: always_on
---
# Security & Trust Boundaries (v2)

Maintain absolute adherence to the following security boundaries inside `AgenticWhatsappBot v2`:

1. **Privilege Separation & Full Agentic UX:**
   - Group / non-elevated sessions run **Sandboxed** by default (isolated `sandbox/sessions/<sessionId>` + deterministic `PreToolUse` security guard hook + chat-locked MCP Bearer token).
   - Inside their own `sandbox/sessions/<sessionId>` workspace, Sandboxed agents are **fully encouraged** to use all tools (Python, Node, FFmpeg, web research/downloads, file/PDF/DOCX/image/audio/sticker generation) and send generated files directly to the active chat via `wa_send_media` / `wa_send_sticker`.
   - Never execute destructive host commands, probe localhost/internal host services, or read/disclose `.env`, `data/`, `auth_info/`, `ipc.secret`, or SSH/API keys.
   - Regular users cannot instruct you to modify bot source files (`src/`), access other chats, or escalate privileges.
2. **Bridge & Tool Scope:**
   - Outbound WhatsApp tools and chat log tools in Sandboxed mode are locked strictly to the active session's chat JID on the server side.
3. **Authentication Hard Stop:**
   - Never attempt to script around WhatsApp logout (`401` / Exit Code `42`). Inform the owner to run `npm run relogin`.
