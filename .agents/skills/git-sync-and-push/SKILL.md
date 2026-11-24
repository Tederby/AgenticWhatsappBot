---
name: git-sync-and-push
description: Safely stages, commits, and pushes repository branches following conventional commits without leaking credentials or forcing updates.
---
# Git Sync and Push Skill

Use this skill when preparing, committing, or pushing code modifications to the remote repository.

## Operational Workflow

1. **Verify Active Branch:**
   - Check current branch using `git branch --show-current`.
   - If on `main` or `master`, verify that the owner has explicitly instructed a direct push to `main`. Otherwise, ensure work is situated on an `agent/*` branch.

2. **Inspect Working Tree & Guardrails:**
   - Run `git status` to verify modified files.
   - Verify that NO untracked secrets, `.env`, `auth_info/`, `overview.md`, `temp/`, or `sandbox/` files are queued for staging.

3. **Selective Staging & Commit:**
   - Stage target files explicitly:
     ```bash
     git add <allowed-file-path>
     ```
   - Validate staged diff:
     ```bash
     git diff --cached
     ```
   - Commit using Conventional Commits format (`fix:`, `feat:`, `refactor:`, `docs:`):
     ```bash
     git commit -m "<type>(<scope>): <summary>"
     ```

4. **Push & Notification:**
   - Push to remote branch without `--force`:
     ```bash
     git push origin <branch-name>
     ```
   - Notify the owner via `wa_send_message` with the branch name and commit hash.
