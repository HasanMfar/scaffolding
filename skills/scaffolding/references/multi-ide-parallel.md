# Running Multiple Agents & IDEs in Parallel or Separate Sessions

## 1. Windows-Safe Multi-IDE Rule Sync (No Symlinks)
Edit ONLY `AGENTS.md` (strictly < 100 lines) and run:
```powershell
harness sync-rules
```
This deterministically writes regular files (compatible with `core.symlinks = false` on Windows):
- `CLAUDE.md` (Claude Code — imports `@AGENTS.md`)
- `.cursor/rules/harness.mdc` (Cursor — `alwaysApply: true`)
- `.windsurfrules` (Windsurf)
- `.github/copilot-instructions.md` (GitHub Copilot / VS Code)
- `GEMINI.md` (Gemini CLI / Antigravity)

Verify zero drift anytime with `harness sync-rules --check` (also enforced automatically by `harness verify` and pre-commit hooks).

## 2. Parallel Worktree Setup
Create separate isolated worktrees for concurrent agents (e.g., Cursor on `T-001`, Claude Code on `T-002`, Antigravity on `T-003`):
```powershell
harness worktree add T-001
harness worktree add T-002
harness worktree add T-003
```
Each worktree automatically:
- Checks the **Windows/WSL single-side guard** (prevents mixing Windows NTFS with WSL `/mnt/c` or `\\wsl$`).
- Copies local untracked config listed in `.worktreeinclude` (e.g. `.env`, `.env.local`).
- Assigns a deterministic slot & non-colliding ports in `.env.worktree` and `.harness.worktree.json` (`PORT=3100`, `3200`, `3300`, etc.).

## 3. Cross-Worktree Atomic Claims & Overlap Prevention
Every worktree shares `<git-common-dir>/harness/claims/` (untracked by Git).
- Agent A in Cursor runs:
  `harness task claim T-001 --agent cursor --ide cursor --model claude-sonnet-4`
- Agent B in Claude Code runs:
  `harness task claim T-002 --agent claude-code --ide cli --model claude-opus-4`
- If `T-002` shares ANY file or overlapping glob in `allowed_files` with `T-001`, the claim is **immediately blocked** with the conflicting task, agent, IDE, worktree, and path.
- Abandoned sessions expire automatically after `leaseTtlMinutes` (default 60m) and are reaped automatically, or can be released with `harness task unlock <id> --force`.
- Long tasks can renew their lease via `harness task heartbeat <id>`.

## 4. Zero-Conflict Merging
Feature branches write unique per-task fragments:
- `.harness/events/<task-id>-<timestamp>-<rand>.json`
- `.harness/history/<YYYY-MM-DD>-<task-id>.md`

Because two parallel branches never edit `tasks.json` or `HISTORY.md` directly, merging `agent/T-001` and `agent/T-002` into `main` produces **zero state merge conflicts**. After merging on `main`, run:
```powershell
harness sync-state
```
to deterministically fold all events and history fragments into `tasks.json` and `HISTORY.md`.
