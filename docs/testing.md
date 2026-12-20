# Testing & Cost-Tiered Validation Menu

## Cost-Tiered Commands
Configure commands in `.harness/config.json` under `commands`:
- **`harness check-fast`** — Low-cost inner loop (rule sync, fast lint/typecheck, targeted unit tests).
- **`harness check-done`** — Full pre-review validation (linters, type-checkers, dead-code checks, complete test suite).
- **`harness verify <task-id>`** — Single CLI gate required before moving a task to `needs-review`. Checks rules, append-only `tasks.json`, allowed files, anti-bloat, diff budget, high-risk paths, secrets, locked acceptance tests, and `check-done`.

## Test-First / Invariant-First Handoffs
1. Tier 1 lists required acceptance test paths in the task's `acceptance_tests` array and states explicit `invariants`.
2. Before Tier 2 edits implementation files, write/lock failing acceptance or property tests.
3. `harness verify` rejects missing acceptance tests and blocks `.skip` / `xit` / `pytest.mark.skip`.
