# Architecture & System Boundaries

> Progressive disclosure target referenced by `AGENTS.md`. Keep module boundaries, data contracts, and high-risk paths documented here.

## Directory Boundaries
- Document key source directories, public interfaces, and ownership boundaries here.

## High-Risk Paths (Gated)
Changes matching `highRiskPaths` in `.harness/config.json` (auth, migrations, crypto, prod config, keys, CI workflows) are blocked by `harness verify` and pre-commit hooks unless approved by Tier 1 (`--approved-by T1`) or a human reviewer (`--approved-by human:<name>`).
