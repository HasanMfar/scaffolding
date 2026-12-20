# The Scaffolding — Agent Operating Map (Canonical)

> Keep this file under 100 lines. Put deep guides in `docs/` and sync IDE configs with `harness sync-rules`.

## 1. Capability Tiers & Authority
- **T1 (Architect/Planner — Frontier Reasoning):** Break features into atomic tasks, define contracts/invariants/acceptance tests in `PLAN.md`, review diffs, approve high-risk paths, and resolve escalations. No bulk edits without a written plan.
- **T2 (Builder — Fast IDE/CLI Coding Agent):** Execute ONE claimed task strictly inside `allowed_files`. Never touch `out_of_bounds`, public APIs/schemas outside spec, or high-risk paths without T1/human sign-off. On ambiguity, pause and log an assumption via `harness task note`.
- **T3 (Skeptical Verifier — Fresh Session, Different Model Family):** Run `harness verify <task-id>` first, then audit raw `git diff` and test logs in `.harness/packets/<task-id>.md` against acceptance criteria. Never trust builder self-summaries; never invent features.

## 2. Parallel Agents, IDEs & Worktrees
- **One task = one fresh session = one isolated Git worktree.** Create via `harness worktree add <task-id>`.
- **Atomic claims:** Run `harness task claim <task-id> --agent <name> --ide <ide> --model <model>` before editing. Overlapping `allowed_files` across parallel agents are auto-blocked.
- **Conflict-free branch state:** NEVER edit `tasks.json` or `HISTORY.md` directly on feature branches. Emit events via `harness` CLI (`.harness/events/`, `.harness/history/`) and fold on `main` with `harness sync-state`.
- **Windows/WSL guard:** Keep repo, worktrees, and agents on ONE OS side (all Windows NTFS or all WSL Linux FS).

## 3. Hard Anti-Slop Guardrails
- **Diff budget:** <= 150 changed lines (or task override). No unrequested helpers, wrapper classes, or shims.
- **Test-first / invariant-first:** Lock acceptance tests before implementation; never skip or weaken tests.
- **Retry circuit breaker:** Max 2–3 failed `harness verify` attempts -> auto-stash/revert, mark `blocked` with raw logs, escalate to T1.
- **High-risk paths** (`auth`, `migrations`, `crypto`, `*prod*`, keys, workflows): require T1 or explicit human sign-off.
- **`tasks.json` invariant:** Strictly append/status-flip-only (never delete or reorder entries).

## 4. Standard Handoff Loop & Commands
1. **Plan (T1):** Update `PLAN.md`, add bounded task via `harness task add`.
2. **Isolate & Claim (T2):** `harness worktree add <id>` -> `harness task claim <id> ...`
3. **Build & Fast Check (T2):** Edit `allowed_files` only; run `harness check-fast`.
4. **Verify Gate (Zero-Token):** `harness verify <id>` -> emits `needs-review` + `.harness/packets/<id>.md`.
5. **Audit (T3 Fresh Session):** Inspect packet, run `harness audit <id> --verdict pass|fail --model <model>`.
6. **Commit & Fold:** Atomic commit per task; on `main`, run `harness sync-state`.

## 5. Deep Documentation Map (Progressive Disclosure)
- [PLAN.md](PLAN.md) — Current state summary, architecture specs, contracts, invariants, milestones.
- [tasks.json](tasks.json) — Live bounded task queue (append/status-flip-only).
- [HISTORY.md](HISTORY.md) — Append-only completed work log & gotchas.
- [DECISIONS.md](DECISIONS.md) — Architecture Decision Records (ADRs) — read before refactoring.
- [docs/tiers.md](docs/tiers.md) — Full T1/T2/T3 rules, escalation matrix, parallel IDE workflow.
- [docs/architecture.md](docs/architecture.md) — System boundaries, contracts, and invariants.
- [docs/testing.md](docs/testing.md) — Cost-tiered validation (`check-fast` vs `check-done`) & test-first rules.
- `.agents/skills/` — Repo-level playbooks promoted from repeat mistakes (`harness promote-skill`).
