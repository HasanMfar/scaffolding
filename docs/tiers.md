# Capability Tiers, Escalation & Parallel Execution Guide

## Tier Definitions & Authority

### Tier 1 — Architect & Planner (Frontier Reasoning Model)
- **Owns:** `PLAN.md`, `DECISIONS.md`, task decomposition in `tasks.json`, interface contracts, invariants, locked acceptance tests, high-risk path approvals, and resolving escalations.
- **Forbidden:** Bulk unrelated edits without a written plan and bounded tasks.

### Tier 2 — Builder / Implementer (Fast IDE or CLI Coding Agent)
- **Owns:** Implementing ONE claimed task at a time strictly within `allowed_files`, writing unit tests, and applying localized fixes.
- **Forbidden:**
  - Editing files outside `allowed_files` or inside `out_of_bounds`.
  - Unapproved changes to public APIs, database schemas, or shared architecture.
  - Editing high-risk paths (`auth`, `migrations`, `crypto`, `prod` config) without T1 or human sign-off.
  - Deleting/reordering `tasks.json` entries or editing `tasks.json`/`HISTORY.md` directly on feature branches.
- **On Ambiguity:** Stop and log an explicit assumption via `harness task note <task-id> --kind assumption --message "..."` or escalate to Tier 1.

### Tier 3 — Skeptical Verifier & Janitor (Fresh Session, Independent Model Family + Deterministic Scripts)
- **Owns:** Running deterministic verification (`harness verify <task-id>`), auditing the raw `git diff` and test logs in `.harness/packets/<task-id>.md` against acceptance criteria and invariants, and issuing a `pass` or `fail` verdict via `harness audit`.
- **Forbidden:** Trusting builder self-summaries, weakening/skipping tests, or silently inventing new features.

## Retry Loop Circuit Breaker
- `harness verify <task-id>` tracks failed verification attempts per task.
- At `maxRetries` (default 3; configurable 2–3 in `.harness/config.json`), the circuit breaker:
  1. Saves raw deterministic failure logs to `.harness/logs/<task-id>-attempt-<N>.log`.
  2. Auto-stashes/reverts dirty implementation changes back to `HEAD` (`git stash push -u`).
  3. Emits a conflict-free `blocked` event escalating the task to `T1`.

## Parallel Multi-IDE / Multi-Worktree Workflow
1. Create an isolated worktree per concurrent task: `harness worktree add T-001`.
2. Open that worktree folder in any IDE/agent (Cursor, Claude Code, Windsurf, Antigravity, Codex CLI).
3. Claim the task with your tool metadata:
   `harness task claim T-001 --agent cursor --ide cursor --model claude-sonnet-4`
4. Worktree receives a deterministic slot and port offsets in `.env.worktree` and `.harness.worktree.json`, plus copied files from `.worktreeinclude`.
5. After Tier 3 passes (`harness audit T-001 --verdict pass ...`), commit atomically, merge to `main`, and run `harness sync-state`.
