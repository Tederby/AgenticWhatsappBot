---
trigger: glob
globs: "whatsapp/**"
---
# Baileys Socket Meta-Coding Guardrails

When modifying or refactoring socket and messaging integration in `whatsapp/`, follow these strict operational rules:

## 1. Runtime Compatibility
- Strictly target Node.js `>=20.0.0` using native ECMAScript Modules (`"type": "module"`).
- Use LF line endings and cross-platform path handling.

## 2. JID / LID Resolution
- Always account for Baileys v7 dual-identifier addressing (`@s.whatsapp.net` phone JIDs and `@lid` linked device IDs).
- Coordinate all sender and recipient lookups through the Stage 4 JID/LID resolver (`core/jid_resolver.js`) rather than performing naive string comparisons.

## 3. IPC Contract Adherence
- Maintain 100% compatibility with the parent orchestrator IPC protocol defined in `docs/02-ARCHITECTURE.md`.
- Ensure inbound message events emit `{ type: "incoming_message", payload: { ... } }` with all required metadata fields.
- Respond to parent requests (`send_message`, `send_media`, `shutdown`) with matching `{ type: "action_result", payload: { requestId, ok, ... } }` acknowledgments.

## 4. Fatal Logout Protocol (Exit Code 42)
- Never attempt an automated reconnect loop or QR re-request when encountering `DisconnectReason.loggedOut`.
- Emit `{ type: "status", payload: { status: "logged_out" } }` and terminate immediately with `process.exit(42)`.

## 5. Pre-Commit Syntax Verification
- Run `node --check <file>` on every modified JavaScript file in `whatsapp/` before committing.
- Do not commit changes that fail syntax validation.
