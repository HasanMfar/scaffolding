import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  ensureDir,
  normalizeNewlines,
  toPosixPath,
  writeJson,
} from './fs-utils.mjs';
import { getRepoContext, isGitRepo, runGit } from './git.mjs';
import { DEFAULT_CONFIG, detectDefaultCommands, getConfigPath, saveConfig } from './config.mjs';
import { createEmptyTasksDoc } from './tasks.mjs';
import { syncRules } from './rules.mjs';
import { installGitHooks } from './hooks.mjs';
import {
  renderAgentsMd,
  renderDecisionsMd,
  renderDocsArchitectureMd,
  renderDocsTestingMd,
  renderDocsTiersMd,
  renderHistoryMd,
  renderPlanMd,
  renderWorktreeInclude,
} from '../templates/templates.mjs';

const GITIGNORE_ENTRIES = [
  '.env',
  '.env.local',
  '.env.worktree',
  '.harness.worktree.json',
  '.harness/logs/',
  '.harness/packets/',
];

function ensureGitignoreEntries(repoRoot) {
  const giPath = path.join(repoRoot, '.gitignore');
  const existing = fs.existsSync(giPath) ? normalizeNewlines(fs.readFileSync(giPath, 'utf8')) : '';
  const lines = existing.split('\n').map((l) => l.trim());
  const missing = GITIGNORE_ENTRIES.filter((entry) => !lines.includes(entry));
  if (missing.length === 0) return false;

  const prefix = existing && !existing.endsWith('\n') ? existing + '\n' : existing;
  const block = (prefix ? '\n' : '') + '# Multi-Agent Coding Harness ephemeral files\n' + missing.join('\n') + '\n';
  atomicWriteFile(giPath, prefix + block);
  return true;
}

export function initRepo(cwd, { projectName = null, force = false, skipHooks = false, baseBranch = null } = {}) {
  const repoRoot = isGitRepo(cwd) ? getRepoContext(cwd).repoRoot : path.resolve(cwd);
  const name = projectName || path.basename(repoRoot);

  if (isGitRepo(repoRoot)) {
    runGit(['config', 'core.symlinks', 'false'], { cwd: repoRoot, allowFailure: true });
  }

  const created = [];
  const skipped = [];

  function writeIfNeeded(relPath, content) {
    const abs = path.join(repoRoot, relPath);
    if (fs.existsSync(abs) && !force) {
      skipped.push(toPosixPath(relPath));
      return false;
    }
    atomicWriteFile(abs, content);
    created.push(toPosixPath(relPath));
    return true;
  }

  writeIfNeeded('AGENTS.md', renderAgentsMd({ projectName: name }));
  writeIfNeeded('PLAN.md', renderPlanMd({ projectName: name }));
  writeIfNeeded('HISTORY.md', renderHistoryMd());
  writeIfNeeded('DECISIONS.md', renderDecisionsMd());
  writeIfNeeded('docs/tiers.md', renderDocsTiersMd());
  writeIfNeeded('docs/architecture.md', renderDocsArchitectureMd());
  writeIfNeeded('docs/testing.md', renderDocsTestingMd());
  writeIfNeeded('.worktreeinclude', renderWorktreeInclude());

  const tasksPath = path.join(repoRoot, 'tasks.json');
  if (!fs.existsSync(tasksPath) || force) {
    writeJson(tasksPath, createEmptyTasksDoc());
    created.push('tasks.json');
  } else {
    skipped.push('tasks.json');
  }

  const cfgPath = getConfigPath(repoRoot);
  if (!fs.existsSync(cfgPath) || force) {
    const detected = detectDefaultCommands(repoRoot);
    const detectedBranch = baseBranch || (isGitRepo(repoRoot) ? getRepoContext(repoRoot).branch : 'main') || 'main';
    const cfg = {
      ...DEFAULT_CONFIG,
      baseBranch: detectedBranch === 'HEAD' ? 'main' : detectedBranch,
      commands: detected,
    };
    saveConfig(repoRoot, cfg);
    created.push('.harness/config.json');
  } else {
    skipped.push('.harness/config.json');
  }

  ensureDir(path.join(repoRoot, '.harness', 'events'));
  ensureDir(path.join(repoRoot, '.harness', 'history'));
  ensureDir(path.join(repoRoot, '.agents', 'skills'));

  const gitignoreUpdated = ensureGitignoreEntries(repoRoot);
  if (gitignoreUpdated) created.push('.gitignore');

  const ruleSync = syncRules(repoRoot, { checkOnly: false });

  let hooksInstalled = null;
  if (!skipHooks && isGitRepo(repoRoot)) {
    hooksInstalled = installGitHooks(repoRoot);
  }

  return {
    repoRoot,
    created,
    skipped,
    ruleSync,
    hooksInstalled,
  };
}
