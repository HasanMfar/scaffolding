<div align="center">

# Scaffolding (`harness`)

**Zero-dependency, Windows-native Multi-Agent Coding Harness CLI & global `scaffolding` skill for running parallel AI coding agents across IDEs without merge conflicts, context rot, or AI slop.**

[![CI](https://github.com/HasanMfar/scaffolding/actions/workflows/ci.yml/badge.svg)](https://github.com/HasanMfar/scaffolding/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen)](#why-scaffolding)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](#multi-ide-rule-sync-no-symlinks)

[Features](#key-capabilities) •
[Workflow](#how-it-works) •
[Installation](#installation) •
[Quickstart](#quickstart) •
[CLI Reference](#cli-reference) •
[Multi-IDE Sync](#multi-ide-rule-sync-no-symlinks) •
[Contributing](CONTRIBUTING.md)

</div>

---

## Why Scaffolding?

Running multiple AI coding agents (Claude Code, Cursor, Windsurf, GitHub Copilot, Antigravity/Gemini, Codex CLI) in parallel usually breaks down in the same four ways:

| Problem | How Scaffolding Solves It |
| :--- | :--- |
| **Merge conflicts on `tasks.json` / `HISTORY.md`** | Feature branches never edit shared state files. They emit unique per-task fragments under `.harness/events/` and `.harness/history/` folded deterministically on `main` via `harness sync-state`. |
| **Duplicate work & file collisions across parallel worktrees** | Atomic live claims in `<git-common-dir>/harness/claims/` block duplicate claims and detect overlapping `allowed_files` globs using exact NFA intersection. |
| **AI slop, scope creep & infinite retry loops** | A single zero-token `harness verify <task-id>` gate enforces diff budgets (<= 150 lines), `allowed_files` / `out_of_bounds`, high-risk path gating, secret scanning, locked acceptance tests, and a **2–3 retry auto-stash circuit breaker**. |
| **Broken IDE rule symlinks on Windows** | `harness sync-rules` keeps `AGENTS.md` lean (`< 100` lines) and writes deterministic regular-file configs for 5+ IDEs (`core.symlinks = false` safe). |

---

## How It Works

```mermaid
flowchart LR
    T1["Tier 1: Architect\n(PLAN.md, Contracts,\nInvariants, Tasks)"] -->|harness task add| Q["Bounded Queue\n(tasks.json + Claims)"]
    Q -->|harness worktree add\n+ task claim| T2A["Tier 2A: Builder\n(Worktree 1 / Cursor)"]
    Q -->|harness worktree add\n+ task claim| T2B["Tier 2B: Builder\n(Worktree 2 / Claude)"]
    T2A -->|harness verify| G{"Zero-Token\nVerify Gate"}
    T2B -->|harness verify| G
    G -->|Fail x3| CB["Circuit Breaker\nAuto-Stash + Log\n-> Escalate to T1"]
    CB --> T1
    G -->|Pass| P["Tier 3 Packet\n(.harness/packets/)"]
    P -->|Fresh Session,\nDiff Model Family| T3["Tier 3: Skeptical\nVerifier Audit"]
    T3 -->|harness audit pass| M["Atomic Commit\n& Merge to main\n-> harness sync-state"]
```

---

## Key Capabilities

### 1. Capability Tiers & Strict Escalation (T1 / T2 / T3)
- **Tier 1 — Architect & Planner (Frontier Reasoning):** Writes interface contracts, data schemas, invariants, locked acceptance tests, ADRs (`DECISIONS.md`), and bounded tasks (`harness task add`). Approves high-risk paths and resolves escalations.
- **Tier 2 — Builder / Implementer (Fast IDE / CLI Agent):** Claims **one** task at a time inside an isolated worktree. Edits strictly inside `allowed_files`; pauses and logs assumptions via `harness task note` on ambiguity.
- **Tier 3 — Skeptical Verifier & Janitor (Fresh Session, Different Model Family):** Runs zero-token `harness verify <task-id>` first, then audits the raw `git diff` and test logs in `.harness/packets/<task-id>.md` against acceptance criteria — never trusting builder self-summaries.

### 2. Conflict-Free Parallel Task Store (3A)
- **Atomic cross-worktree claims** in `<git-common-dir>/harness/claims/<task-id>.json` (shared across all Git worktrees, untracked): tracks agent, IDE, model, tier, worktree, branch, PID, `allowed_files`, TTL lease, and retry count.
- **Exact glob overlap prevention:** Product-NFA glob intersection prevents parallel agents from touching overlapping paths with zero false positives.
- **Crash recovery:** Expired leases are automatically reaped (`harness task reap` / `unlock`), and long tasks renew with `harness task heartbeat`.
- **Append/status-flip-only `tasks.json`:** Prevents models from deleting or reordering queue entries. Feature branches write unique `.harness/events/` and `.harness/history/` fragments; `harness sync-state` folds them cleanly on `main` and archives finished milestones (`--archive <milestone>`).

### 3. Anti-Slop Verification Gate & Deterministic Hooks
`harness verify <task-id>` gates every transition to `needs-review`:
- `AGENTS.md` stays strictly `< 100` lines and matches all synced IDE rule files.
- `allowed_files`, `out_of_bounds`, and `git mv` rename bypass protection.
- Diff budget enforcement (default `<= 150` changed lines, configurable per task or globally).
- High-risk path gating (`auth`, `migrations`, `crypto`, `*prod*`, keys, `.env`, CI workflows) requiring `T1` or `--approved-by human:<name>`.
- Staged-blob secret scanning & locked acceptance test protection (blocks `.skip`, `{ skip: true }`, `.only()`, `.todo()`).
- **2–3 Retry Circuit Breaker:** After `maxRetries` failed runs, auto-stashes dirty non-artifact files (so `git stash pop` stays clean), writes raw logs to `.harness/logs/`, marks the task `blocked`, and escalates to Tier 1.
- **Promote Repeat Mistakes:** `harness promote-skill <slug>` turns recurring agent errors into reusable repo playbooks in `.agents/skills/<slug>/SKILL.md`.

### 4. Isolated Worktrees & Windows/WSL Guard
- `harness worktree add|list|remove` copies local untracked files listed in `.worktreeinclude` (e.g., `.env`), assigns deterministic non-colliding port slots (`.env.worktree`, `.harness.worktree.json`), and blocks mixing Windows NTFS and WSL `/mnt/*` paths on the same repo.

---

## Multi-IDE Rule Sync (No Symlinks)

Edit **only** `AGENTS.md` (kept `< 100` lines as a progressive-disclosure map pointing to `docs/`), then run `harness sync-rules`. Regular files are generated deterministically so everything works cleanly even with `core.symlinks = false` on Windows:

| Tool / IDE | Synced Target File | Format |
| :--- | :--- | :--- |
| **Canonical Source** | `AGENTS.md` | Lean operating map (`< 100` lines) |
| **Claude Code** | `CLAUDE.md` | `@AGENTS.md` import + header |
| **Cursor** | `.cursor/rules/harness.mdc` | MDC frontmatter (`alwaysApply: true`) + synced rules |
| **Windsurf** | `.windsurfrules` | Synced rules mirror |
| **GitHub Copilot** | `.github/copilot-instructions.md` | Synced rules mirror |
| **Gemini CLI / Antigravity** | `GEMINI.md` | Synced rules mirror |

Check for drift anytime with `harness sync-rules --check` (also enforced by `harness verify` and `.githooks/pre-commit`).

---

## Installation

**Requirements:** Node.js >= 20 and Git.

### Option 1: Install the Global Agent Skill (`skills` CLI)

```powershell
npx skills add HasanMfar/scaffolding
```

### Option 2: Clone & Install Both the `harness` CLI and Global `scaffolding` Skill

```powershell
git clone https://github.com/HasanMfar/scaffolding.git
cd scaffolding

# Link the `harness` CLI globally on PATH
npm link

# Install the global `scaffolding` skill to ~/.agents/skills/scaffolding
# and ~/.gemini/config/skills/scaffolding (regular files, no symlinks)
harness install-skill
```

Once installed, open any Git repository in Antigravity, Claude Code, Cursor, Windsurf, or Codex and tell your agent:

> *"Use the `scaffolding` skill to set up this repo."*

---

## Quickstart

```powershell
# 1. Initialize in any Git repository
harness init

# 2. Tier 1 creates a bounded task with contracts & acceptance tests
harness task add T-001 --title "Add rate limiter" --tier T2 --milestone M1 `
  --files "src/rate-limit.mjs,test/rate-limit.test.mjs" `
  --out-of-bounds "src/auth/**" `
  --tests "test/rate-limit.test.mjs" `
  --invariant "Requests above burst limit return 429 deterministically" `
  --criteria "All unit tests pass; diff <= 150 lines"

# 3. Tier 2 auto-picks the next ready task (or pick a specific ID) & works in an isolated worktree
harness task next --tier T2 --claim --agent cursor --ide cursor --model claude-sonnet-4
harness worktree add T-001
cd ..\my-repo-T-001

# 4. Iterate with fast checks, then pass the single CLI verification gate
harness check-fast
harness verify T-001

# 5. Tier 3 (fresh session, different model family) audits .harness/packets/T-001.md
harness audit T-001 --verdict pass --model gemini-2.5-pro --notes "Verified raw diff and tests"

# 6. Commit atomically, merge to main, and fold conflict-free fragments
git checkout main
git merge --no-ff agent/T-001
harness sync-state

# 7. Archive completed milestone history to keep context lean
harness sync-state --archive M1
```

---

## CLI Reference

| Command | Purpose |
| :--- | :--- |
| `harness init [--name <n>] [--force] [--skip-hooks]` | Scaffold `AGENTS.md`, `PLAN.md`, `tasks.json`, `HISTORY.md`, `DECISIONS.md`, `docs/`, IDE rules, `.worktreeinclude`, and Git hooks. |
| `harness status [--json]` | Show queue counts, active parallel claims, worktrees, and rule sync status. |
| `harness sync-rules [--check] [--json]` | Sync `AGENTS.md` (`< 100` lines) to all 5 IDE targets, or verify zero drift. |
| `harness sync-state [--archive <milestone>] [--json]` | Fold `.harness/events/` and `.harness/history/` into `tasks.json` and `HISTORY.md`. |
| `harness task <add\|list\|next\|show\|claim\|heartbeat\|unlock\|note\|block\|reap>` | Manage bounded tasks, auto-pick ready tasks by tier (`next --tier <T1\|T2\|T3> --claim`), atomic claims, leases, notes, and blocks. |
| `harness worktree <add\|list\|remove>` | Manage isolated Git worktrees with `.worktreeinclude`, port slots, and WSL guard. |
| `harness check-fast` | Run fast inner-loop validation commands from `.harness/config.json`. |
| `harness check-done` | Run full deterministic validation suite from `.harness/config.json`. |
| `harness verify <task-id> [options]` | Single CLI gate -> emits `needs-review` + Tier 3 packet (or triggers circuit breaker). |
| `harness audit <task-id> --verdict pass\|fail --model <m>` | Record skeptical Tier 3 verdict and history fragment (or escalate to `T2`/`T1`). |
| `harness hooks <install\|run-pre-commit\|check-secrets\|check-protected>` | Install and run deterministic staged-blob secret & protected-path hooks. |
| `harness promote-skill <slug> [--mistake ...] [--rule ...]` | Turn a recurring agent mistake into `.agents/skills/<slug>/SKILL.md`. |
| `harness install-skill [--target <dir>] [--dry-run]` | Install the bundled `scaffolding` skill to `~/.agents/skills/` and `~/.gemini/config/skills/`. |

---

## Repository Structure

```text
scaffolding/
├── bin/harness.mjs              # Global `harness` CLI entrypoint
├── src/
│   ├── commands/                # Subcommand handlers (audit, hooks, status, task, worktree)
│   ├── lib/                     # Zero-dep core (claims, config, fs-utils, git, hooks, rules, tasks, verify, worktree)
│   └── templates/               # Scaffold templates for AGENTS.md, PLAN.md, docs/, etc.
├── skills/scaffolding/          # Bundled global skill (SKILL.md + tier prompts + parallel guide)
├── docs/                        # Progressive-disclosure guides (tiers, architecture, testing)
├── test/                        # Automated Node.js test suite (27 tests)
├── .github/                     # CI workflow, issue/PR templates, Copilot instructions
└── .githooks/pre-commit         # Deterministic staged-blob pre-commit hook
```

---

## Documentation

- [Tier Definitions & Escalation Matrix](docs/tiers.md)
- [Architecture & System Boundaries](docs/architecture.md)
- [Testing & Cost-Tiered Validation](docs/testing.md)
- [Bundled `scaffolding` Skill](skills/scaffolding/SKILL.md)
- [Copy-Paste Tier 1 / 2 / 3 Session Prompts](skills/scaffolding/references/tier-prompts.md)
- [Multi-IDE & Parallel Worktree Guide](skills/scaffolding/references/multi-ide-parallel.md)

---

## Running Tests

```powershell
# Fast inner loop (rule sync + init/rules tests)
harness check-fast

# Full suite (rule sync + all 27 tests)
harness check-done
# or
npm test
```

---

## Contributing & Community

- Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.
- Found a security issue? See [SECURITY.md](SECURITY.md).
- Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).
- Release notes live in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) © 2026 [HasanMfar](https://github.com/HasanMfar)
