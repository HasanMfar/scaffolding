import { formatUtcTimestamp } from '../lib/fs-utils.mjs';

export function renderAgentsMd({ projectName = 'Repository' } = {}) {
  return `# ${projectName} — Agent Operating Map (Canonical)

> Keep this file under 100 lines. Put deep guides in \`docs/\` and sync IDE configs with \`harness sync-rules\`.

## 1. Capability Tiers & Authority
- **T1 (Architect/Planner — Frontier Reasoning):** Break features into atomic tasks, define contracts/invariants/acceptance tests in \`PLAN.md\`, review diffs, approve high-risk paths, and resolve escalations. No bulk edits without a written plan.
- **T2 (Builder — Fast IDE/CLI Coding Agent):** Execute ONE claimed task strictly inside \`allowed_files\`. Never touch \`out_of_bounds\`, public APIs/schemas outside spec, or high-risk paths without T1/human sign-off. On ambiguity, pause and log an assumption via \`harness task note\`.
- **T3 (Skeptical Verifier — Fresh Session, Different Model Family):** Run \`harness verify <task-id>\` first, then audit raw \`git diff\` and test logs in \`.harness/packets/<task-id>.md\` against acceptance criteria. Never trust builder self-summaries; never invent features.

## 2. Parallel Agents, IDEs & Worktrees
- **One task = one fresh session = one isolated Git worktree.** Create via \`harness worktree add <task-id>\`.
- **Atomic claims:** Run \`harness task claim <task-id> --agent <name> --ide <ide> --model <model>\` before editing. Overlapping \`allowed_files\` across parallel agents are auto-blocked.
- **Conflict-free branch state:** NEVER edit \`tasks.json\` or \`HISTORY.md\` directly on feature branches. Emit events via \`harness\` CLI (\`.harness/events/\`, \`.harness/history/\`) and fold on \`main\` with \`harness sync-state\`.
- **Windows/WSL guard:** Keep repo, worktrees, and agents on ONE OS side (all Windows NTFS or all WSL Linux FS).

## 3. Hard Anti-Slop Guardrails
- **Diff budget:** <= 150 changed lines (or task override). No unrequested helpers, wrapper classes, or shims.
- **Test-first / invariant-first:** Lock acceptance tests before implementation; never skip or weaken tests.
- **Retry circuit breaker:** Max 2–3 failed \`harness verify\` attempts -> auto-stash/revert, mark \`blocked\` with raw logs, escalate to T1.
- **High-risk paths** (\`auth\`, \`migrations\`, \`crypto\`, \`*prod*\`, keys, workflows): require T1 or explicit human sign-off.
- **\`tasks.json\` invariant:** Strictly append/status-flip-only (never delete or reorder entries).

## 4. Standard Handoff Loop & Commands
1. **Plan (T1):** Update \`PLAN.md\`, add bounded task via \`harness task add\`.
2. **Isolate & Claim (T2):** \`harness worktree add <id>\` -> \`harness task claim <id> ...\`
3. **Build & Fast Check (T2):** Edit \`allowed_files\` only; run \`harness check-fast\`.
4. **Verify Gate (Zero-Token):** \`harness verify <id>\` -> emits \`needs-review\` + \`.harness/packets/<id>.md\`.
5. **Audit (T3 Fresh Session):** Inspect packet, run \`harness audit <id> --verdict pass|fail --model <model>\`.
6. **Commit & Fold:** Atomic commit per task; on \`main\`, run \`harness sync-state\`.

## 5. Deep Documentation Map (Progressive Disclosure)
- [PLAN.md](PLAN.md) — Current state summary, architecture specs, contracts, invariants, milestones.
- [tasks.json](tasks.json) — Live bounded task queue (append/status-flip-only).
- [HISTORY.md](HISTORY.md) — Append-only completed work log & gotchas.
- [DECISIONS.md](DECISIONS.md) — Architecture Decision Records (ADRs) — read before refactoring.
- [docs/tiers.md](docs/tiers.md) — Full T1/T2/T3 rules, escalation matrix, parallel IDE workflow.
- [docs/architecture.md](docs/architecture.md) — System boundaries, contracts, and invariants.
- [docs/testing.md](docs/testing.md) — Cost-tiered validation (\`check-fast\` vs \`check-done\`) & test-first rules.
- \`.agents/skills/\` — Repo-level playbooks promoted from repeat mistakes (\`harness promote-skill\`).
`;
}

export function renderPlanMd({ projectName = 'Repository' } = {}) {
  const today = formatUtcTimestamp().slice(0, 10);
  return `# ${projectName} — Master Roadmap & Specs (PLAN.md)

## Current State (Keep to 10–15 Lines)
- **Date:** ${today}
- **Active Milestone:** M1 — Initial Setup
- **Architecture Status:** Harness initialized (T1/T2/T3 tiers, atomic claims, worktrees, verification gate).
- **Queue Health:** Run \`harness status\` to view active parallel claims and pending tasks.
- **Blockers / Escalations:** None.
- **Next Priority:** Tier 1 defines Milestone M1 contracts, invariants, and bounded atomic tasks in \`tasks.json\`.
- **Verification Menu:** \`harness check-fast\` (inner loop) | \`harness check-done\` (full gate) | \`harness verify <task-id>\`.
- **Parallel Rule:** One worktree per task; fold branch events on \`main\` via \`harness sync-state\`.

---

## Architecture & Interface Contracts
> Tier 1 specifies interfaces, data contracts, invariants, and acceptance tests here — NOT line-by-line code prescriptions.

### Core Contracts
- Document public module APIs, data schemas, and boundary assumptions here.

### System Invariants
1. All task mutations to \`tasks.json\` are append/status-flip-only.
2. Feature branches emit conflict-free fragments in \`.harness/events/\` and \`.harness/history/\`.
3. High-risk paths require T1 or explicit human sign-off.

---

## Milestones & Definitions of Done

### Milestone M1 — Foundation
- **Definition of Done:**
  - All M1 tasks in \`tasks.json\` have status \`done\` after passing \`harness verify\` and independent Tier 3 audit.
  - \`harness sync-rules --check\` and \`harness check-done\` pass cleanly on \`main\`.
  - Finished milestone entries archived with \`harness sync-state --archive M1\`.
`;
}

export function renderHistoryMd() {
  const today = formatUtcTimestamp().slice(0, 10);
  return `# Work History (Append-Only)

> Concise log of completed tasks: date/commit, builder agent/IDE/model, Tier 3 auditor, files changed, verification run, and gotchas.
> Feature branches emit fragments to \`.harness/history/<date>-<task-id>.md\`; fold them here via \`harness sync-state\`.
> Archive finished milestones with \`harness sync-state --archive <milestone>\`.

<!-- history-entry: ${today}-init.md -->
### ${today} | INIT — Harness Initialized
- **Commit:** \`init\`
- **Milestone:** M0
- **Builder:** tier=T1, agent=harness-cli, ide=cli, model=deterministic
- **Tier 3 Auditor:** n/a
- **Files Changed:** \`AGENTS.md\`, \`PLAN.md\`, \`tasks.json\`, \`HISTORY.md\`, \`DECISIONS.md\`, \`.harness/config.json\`
- **Verification:** \`harness init\` + \`harness sync-rules --check\`
- **Gotchas:** Use \`harness worktree add\` for parallel agents and \`harness sync-state\` after merging feature branches.
`;
}

export function renderDecisionsMd() {
  const today = formatUtcTimestamp().slice(0, 10);
  return `# Architecture Decision Records (DECISIONS.md)

> Read this log before modifying non-obvious code so later agents do not undo intentional workarounds or constraints.

## ADR-001: Multi-Agent Coding Harness & Conflict-Free State (${today})
- **Status:** Accepted
- **Context:** Multiple agents across different IDEs (Claude Code, Cursor, Windsurf, Copilot, Antigravity/Gemini, CLI) may work in parallel across separate Git worktrees on Windows and POSIX systems.
- **Decision:**
  1. Keep \`AGENTS.md\` (<100 lines) as the canonical rule map and sync regular files (no symlinks, \`core.symlinks = false\`) via \`harness sync-rules\`.
  2. Store live cross-worktree task claims atomically in \`<git-common-dir>/harness/claims/\` with lease expiry and \`allowed_files\` overlap blocking.
  3. Emit per-task branch state updates to \`.harness/events/\` and \`.harness/history/\`, folding deterministically into \`tasks.json\` and \`HISTORY.md\` via \`harness sync-state\`.
  4. Gate \`needs-review\` behind \`harness verify <task-id>\` with a 2–3 attempt auto-stash circuit breaker and zero-context Tier 3 verification packets.
- **Consequences:** Eliminates merge conflicts on shared state files, works natively on Windows without WSL/symlinks, and prevents agent bloat/retry spirals.
`;
}

export function renderDocsTiersMd() {
  return `# Capability Tiers, Escalation & Parallel Execution Guide

## Tier Definitions & Authority

### Tier 1 — Architect & Planner (Frontier Reasoning Model)
- **Owns:** \`PLAN.md\`, \`DECISIONS.md\`, task decomposition in \`tasks.json\`, interface contracts, invariants, locked acceptance tests, high-risk path approvals, and resolving escalations.
- **Forbidden:** Bulk unrelated edits without a written plan and bounded tasks.

### Tier 2 — Builder / Implementer (Fast IDE or CLI Coding Agent)
- **Owns:** Implementing ONE claimed task at a time strictly within \`allowed_files\`, writing unit tests, and applying localized fixes.
- **Forbidden:**
  - Editing files outside \`allowed_files\` or inside \`out_of_bounds\`.
  - Unapproved changes to public APIs, database schemas, or shared architecture.
  - Editing high-risk paths (\`auth\`, \`migrations\`, \`crypto\`, \`prod\` config) without T1 or human sign-off.
  - Deleting/reordering \`tasks.json\` entries or editing \`tasks.json\`/\`HISTORY.md\` directly on feature branches.
- **On Ambiguity:** Stop and log an explicit assumption via \`harness task note <task-id> --kind assumption --message "..."\` or escalate to Tier 1.

### Tier 3 — Skeptical Verifier & Janitor (Fresh Session, Independent Model Family + Deterministic Scripts)
- **Owns:** Running deterministic verification (\`harness verify <task-id>\`), auditing the raw \`git diff\` and test logs in \`.harness/packets/<task-id>.md\` against acceptance criteria and invariants, and issuing a \`pass\` or \`fail\` verdict via \`harness audit\`.
- **Forbidden:** Trusting builder self-summaries, weakening/skipping tests, or silently inventing new features.

## Retry Loop Circuit Breaker
- \`harness verify <task-id>\` tracks failed verification attempts per task.
- At \`maxRetries\` (default 3; configurable 2–3 in \`.harness/config.json\`), the circuit breaker:
  1. Saves raw deterministic failure logs to \`.harness/logs/<task-id>-attempt-<N>.log\`.
  2. Auto-stashes/reverts dirty implementation changes back to \`HEAD\` (\`git stash push -u\`).
  3. Emits a conflict-free \`blocked\` event escalating the task to \`T1\`.

## Parallel Multi-IDE / Multi-Worktree Workflow
1. Create an isolated worktree per concurrent task: \`harness worktree add T-001\`.
2. Open that worktree folder in any IDE/agent (Cursor, Claude Code, Windsurf, Antigravity, Codex CLI).
3. Claim the task with your tool metadata:
   \`harness task claim T-001 --agent cursor --ide cursor --model claude-sonnet-4\`
4. Worktree receives a deterministic slot and port offsets in \`.env.worktree\` and \`.harness.worktree.json\`, plus copied files from \`.worktreeinclude\`.
5. After Tier 3 passes (\`harness audit T-001 --verdict pass ...\`), commit atomically, merge to \`main\`, and run \`harness sync-state\`.
`;
}

export function renderDocsArchitectureMd() {
  return `# Architecture & System Boundaries

> Progressive disclosure target referenced by \`AGENTS.md\`. Keep module boundaries, data contracts, and high-risk paths documented here.

## Directory Boundaries
- Document key source directories, public interfaces, and ownership boundaries here.

## High-Risk Paths (Gated)
Changes matching \`highRiskPaths\` in \`.harness/config.json\` (auth, migrations, crypto, prod config, keys, CI workflows) are blocked by \`harness verify\` and pre-commit hooks unless approved by Tier 1 (\`--approved-by T1\`) or a human reviewer (\`--approved-by human:<name>\`).
`;
}

export function renderDocsTestingMd() {
  return `# Testing & Cost-Tiered Validation Menu

## Cost-Tiered Commands
Configure commands in \`.harness/config.json\` under \`commands\`:
- **\`harness check-fast\`** — Low-cost inner loop (rule sync, fast lint/typecheck, targeted unit tests).
- **\`harness check-done\`** — Full pre-review validation (linters, type-checkers, dead-code checks, complete test suite).
- **\`harness verify <task-id>\`** — Single CLI gate required before moving a task to \`needs-review\`. Checks rules, append-only \`tasks.json\`, allowed files, anti-bloat, diff budget, high-risk paths, secrets, locked acceptance tests, and \`check-done\`.

## Test-First / Invariant-First Handoffs
1. Tier 1 lists required acceptance test paths in the task's \`acceptance_tests\` array and states explicit \`invariants\`.
2. Before Tier 2 edits implementation files, write/lock failing acceptance or property tests.
3. \`harness verify\` rejects missing acceptance tests and blocks \`.skip\` / \`xit\` / \`pytest.mark.skip\`.
`;
}

export function renderWorktreeInclude() {
  return `# Files/directories copied from the main worktree into each new worktree by \`harness worktree add\`.
# Missing files are skipped gracefully. Never commit real secrets to Git!
.env
.env.local
.vscode/settings.json
`;
}
