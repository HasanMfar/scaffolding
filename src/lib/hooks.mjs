import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  atomicWriteFile,
  ensureDir,
  matchesAnyGlob,
  normalizeNewlines,
  toPosixPath,
} from './fs-utils.mjs';
import { getFileAtRef, getStagedFileBuffer, getStagedFiles, listWorktrees, refExists, runGit } from './git.mjs';
import { loadConfig } from './config.mjs';
import { syncRules } from './rules.mjs';
import { loadEffectiveTasksDoc, validateAppendOnlyTransition } from './tasks.mjs';

export const SECRET_PATTERNS = [
  { name: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Private Key Header', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { name: 'GitHub Token', regex: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g },
  { name: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'Provider Secret Key (sk-*)', regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  {
    name: 'Hardcoded Credential Assignment',
    regex: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|db[_-]?password|password)\b\s*[:=]\s*['"`]([^'"`\s]{16,})['"`]/gi,
    checkPlaceholder: true,
  },
];

const PLACEHOLDER_RE = /(?:example|changeme|placeholder|your[_-]|dummy|fake|sample|replace[_-]|<[^>]+>|\*{4,}|xxxx|12345678)/i;

const FORBIDDEN_SECRET_FILES = [
  '.env',
  '**/.env',
  '.env.*',
  '**/.env.*',
  '*.pem',
  '**/*.pem',
  '*.key',
  '**/*.key',
  '*.p12',
  '**/*.p12',
  '*.pfx',
  '**/*.pfx',
];

function isSafeEnvTemplate(relPosixPath) {
  const base = path.posix.basename(toPosixPath(relPosixPath)).toLowerCase();
  return (
    base.startsWith('.env.') &&
    (base.endsWith('.example') || base.endsWith('.sample') || base.endsWith('.template') || base.endsWith('.worktree'))
  );
}

function redactMatch(str) {
  if (!str || str.length <= 10) return '***REDACTED***';
  return `${str.slice(0, 4)}...${str.slice(-3)}`;
}

export function scanTextForSecrets(text, relFilePath) {
  const findings = [];
  const norm = normalizeNewlines(text);
  const lines = norm.split('\n');

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.includes('harness-secret-ok')) continue;

    for (const rule of SECRET_PATTERNS) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(line)) !== null) {
        const candidate = match[1] || match[0];
        if (rule.checkPlaceholder && PLACEHOLDER_RE.test(candidate)) {
          continue;
        }
        findings.push({
          file: toPosixPath(relFilePath),
          line: idx + 1,
          rule: rule.name,
          sample: redactMatch(candidate),
        });
      }
    }
  }

  return findings;
}

export function scanFilesForSecrets(repoRoot, relFilePaths, { readStaged = false } = {}) {
  const findings = [];
  for (const rawFile of relFilePaths) {
    const rel = toPosixPath(rawFile);
    if (matchesAnyGlob(rel, FORBIDDEN_SECRET_FILES) && !isSafeEnvTemplate(rel)) {
      findings.push({
        file: rel,
        line: 0,
        rule: 'Sensitive Secret File',
        sample: rel,
      });
    }

    let buf = null;
    if (readStaged) {
      buf = getStagedFileBuffer(repoRoot, rel);
      if (!buf || buf.length > 2 * 1024 * 1024) continue;
    } else {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      buf = fs.readFileSync(abs);
    }

    // Skip binary files (null byte check)
    if (buf.includes(0)) continue;

    const text = buf.toString('utf8');
    findings.push(...scanTextForSecrets(text, rel));
  }
  return findings;
}

export function checkHighRiskPaths(relFilePaths, config) {
  const highRiskGlobs = (config && config.highRiskPaths) || [];
  const matched = [];
  for (const rawFile of relFilePaths) {
    const rel = toPosixPath(rawFile);
    const safeTemplate = isSafeEnvTemplate(rel);
    const isHit = highRiskGlobs.some((pat) => {
      if (safeTemplate && /(^|\/)\.env\.\*$/i.test(toPosixPath(pat))) {
        return false;
      }
      return matchesAnyGlob(rel, [pat]);
    });
    if (isHit) {
      matched.push(rel);
    }
  }
  return matched;
}

export function runCommandList(commands, { cwd, label = 'check' } = {}) {
  const results = [];
  let allPassed = true;

  for (const cmd of commands) {
    const startedAt = Date.now();
    const proc = spawnSync(cmd, {
      cwd,
      shell: true,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env },
    });
    const durationMs = Date.now() - startedAt;
    const exitCode = typeof proc.status === 'number' ? proc.status : 1;
    const ok = exitCode === 0 && !proc.error;
    if (!ok) allPassed = false;

    results.push({
      label,
      command: cmd,
      ok,
      exitCode,
      durationMs,
      stdout: normalizeNewlines(proc.stdout || '').trimEnd(),
      stderr: normalizeNewlines(proc.stderr || (proc.error ? proc.error.message : '')).trimEnd(),
    });
  }

  return { ok: allPassed, results };
}

export function renderPreCommitHookScript() {
  return [
    '#!/usr/bin/env sh',
    '# Managed by Multi-Agent Coding Harness (`harness hooks install`)',
    'set -e',
    '',
    'if command -v harness >/dev/null 2>&1; then',
    '  harness hooks run-pre-commit',
    'elif [ -f "./bin/harness.mjs" ]; then',
    '  node ./bin/harness.mjs hooks run-pre-commit',
    'else',
    '  echo "[harness] Warning: harness CLI not found on PATH; skipping pre-commit hook." >&2',
    '  exit 0',
    'fi',
    '',
  ].join('\n');
}

export function installGitHooks(repoRoot) {
  const hooksDir = path.join(repoRoot, '.githooks');
  ensureDir(hooksDir);
  const preCommitPath = path.join(hooksDir, 'pre-commit');
  atomicWriteFile(preCommitPath, renderPreCommitHookScript());
  try {
    fs.chmodSync(preCommitPath, 0o755);
  } catch {
    // chmod is a no-op on Windows
  }
  runGit(['config', 'core.hooksPath', '.githooks'], { cwd: repoRoot });
  return { hooksDir: toPosixPath(path.relative(repoRoot, hooksDir)), preCommitPath: toPosixPath(path.relative(repoRoot, preCommitPath)) };
}

export function runPreCommitChecks(repoRoot, { allowHighRisk = false, skipCheckFast = false } = {}) {
  const cfg = loadConfig(repoRoot);
  const stagedAll = getStagedFiles(repoRoot);
  const stagedPresent = getStagedFiles(repoRoot, { diffFilter: 'ACMR' });
  const errors = [];
  const warnings = [];

  // 1. Secret scan on staged (non-deleted) files using actual staged index blobs
  const secretFindings = scanFilesForSecrets(repoRoot, stagedPresent, { readStaged: true });
  if (secretFindings.length > 0) {
    errors.push(
      `Secret scan blocked commit (${secretFindings.length} finding(s)):\n` +
        secretFindings
          .map((f) => `  - ${f.file}${f.line ? `:${f.line}` : ''} [${f.rule}] (${f.sample})`)
          .join('\n') +
        `\nFix: remove credentials from staged files (use .env + .worktreeinclude) or mark safe test fixtures with "harness-secret-ok".`,
    );
  }

  // 2. High-risk protected path check (includes deletions of high-risk paths)
  //    Allow staged high-risk files if every one is covered by a task that has a passing Tier 3 audit.
  const highRiskFiles = checkHighRiskPaths(stagedAll, cfg);
  let unapprovedHighRisk = highRiskFiles;
  if (highRiskFiles.length > 0 && !allowHighRisk && process.env.HARNESS_ALLOW_HIGH_RISK !== '1') {
    const worktrees = listWorktrees(repoRoot);
    let effectiveTasks = [];
    try {
      effectiveTasks = loadEffectiveTasksDoc(repoRoot, { worktrees }).tasks || [];
    } catch {
      effectiveTasks = [];
    }
    const auditedTasks = effectiveTasks.filter(
      (t) => t.status === 'done' && (Boolean(t.auditor_model) || Boolean(t.audited_at)),
    );
    unapprovedHighRisk = highRiskFiles.filter(
      (f) => !auditedTasks.some((t) => Array.isArray(t.allowed_files) && matchesAnyGlob(f, t.allowed_files)),
    );
    if (unapprovedHighRisk.length > 0) {
      errors.push(
        `Protected/high-risk path(s) staged without T1/human sign-off: ${unapprovedHighRisk.join(', ')}.\n` +
          `Fix: obtain T1/human approval and commit with HARNESS_ALLOW_HIGH_RISK=1 (or pass Tier 3 audit via \`harness audit --verdict pass\`).`,
      );
    }
  }

  // 3. Rule sync check if AGENTS.md or any rule target is staged
  const ruleFiles = new Set(['AGENTS.md', ...(cfg.ruleTargets || []).map(toPosixPath)]);
  if (stagedAll.some((f) => ruleFiles.has(f))) {
    const syncRes = syncRules(repoRoot, { checkOnly: true, config: cfg });
    if (!syncRes.ok) {
      errors.push(...syncRes.errors);
    }
  }

  // 4. Append/status-flip-only check if tasks.json is staged (inspect actual staged blob)
  if (stagedAll.includes('tasks.json') && refExists(repoRoot, 'HEAD')) {
    const prevRaw = getFileAtRef(repoRoot, 'HEAD', 'tasks.json');
    if (prevRaw) {
      try {
        const beforeDoc = JSON.parse(prevRaw);
        const stagedBuf = getStagedFileBuffer(repoRoot, 'tasks.json');
        const afterRaw = stagedBuf
          ? stagedBuf.toString('utf8')
          : fs.readFileSync(path.join(repoRoot, 'tasks.json'), 'utf8');
        const afterDoc = JSON.parse(afterRaw);
        const res = validateAppendOnlyTransition(beforeDoc, afterDoc);
        if (!res.ok) {
          errors.push(`tasks.json append/status-flip-only violation:\n  - ${res.violations.join('\n  - ')}`);
        }
      } catch (err) {
        errors.push(`tasks.json parse error: ${err.message}`);
      }
    }
  }

  // 5. Fast deterministic checks if configured
  let checkFastResult = null;
  if (!skipCheckFast && cfg.commands && Array.isArray(cfg.commands.checkFast) && cfg.commands.checkFast.length > 0) {
    checkFastResult = runCommandList(cfg.commands.checkFast, { cwd: repoRoot, label: 'check-fast' });
    if (!checkFastResult.ok) {
      const failedCmds = checkFastResult.results.filter((r) => !r.ok);
      errors.push(
        `Fast validation (check-fast) failed:\n` +
          failedCmds.map((r) => `  - \`${r.command}\` (exit ${r.exitCode}): ${r.stderr || r.stdout}`).join('\n'),
      );
    }
  }

  return {
    ok: errors.length === 0,
    stagedCount: stagedAll.length,
    secretFindings,
    highRiskFiles,
    checkFastResult,
    errors,
    warnings,
  };
}
