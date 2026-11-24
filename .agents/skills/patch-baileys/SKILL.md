---
name: patch-baileys
description: Guides controlled self-modification of the whatsapp/ Baileys socket integration on an isolated git branch with syntax validation and owner sign-off.
---
# Patch Baileys Skill

Use this skill when diagnosing or patching socket connection behaviors, reconnection logic, or message handling routines within `whatsapp/`.

## Operational Workflow

1. **Investigate Context & References:**
   - Inspect the recent error logs using `wa_read_logs` or reviewing `logs/`.
   - Consult `docs/04-WHATSAPP-BAILEYS.md` and `docs/02-ARCHITECTURE.md` to confirm socket invariants and IPC schemas.

2. **Branch Creation:**
   - Check out a new dedicated branch before making edits:
     ```bash
     git checkout -b agent/patch-<topic>
     ```

3. **Minimal Surgical Edit:**
   - Make precise modifications strictly within `whatsapp/`.
   - Maintain the JSON IPC contracts (`incoming_message`, `status`, `action_result`).
   - Respect Exit Code `42` for `DisconnectReason.loggedOut`.

4. **Syntax Verification:**
   - Validate every modified JavaScript file using Node syntax check:
     ```bash
     node --check whatsapp/<file>.js
     ```
   - If any errors exist, resolve them immediately before proceeding.

5. **Commit & Propose to Owner:**
   - Stage target files explicitly:
     ```bash
     git add whatsapp/<file>.js
     git commit -m "fix(whatsapp): <concise conventional message>"
     ```
   - Generate a concise diff summary.
   - Send the proposal to the owner via `wa_send_message` requesting explicit approval before deployment or service restart.
