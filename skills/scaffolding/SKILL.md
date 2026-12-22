---
name: scaffolding
description: Use when setting up or running Scaffolding (Multi-Agent Coding Harness) across T1/T2/T3 capability tiers, parallel Git worktrees, multiple IDEs/agents (Claude Code, Cursor, Windsurf, Copilot, Antigravity/Gemini, CLI), anti-slop verification gates, or cross-model skeptical auditing.
---

# Scaffolding — Multi-Agent Coding Harness

Standard operating playbook for running multiple coding agents/IDEs in parallel or across separate sessions using the `harness` CLI without merge conflicts, context rot, or AI slop.

## 1. Capability Tiers & Authority

| Tier | Role | Model Class | Authority & Hard Limits |
| :--- | :--- | :--- | :--- |
| **T1** | Architect & Planner | Frontier Reasoning | Writes `PLAN.md` specs, contracts, invariants, locked acceptance tests, ADRs (`DECISIONS.md`), and bounded tasks (`harness task add`). Approves high-risk paths. Resolves escalations. **No bulk edits without a written plan.** |
| **T2** | Builder / Implementer | Fast IDE / CLI Agent | Claims ONE task at a time (`harness task claim`), edits ONLY `allowed_files`, writes unit tests, runs `harness check-fast` and `harness verify <task-id>`. **Forbidden:** touching `out_of_bounds`, unapproved API/schema changes, high-risk paths without T1/human sign-off, or direct edits to `tasks.json`/`HISTORY.md` on feature branches. Pause & log ambiguity with `harness task note`. |
| **T3** | Skeptical Verifier & Janitor | Fresh Session, Different Model Family + Deterministic Scripts | Runs zero-token `harness verify <task-id>` first, then audits the raw `git diff` and test logs in `.harness/packets/<task-id>.md` against invariants & acceptance criteria. Issues `harness audit <task-id> --verdict pass\|fail`. **Never trust builder self-summaries; never invent features.** |

> **Single-Session Override Rule:** Default behavior strictly requires a fresh session per task and tier switch (with a different model family for T3). Only if the **user explicitly insists** on running everything in one session:
> 1. Warn the user about context degradation and weaker self-audit skepticism, and confirm they want to proceed.
> 2. Still run the full deterministic CLI gates (`harness task add` → `harness verify <id>` → `harness audit <id> --verdict pass --approved-by human:<name>`). Never silently skip `verify` or self-approve without user permission.

## 2. Standard Execution Loop

1. **Initialize a repository (once):**
   ```powershell
   harness init
   ```
   Creates lean `AGENTS.md` (<100 lines), `PLAN.md` (with 10–15 line Current State header), `tasks.json`, `HISTORY.md`, `DECISIONS.md`, `docs/`, `.worktreeinclude`, `.githooks/pre-commit`, and Windows-safe synced IDE rules (`CLAUDE.md`, `.cursor/rules/harness.mdc`, `.windsurfrules`, `.github/copilot-instructions.md`, `GEMINI.md` — no symlinks).

2. **Plan & Bound Tasks in Tier 1 (fresh session):**
   - Document interface contracts, invariants, and acceptance tests in `PLAN.md`.
   - Append bounded tasks (never delete or reorder `tasks.json`):
     ```powershell
     harness task add T-001 --title "Add rate limiter" --tier T2 --milestone M1 `
       --files "src/rate-limit.mjs,test/rate-limit.test.mjs" `
       --out-of-bounds "src/auth/**,db/migrations/**" `
       --tests "test/rate-limit.test.mjs" `
       --invariant "Burst requests over limit return 429 deterministically" `
       --criteria "Unit tests pass; diff <= 150 lines"
     ```
   - **Data / generated-asset tasks:** Always pass a custom `--diff-budget <N>` (e.g. `--diff-budget 2000`) when a task intentionally modifies generated files (`sprites.js`, `vocab.js`, `content_fa.json`, lockfiles, etc.) so `harness verify` does not fail on the default 150-line budget.
   - **Per-task checks & paired merges:** Pass `--check-cmd "..."` (repeatable) to run task-specific zero-token assertions inside `harness verify` before creating the T3 packet, and `--co-merge "T-001,..."` when two branches must be merged together into `main`.

3. **Isolate & Auto-Pick or Claim in Tier 2 (fresh session per task):**
   ```powershell
   # Recommended: atomically pick, claim, AND create the isolated worktree in one command
   harness task next --tier T2 --claim --worktree --agent cursor --ide cursor --model claude-sonnet-4
   cd ..\repo-T-001

   # Or create the worktree first, cd into it, then claim a specific ID:
   harness worktree add T-001
   cd ..\repo-T-001
   harness task claim T-001 --agent cursor --ide cursor --model claude-sonnet-4
   ```
   - **Do NOT claim a T2 task on `main` and then edit in a separate worktree** — `harness verify` enforces that the active claim matches the current worktree path. Use `--worktree` on `task next` so the claim locks onto the new worktree automatically.
   - `harness task next --tier <T1|T2|T3> --claim` automatically selects the next ready task (unclaimed, dependencies `done`, no overlapping `allowed_files`) and atomically locks it in `<git-common-dir>/harness/claims/` so the user only chooses the tier.
   - For `T3`, `harness task next --tier T3 --claim` scans `.harness/events/` across **all** worktrees, picks the next `needs-review` task, prints its exact worktree & `.harness/packets/<task-id>.md` path, and records an auditor lease without clobbering the builder's file lock.
   - Duplicate claims and overlapping `allowed_files` across parallel agents are automatically blocked.
   - Each worktree gets a deterministic slot + port offset in `.env.worktree` and `.harness.worktree.json`, plus `.worktreeinclude` files (e.g. `.env`).

4. **Implement & Pass the Single CLI Verification Gate:**
   - Lock/write acceptance tests first (test-first / invariant-first).
   - Run `harness check-fast` during inner loop.
   - Run the single gate before review:
     ```powershell
     harness verify T-001
     ```
   - `harness verify` enforces:
     - `AGENTS.md` < 100 lines & IDE rule sync
     - `tasks.json` append/status-flip-only & conflict-free branch state
     - `allowed_files`, `out_of_bounds`, and anti-bloat (no unlisted helper/wrapper files)
     - Diff budget (default <= 150 lines)
     - High-risk path gating (`auth`, `migrations`, `crypto`, `*prod*`, keys, workflows -> requires T1 or `--approved-by human:<name>`)
     - Secret scanner & locked acceptance tests (blocks `.skip`)
     - Deterministic `check-done` suite
     - **2–3 Retry Circuit Breaker:** after `maxRetries` failed runs, auto-stashes/reverts changes, saves raw logs to `.harness/logs/`, marks task `blocked`, and escalates to T1.
   - **RED LINE:** A Tier 2 task is **NOT complete** until you run `harness verify <task-id>` **inside that task's worktree** and see `VERIFY PASSED` (`status="needs-review"`). Never stop after writing code without passing the gate.
   - When green, emits a conflict-free `needs-review` event and writes `.harness/packets/T-001.md`.

5. **Skeptical Tier 3 Audit (fresh session, different model family):**
   - Feed `.harness/packets/T-001.md` to a fresh session using a different model family than the builder.
   - `harness audit --verdict pass` **hard-blocks** same-family self-audits. If no different model family is available, **STOP, warn the user, and ask for explicit permission** before passing `--approved-by human:<name>` (never pass it autonomously; the approver is recorded in `HISTORY.md`).
   - Record verdict:
     ```powershell
     harness audit T-001 --verdict pass --model gemini-2.5-pro --notes "Verified raw diff and tests" --gotchas "None"
     ```
   - On failure, return to T2 or escalate to T1 (`--verdict fail --escalate T1`).

6. **Commit Atomically, Merge & Fold State:**
   - Commit the task branch atomically (includes `.harness/events/` & `.harness/history/` fragments — zero merge conflicts across parallel branches).
   - After merging branches into `main`, fold fragments into `tasks.json` & `HISTORY.md`:
     ```powershell
     harness sync-state
     ```
   - When a milestone finishes, archive its history to keep active context lean and prune stale worktrees:
     ```powershell
     harness sync-state --archive M1
     harness worktree prune --detached
     ```
   - Pre-commit hooks automatically allow staged high-risk files if they belong to a task with a passing Tier 3 audit (`status="done"` with `auditor_model`/`audited_at`).

7. **Promote Recurring Mistakes into Repo Skills:**
   ```powershell
   harness promote-skill no-raw-sql --mistake "Agents concatenated SQL strings" --rule "Always use parameterized queries"
   ```
   Creates `.agents/skills/<slug>/SKILL.md` inside the repository.

## References
- See [references/tier-prompts.md](references/tier-prompts.md) for copy-paste Tier 1, Tier 2, and Tier 3 session prompts.
- See [references/multi-ide-parallel.md](references/multi-ide-parallel.md) for running Claude Code, Cursor, Windsurf, Copilot, and Antigravity/Gemini concurrently on Windows and POSIX.
