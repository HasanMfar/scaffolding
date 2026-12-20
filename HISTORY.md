# Work History (Append-Only)

> Concise log of completed tasks: date/commit, builder agent/IDE/model, Tier 3 auditor, files changed, verification run, and gotchas.
> Feature branches emit fragments to `.harness/history/<date>-<task-id>.md`; fold them here via `harness sync-state`.
> Archive finished milestones with `harness sync-state --archive <milestone>`.

<!-- history-entry: 2026-12-20-init.md -->
### 2026-12-20 | INIT — Harness Initialized
- **Commit:** `init`
- **Milestone:** M0
- **Builder:** tier=T1, agent=harness-cli, ide=cli, model=deterministic
- **Tier 3 Auditor:** n/a
- **Files Changed:** `AGENTS.md`, `PLAN.md`, `tasks.json`, `HISTORY.md`, `DECISIONS.md`, `.harness/config.json`
- **Verification:** `harness init` + `harness sync-rules --check`
- **Gotchas:** Use `harness worktree add` for parallel agents and `harness sync-state` after merging feature branches.
