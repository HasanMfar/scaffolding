# Changelog

All notable changes to **Scaffolding (`harness`)** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
