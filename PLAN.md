# The Scaffolding — Master Roadmap & Specs (PLAN.md)

## Current State (Keep to 10–15 Lines)
- **Date:** 2026-12-20
- **Active Milestone:** M1 — Initial Setup
- **Architecture Status:** Harness initialized (T1/T2/T3 tiers, atomic claims, worktrees, verification gate).
- **Queue Health:** Run `harness status` to view active parallel claims and pending tasks.
- **Blockers / Escalations:** None.
- **Next Priority:** Tier 1 defines Milestone M1 contracts, invariants, and bounded atomic tasks in `tasks.json`.
- **Verification Menu:** `harness check-fast` (inner loop) | `harness check-done` (full gate) | `harness verify <task-id>`.
- **Parallel Rule:** One worktree per task; fold branch events on `main` via `harness sync-state`.

---

## Architecture & Interface Contracts
> Tier 1 specifies interfaces, data contracts, invariants, and acceptance tests here — NOT line-by-line code prescriptions.

### Core Contracts
- Document public module APIs, data schemas, and boundary assumptions here.

### System Invariants
1. All task mutations to `tasks.json` are append/status-flip-only.
2. Feature branches emit conflict-free fragments in `.harness/events/` and `.harness/history/`.
3. High-risk paths require T1 or explicit human sign-off.

---

## Milestones & Definitions of Done

### Milestone M1 — Foundation
- **Definition of Done:**
  - All M1 tasks in `tasks.json` have status `done` after passing `harness verify` and independent Tier 3 audit.
  - `harness sync-rules --check` and `harness check-done` pass cleanly on `main`.
  - Finished milestone entries archived with `harness sync-state --archive M1`.
