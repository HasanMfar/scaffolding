# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.x` | Yes |

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Instead, report security issues privately using GitHub's [Private Vulnerability Reporting](https://github.com/HasanMfar/scaffolding/security/advisories/new) on this repository (or by opening a minimal draft issue requesting a private contact channel if advisories are unavailable).

Include:
- A clear description of the issue and potential impact.
- Reproduction steps, OS/shell environment (Windows PowerShell, CMD, WSL2, macOS, Linux), and Node/Git versions.
- Any relevant command output (scrubbed of real secrets).

## Security Scope

Areas particularly relevant to Scaffolding's security posture include:
- Secret scanning bypasses in `src/lib/hooks.mjs` (staged Git index blobs and forbidden secret file globs).
- High-risk path gating or `git mv` rename bypasses in `src/lib/verify.mjs` and `src/lib/git.mjs`.
- Path traversal or unsafe copying in `.worktreeinclude` (`src/lib/worktree.mjs`) or `harness install-skill` (`src/lib/skills.mjs`).
- Command execution safety in hooks and validation runners.
