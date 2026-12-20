# Architecture Decision Records (DECISIONS.md)

> Read this log before modifying non-obvious code so later agents do not undo intentional workarounds or constraints.

## ADR-001: Multi-Agent Coding Harness & Conflict-Free State (2026-12-20)
- **Status:** Accepted
- **Context:** Multiple agents across different IDEs (Claude Code, Cursor, Windsurf, Copilot, Antigravity/Gemini, CLI) may work in parallel across separate Git worktrees on Windows and POSIX systems.
- **Decision:**
  1. Keep `AGENTS.md` (<100 lines) as the canonical rule map and sync regular files (no symlinks, `core.symlinks = false`) via `harness sync-rules`.
  2. Store live cross-worktree task claims atomically in `<git-common-dir>/harness/claims/` with lease expiry and `allowed_files` overlap blocking.
  3. Emit per-task branch state updates to `.harness/events/` and `.harness/history/`, folding deterministically into `tasks.json` and `HISTORY.md` via `harness sync-state`.
  4. Gate `needs-review` behind `harness verify <task-id>` with a 2–3 attempt auto-stash circuit breaker and zero-context Tier 3 verification packets.
- **Consequences:** Eliminates merge conflicts on shared state files, works natively on Windows without WSL/symlinks, and prevents agent bloat/retry spirals.
