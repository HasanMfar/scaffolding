import { asList, parseArgs } from '../lib/fs-utils.mjs';
import { getRepoContext, getStagedFiles } from '../lib/git.mjs';
import { loadConfig } from '../lib/config.mjs';
import {
  checkHighRiskPaths,
  installGitHooks,
  runPreCommitChecks,
  scanFilesForSecrets,
} from '../lib/hooks.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'staged', 'allow-high-risk', 'skip-check-fast']);

export function runHooksCommand(argv, { cwd = process.cwd() } = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(`Usage: harness hooks <install|run-pre-commit|check-secrets|check-protected>

Subcommands:
  install                                      Install .githooks/pre-commit & configure core.hooksPath
  run-pre-commit [--allow-high-risk]           Run all pre-commit deterministic checks
  check-secrets [--staged | --files a,b]       Scan files for leaked secrets
  check-protected [--staged | --files a,b]     Check for gated high-risk paths`);
    return 0;
  }

  const { positional, flags } = parseArgs(rest, { booleanFlags: BOOLEAN_FLAGS });
  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);

  if (sub === 'install') {
    const res = installGitHooks(ctx.repoRoot);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Installed Git pre-commit hook at ${res.preCommitPath} (core.hooksPath = ${res.hooksDir}).`);
    }
    return 0;
  }

  if (sub === 'run-pre-commit') {
    const res = runPreCommitChecks(ctx.repoRoot, {
      allowHighRisk: Boolean(flags['allow-high-risk']),
      skipCheckFast: Boolean(flags['skip-check-fast']),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(`Pre-commit checks PASSED (${res.stagedCount} staged file(s)).`);
    } else {
      console.error('Pre-commit checks FAILED:');
      for (const e of res.errors) console.error(`\n${e}`);
    }
    return res.ok ? 0 : 1;
  }

  if (sub === 'check-secrets') {
    const explicit = flags.files || positional.length;
    const files = explicit ? [...asList(flags.files), ...positional] : getStagedFiles(ctx.repoRoot, { diffFilter: 'ACMR' });
    const findings = scanFilesForSecrets(ctx.repoRoot, files, { readStaged: !explicit });
    if (flags.json) {
      console.log(JSON.stringify({ ok: findings.length === 0, findings }, null, 2));
    } else if (findings.length === 0) {
      console.log(`Secret scan PASSED (${files.length} file(s) scanned).`);
    } else {
      console.error(`Secret scan FAILED (${findings.length} finding(s)):`);
      for (const f of findings) {
        console.error(`  - ${f.file}${f.line ? `:${f.line}` : ''} [${f.rule}] (${f.sample})`);
      }
    }
    return findings.length === 0 ? 0 : 1;
  }

  if (sub === 'check-protected') {
    const files = flags.files || positional.length ? [...asList(flags.files), ...positional] : getStagedFiles(ctx.repoRoot);
    const matched = checkHighRiskPaths(files, cfg);
    const ok = matched.length === 0 || Boolean(flags['allow-high-risk']) || process.env.HARNESS_ALLOW_HIGH_RISK === '1';
    if (flags.json) {
      console.log(JSON.stringify({ ok, matched }, null, 2));
    } else if (ok) {
      console.log(`Protected path check PASSED (${files.length} file(s) checked).`);
    } else {
      console.error(`Protected high-risk paths detected (requires T1 or human sign-off): ${matched.join(', ')}`);
    }
    return ok ? 0 : 1;
  }

  throw new Error(`Unknown hooks subcommand "${sub}".`);
}
