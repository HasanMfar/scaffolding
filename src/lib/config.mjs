import path from 'node:path';
import fs from 'node:fs';
import { readJson, writeJson } from './fs-utils.mjs';

export const DEFAULT_CONFIG = {
  version: 1,
  baseBranch: 'main',
  maxAgentsLines: 99,
  diffBudgetLines: 150,
  maxRetries: 3,
  leaseTtlMinutes: 60,
  worktreePortBase: 3000,
  worktreePortStep: 100,
  allowDirectStateEditsOnFeatureBranch: false,
  highRiskPaths: [
    '**/auth/**',
    '**/migrations/**',
    '**/crypto/**',
    '**/*prod*',
    '**/*.pem',
    '**/*.key',
    '.env',
    '.env.*',
    '**/.env',
    '**/.env.*',
    '.github/workflows/**',
  ],
  ruleTargets: [
    'CLAUDE.md',
    '.cursor/rules/harness.mdc',
    '.windsurfrules',
    '.github/copilot-instructions.md',
    'GEMINI.md',
  ],
  commands: {
    checkFast: [],
    checkDone: [],
  },
  harnessArtifactGlobs: [
    '.harness/events/**',
    '.harness/history/**',
    '.harness/packets/**',
    '.harness/logs/**',
    '.harness.worktree.json',
    '.env.worktree',
  ],
};

export function getConfigPath(repoRoot) {
  return path.join(repoRoot, '.harness', 'config.json');
}

export function loadConfig(repoRoot) {
  const cfgPath = getConfigPath(repoRoot);
  const raw = readJson(cfgPath, {});
  const merged = {
    ...DEFAULT_CONFIG,
    ...raw,
    commands: {
      ...DEFAULT_CONFIG.commands,
      ...(raw && raw.commands ? raw.commands : {}),
    },
  };
  if (typeof merged.maxRetries !== 'number' || merged.maxRetries < 1) {
    merged.maxRetries = DEFAULT_CONFIG.maxRetries;
  }
  if (typeof merged.diffBudgetLines !== 'number' || merged.diffBudgetLines < 1) {
    merged.diffBudgetLines = DEFAULT_CONFIG.diffBudgetLines;
  }
  if (typeof merged.maxAgentsLines !== 'number' || merged.maxAgentsLines < 10) {
    merged.maxAgentsLines = DEFAULT_CONFIG.maxAgentsLines;
  }
  return merged;
}

export function saveConfig(repoRoot, config) {
  const cfgPath = getConfigPath(repoRoot);
  writeJson(cfgPath, config);
  return cfgPath;
}

export function detectDefaultCommands(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = readJson(pkgPath, {});
    const scripts = pkg && pkg.scripts ? pkg.scripts : {};
    const checkFast = [];
    const checkDone = [];
    if (scripts['check-fast']) {
      checkFast.push('npm run check-fast');
    } else if (scripts.lint) {
      checkFast.push('npm run lint');
    }
    if (scripts['check-done']) {
      checkDone.push('npm run check-done');
    } else if (scripts.test && !String(scripts.test).includes('no test specified')) {
      checkDone.push('npm test');
    }
    return { checkFast, checkDone };
  }
  return { checkFast: [], checkDone: [] };
}
