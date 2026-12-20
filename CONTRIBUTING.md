# Contributing to Scaffolding

Thank you for your interest in improving **Scaffolding (`harness`)**!

## Development Setup

Requirements: **Node.js >= 20** and **Git**. There are **zero npm dependencies**.

```powershell
git clone https://github.com/HasanMfar/scaffolding.git
cd scaffolding
npm test
```

## Dogfooding the Harness

This repository uses Scaffolding itself:
1. Read [AGENTS.md](AGENTS.md) and [DECISIONS.md](DECISIONS.md) before proposing architectural changes.
2. Keep `AGENTS.md` strictly under 100 lines. Whenever you edit it, run:
   ```powershell
   node ./bin/harness.mjs sync-rules
   ```
3. Keep PRs small and focused (ideally `<= 150` changed lines per atomic task).
4. Never commit secrets, personal local paths, or skipped tests (`.skip`, `{ skip: true }`, `.only()`, `.todo()`).
5. Preserve zero external runtime dependencies — use Node.js built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:test`, etc.).

## Verification Checklist

Before opening a pull request, run:

```powershell
node ./bin/harness.mjs sync-rules --check
npm test
```

If you changed `skills/scaffolding/`, also verify that `harness install-skill --dry-run` reports clean output and that `npx skills add` metadata (`SKILL.md` frontmatter `name` and `description`) remains valid.

## Reporting Bugs & Suggesting Features

- Use the [Bug Report](https://github.com/HasanMfar/scaffolding/issues/new?template=bug_report.yml) template for reproducible defects.
- Use the [Feature Request](https://github.com/HasanMfar/scaffolding/issues/new?template=feature_request.yml) template for new capabilities or IDE integrations.
