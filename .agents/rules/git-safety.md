---
trigger: always_on
---
# Git Safety & Remote Push Guardrails

Adhere strictly to safe version control hygiene across all operations:

## 1. Prohibited Destructive Operations
- NEVER execute `git push --force` or `git push -f`.
- NEVER execute destructive `git reset --hard` or `git clean -fdx` on `main` or `master` branches.

## 2. Sensitive File Exclusions
- Never stage or commit sensitive or temporary assets:
  - `.env` and environment configurations
  - `auth_info/` credentials
  - `overview.md` (managed locally by supervisor)
  - `temp/` and downloaded media files
  - `logs/` chat and application logs
  - `sandbox/` cloned repositories or test artifacts
- Always verify staged contents using `git status` and `git diff --cached` before creating a commit.

## 3. Branching for Meta-Coding
- When modifying code in `whatsapp/`, create or switch to an isolated branch formatted as `agent/<short-topic>` (e.g., `agent/update-socket-reconnect`).
- Stage only explicitly modified target files; avoid indiscriminate commands such as `git add -A` or `git add .`.

## 4. Remote Push Invariants
- Autonomous pushes are permitted **only** for `agent/*` feature branches.
- Pushing directly to `main` or `master` is **STRICTLY PROHIBITED** unless the authenticated owner explicitly instructs a push to `main` via WhatsApp.
