# Scaffolding (`harness`)

Zero-dependency, Windows-native Node.js ESM CLI & global `scaffolding` agent skill kit for running multiple coding agents and IDEs (Claude Code, Cursor, Windsurf, Copilot, Antigravity/Gemini, Codex CLI) in parallel or across separate sessions without merge conflicts, context rot, or AI slop.

## Key Capabilities

1. **Capability Tiers & Escalation (T1 / T2 / T3)**
   - **T1 (Architect & Planner):** Specs, contracts, invariants, locked acceptance tests, ADRs (`DECISIONS.md`), bounded tasks, high-risk path approvals.
   - **T2 (Builder / Implementer):** One claimed task at a time inside `allowed_files`; pauses/logs assumptions on ambiguity; never touches `out_of_bounds` or unapproved high-risk paths.
   - **T3 (Skeptical Verifier):** Zero-token deterministic verification first, then fresh-session, cross-model-family audit of raw `git diff` + test logs in `.harness/packets/<task-id>.md`.

2. **Parallel Task Store (3A) — Zero Merge Conflicts**
   - **Atomic live claims** in `<git-common-dir>/harness/claims/<task-id>.json` (shared across all Git worktrees, untracked): records agent, IDE, model, tier, worktree, branch, PID, `allowed_files`, lease/TTL, and retry attempts.
   - Automatically **reaps expired leases**, **blocks duplicate claims**, and **blocks overlapping `allowed_files` globs** across parallel worktrees.
   - **Conflict-free branch updates:** Feature branches emit per-task fragments (`.harness/events/<task-id>-<ts>.json` and `.harness/history/<date>-<task-id>.md`) instead of editing `tasks.json` or `HISTORY.md` directly. `harness sync-state` deterministically folds them on `main` (enforcing append/status-flip-only on `tasks.json`) and supports milestone archiving (`--archive <milestone>`).

3. **Windows-Safe Multi-IDE Rule Sync & Worktree Isolation**
   - Canonical `AGENTS.md` (enforced `< 100` lines as a progressive-disclosure map) synced without symlinks (`core.symlinks = false`) to:
     - `CLAUDE.md` (`@AGENTS.md`)
     - `.cursor/rules/harness.mdc`
     - `.windsurfrules`
     - `.github/copilot-instructions.md`
     - `GEMINI.md`
   - `harness worktree add|list|remove` with `.worktreeinclude` file copying (`.env`, etc.), deterministic port/slot offsets (`.env.worktree` & `.harness.worktree.json`), and a **Windows/WSL single-side guard**.

4. **Anti-Slop Verification Gate & Deterministic Hooks**
   - `harness verify <task-id>` enforces rule sync, `tasks.json` append-only integrity, allowed files & anti-bloat, diff budget (default `150` lines), high-risk path gating (`auth`, `migrations`, `crypto`, `*prod*`, keys, workflows), secret scanning, locked acceptance tests (blocks `.skip`), and cost-tiered `check-fast` / `check-done` commands.
   - **2–3 Retry Circuit Breaker:** Auto-stashes/reverts changes after `maxRetries` failed runs, preserves raw logs in `.harness/logs/`, marks task `blocked`, and escalates to T1.
   - **Promote Repeat Mistakes:** `harness promote-skill <slug>` turns recurring errors into `.agents/skills/<slug>/SKILL.md`.

## Installation

### Option 1: Install the Global Agent Skill via `skills` CLI

```powershell
npx skills add HasanMfar/scaffolding
```

### Option 2: Clone & Install Both the `harness` CLI and Global `scaffolding` Skill

Requires Node.js >= 20 and Git.

```powershell
# Clone from GitHub
git clone https://github.com/HasanMfar/scaffolding.git
cd scaffolding

# Link the `harness` CLI globally on PATH
npm link

# Install the global `scaffolding` skill to ~/.agents/skills/scaffolding and ~/.gemini/config/skills/scaffolding (no symlinks)
harness install-skill
```

## Quickstart

```powershell
# 1. Initialize in any Git repo
harness init

# 2. Tier 1 adds a bounded task
harness task add T-001 --title "Add rate limiter" --tier T2 --milestone M1 `
  --files "src/rate-limit.mjs,test/rate-limit.test.mjs" `
  --out-of-bounds "src/auth/**" `
  --tests "test/rate-limit.test.mjs" `
  --invariant "Requests above burst limit return 429" `
  --criteria "All unit tests pass"

# 3. Tier 2 creates an isolated worktree & claims atomically
harness worktree add T-001
cd ..\my-repo-T-001
harness task claim T-001 --agent cursor --ide cursor --model claude-sonnet-4

# 4. Run inner-loop checks, then the single verification gate
harness check-fast
harness verify T-001

# 5. Tier 3 (fresh session, different model family) audits .harness/packets/T-001.md
harness audit T-001 --verdict pass --model gemini-2.5-pro --notes "Verified diff against all criteria"

# 6. Commit atomically, merge to main, and fold conflict-free fragments
git checkout main
git merge --no-ff agent/T-001
harness sync-state
```

## Running Tests

```powershell
npm test
```
