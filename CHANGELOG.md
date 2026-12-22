# Changelog

All notable changes to **Scaffolding (`harness`)** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.1] - 2026-12-23

### Changed
- Simplified same-family audit override back to `--allow-same-family` (dropped the `--approved-by human:<name>` requirement and extra history/event fields while keeping `.gitattributes` and `--help` everywhere).

## [1.5.0] - 2026-12-23

### Changed
- **Same-family audits now need a named human approver:** `harness audit --verdict pass` accepts a same-family audit only with `--approved-by human:<name>`, and records the approver in `HISTORY.md`. `--allow-same-family` and `--force` no longer bypass the block.

### Fixed
- `--help` / `-h` now prints usage (without running anything) for `init`, `status`, `sync-rules`, `sync-state`, `check-fast`, `check-done`, `verify`, `audit`, and `promote-skill`.
- Added `.gitattributes` (`* text=auto eol=lf`) to stop LF/CRLF warnings and keep line endings consistent across Windows/Linux worktrees.

## [1.4.0] - 2026-12-23

### Fixed & Hardened
- **Hard-block same-family self-audits in `harness audit --verdict pass`:** Previously only printed a warning when builder and Tier 3 auditor shared the same model family, allowing a single agent session to self-approve its own work. Now throws an error unless `--allow-same-family` (or `--force`) is explicitly passed.
- **Explicit `STOP` handoff cues:** Green `harness verify` and completed `harness audit` now print clear `STOP:` markers reminding agents not to wear multiple hats or chain multiple tasks in a single session.
- **Cross-platform CI fixes (green across Ubuntu/Windows & Node 20/22):**
  - Replaced `node --test test/*.test.mjs` with `node --test` in `package.json` for Windows Node 20 compatibility.
  - Added `npm link` step in `.github/workflows/ci.yml` so `.githooks/pre-commit` finds `harness` on `PATH`.
  - Canonicalized worktree paths with `fs.realpathSync.native` in `src/lib/worktree.mjs` and tests to handle Windows 8.3 short paths (`RUNNER~1` vs `runneradmin`).

## [1.3.0] - 2026-12-22

### Added & Fixed
- **Per-task custom check command (`--check-cmd`):** `harness task add` accepts repeatable `--check-cmd "..."` commands (stored as `check_cmds`). `harness verify <id>` executes them with zero tokens before building the Tier 3 packet, failing fast on asset/domain invariants.
- **Builder model family visibility & smart T3 picking:** `harness status` and `harness task list` display `family=<modelFamily>` for active claims. `harness task next --tier T3 --claim --model <m>` prefers a `needs-review` task built by a different model family and warns upfront if only same-family tasks remain.
- **Paired task `--co-merge` warnings:** `harness task add --co-merge "L-002,..."` tracks paired branches; `harness task list`, `harness task show`, `harness status`, and `harness audit --verdict pass` warn when a task must be merged together with a partner.
- **Automatic main-worktree claim retargeting:** `harness worktree add <ID>` automatically retargets an existing active claim stuck on `main` to the newly created linked worktree path and branch.

## [1.2.0] - 2026-12-22

### Fixed & Added
- **Cross-worktree event aggregation (T3 blindness fix):** `harness task next --tier T3`, `harness status`, and `harness audit` now scan `.harness/events/` across all live Git worktrees (deduplicated by `event_id`). `task next --tier T3` returns the exact task `worktree` and `.harness/packets/<task-id>.md` path.
- **Atomic `--worktree` flag on `harness task next --tier T2 --claim --worktree`:** Picks the task, creates its isolated worktree, retargets the live claim to that worktree path & branch, and emits the `in-progress` event inside the new worktree (rolling back the claim if worktree creation fails). Claiming a T2 task on `main` without `--worktree` now emits a warning.
- **Real worktree visibility in `harness status`:** Reports aggregate task counts across all worktrees plus per-worktree dirty file count, latest event status, and exact directory path.
- **Pre-commit high-risk allowance after Tier 3 `audit pass`:** Staged high-risk files covered by a task's `allowed_files` with a passing Tier 3 audit (`status="done"` + `auditor_model`/`audited_at`, including events across worktrees) are now allowed without `HARNESS_ALLOW_HIGH_RISK=1`.
- **`harness worktree prune [--detached] [--force]`:** Prunes stale Git worktree entries, cleans dead slot records from `worktrees.json`, reports detached HEAD worktrees, and optionally removes clean unclaimed detached worktrees.
- **Skill & Prompt hardening (`SKILL.md` / `tier-prompts.md`):** Added the red-line rule requiring `VERIFY PASSED -> status="needs-review"` inside the task's worktree before T2 finishes, plus `--diff-budget <N>` guidance for data/generated-asset tasks.

## [1.1.0] - 2026-12-20

### Added
- **`harness task next --tier <T1|T2|T3> [--milestone <M>] [--claim]`** — One-command automatic task picking and atomic claiming so users only decide the tier.
  - For `T1` / `T2`, skips already-claimed tasks, tasks with unfinished `depends_on`, and tasks whose `allowed_files` overlap any active parallel claim.
  - For `T3`, selects the next `needs-review` task and records an auditor lease on the existing claim without clobbering the builder's file lock.
  - Reports clear `skipped` reasons in both human-readable and `--json` output.

## [1.0.0] - 2026-12-20

### Added
- Zero-dependency, Windows-native Node.js ESM `harness` CLI (`>= 20.0.0`).
- Global `scaffolding` agent skill (`SKILL.md`, copy-paste Tier 1/2/3 prompts, and multi-IDE parallel guide) with `harness install-skill` targeting `~/.agents/skills/scaffolding` and `~/.gemini/config/skills/scaffolding` without symlinks.
- Windows-safe multi-IDE rule sync (`harness sync-rules`) enforcing `AGENTS.md` (`< 100` lines) across `CLAUDE.md`, `.cursor/rules/harness.mdc`, `.windsurfrules`, `.github/copilot-instructions.md`, and `GEMINI.md`.
- Parallel Task Store (3A):
  - Atomic cross-worktree claims in `<git-common-dir>/harness/claims/` with TTL leases, heartbeat, unlock, and stale-lease reaping.
  - Exact product-NFA glob intersection blocking overlapping `allowed_files` across concurrent agents.
  - Conflict-free per-task fragments (`.harness/events/` and `.harness/history/`) folded via `harness sync-state` with milestone archiving.
- Isolated worktree management (`harness worktree add|list|remove`) with `.worktreeinclude` copying, deterministic port slots (`.env.worktree`, `.harness.worktree.json`), and a Windows/WSL single-side guard.
- Single CLI verification gate (`harness verify <task-id>`):
  - Rule sync, append/status-flip-only `tasks.json`, `allowed_files` / `out_of_bounds`, and `git mv` rename bypass protection.
  - Diff budget enforcement (default `<= 150` lines), high-risk path gating, and locked acceptance tests (blocks `.skip`, `{ skip: true }`, `.only()`, `.todo()`).
  - 2–3 retry circuit breaker with clean auto-stash (excluding `.harness/events/`), raw logs in `.harness/logs/`, and `blocked` escalation to Tier 1.
  - Self-contained `.harness/packets/<task-id>.md` for cross-model-family Tier 3 auditing (`harness audit`).
- Deterministic staged-blob pre-commit hook (`harness hooks`) catching secrets, nested secret files, and protected paths while allowing safe `.env.example` templates and `git rm .env`.
- Mistake promotion (`harness promote-skill <slug>`) writing reusable playbooks to `.agents/skills/<slug>/SKILL.md`.
- Comprehensive 27-test automated suite covering unit, concurrency, regression, and end-to-end CLI workflows.
