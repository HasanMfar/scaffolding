import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  copyRecursive,
  ensureDir,
  formatUtcTimestamp,
  normalizeNewlines,
  readJson,
  toPosixPath,
  withFileLock,
  writeJson,
} from './fs-utils.mjs';
import {
  checkWindowsWslGuard,
  getRepoContext,
  listWorktrees,
  refExists,
  runGit,
} from './git.mjs';
import { loadConfig } from './config.mjs';
import { getClaim, listClaims, updateClaimTarget } from './claims.mjs';

export function getWorktreeRegistryPath(gitCommonDir) {
  return path.join(gitCommonDir, 'harness', 'worktrees.json');
}

function loadRegistry(gitCommonDir) {
  return readJson(getWorktreeRegistryPath(gitCommonDir), { version: 1, slots: {} });
}

function saveRegistry(gitCommonDir, reg) {
  const regPath = getWorktreeRegistryPath(gitCommonDir);
  ensureDir(path.dirname(regPath));
  writeJson(regPath, reg);
}

function normalizeWorktreeKey(p) {
  let resolved = path.resolve(p);
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native(resolved);
    }
  } catch {
    // fallback to path.resolve if realpath fails
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function withWorktreeLock(gitCommonDir, fn) {
  const lockPath = path.join(gitCommonDir, 'harness', 'worktrees.lock');
  return withFileLock(lockPath, fn);
}

export function allocateSlot(gitCommonDir, worktreePath, { existingWorktrees, basePort = 3000, portStep = 100, branch = null, taskId = null } = {}) {
  return withWorktreeLock(gitCommonDir, () => {
    const reg = loadRegistry(gitCommonDir);
    const liveKeys = new Set((existingWorktrees || []).map((w) => normalizeWorktreeKey(w.path)));
    const newKey = normalizeWorktreeKey(worktreePath);
    liveKeys.add(newKey);

    // Prune dead worktree entries
    for (const key of Object.keys(reg.slots)) {
      if (!liveKeys.has(key)) {
        delete reg.slots[key];
      }
    }

    if (reg.slots[newKey]) {
      return reg.slots[newKey];
    }

    const usedSlots = new Set(Object.values(reg.slots).map((s) => s.slot));
    let slot = 1;
    while (usedSlots.has(slot)) {
      slot += 1;
    }

    const port = basePort + slot * portStep;
    const entry = {
      path: toPosixPath(path.resolve(worktreePath)),
      slot,
      port,
      api_port: port + 10,
      db_port: 5432 + slot,
      branch,
      task_id: taskId,
      created_at: formatUtcTimestamp(),
    };

    reg.slots[newKey] = entry;
    saveRegistry(gitCommonDir, reg);
    return entry;
  });
}

export function releaseSlot(gitCommonDir, worktreePath) {
  return withWorktreeLock(gitCommonDir, () => {
    const reg = loadRegistry(gitCommonDir);
    const key = normalizeWorktreeKey(worktreePath);
    if (reg.slots[key]) {
      delete reg.slots[key];
      saveRegistry(gitCommonDir, reg);
    }
  });
}

export function copyWorktreeIncludes(mainWorktree, targetWorktree) {
  const includeFile = path.join(mainWorktree, '.worktreeinclude');
  const copied = [];
  const skipped = [];

  if (!fs.existsSync(includeFile)) {
    return { copied, skipped };
  }

  const lines = normalizeNewlines(fs.readFileSync(includeFile, 'utf8'))
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  const resolvedMain = path.resolve(mainWorktree);
  const resolvedTarget = path.resolve(targetWorktree);
  const normMainPrefix = normalizeWorktreeKey(resolvedMain) + path.sep;

  for (const relEntry of lines) {
    const cleanRel = toPosixPath(relEntry);
    if (
      !cleanRel ||
      path.isAbsolute(relEntry) ||
      cleanRel.startsWith('/') ||
      /^[a-zA-Z]:/.test(cleanRel) ||
      cleanRel.split('/').includes('..')
    ) {
      skipped.push({ entry: relEntry, reason: 'unsafe relative path' });
      continue;
    }

    const src = path.resolve(resolvedMain, cleanRel);
    const dst = path.resolve(resolvedTarget, cleanRel);
    const normSrc = normalizeWorktreeKey(src);

    if (!normSrc.startsWith(normMainPrefix) && normSrc !== normalizeWorktreeKey(resolvedMain)) {
      skipped.push({ entry: relEntry, reason: 'path traversal blocked' });
      continue;
    }

    if (!fs.existsSync(src)) {
      skipped.push({ entry: relEntry, reason: 'not present in main worktree' });
      continue;
    }

    copyRecursive(src, dst);
    copied.push(cleanRel);
  }

  return { copied, skipped };
}

export function addWorktree(
  cwd,
  {
    name,
    branch = null,
    baseRef = null,
    targetDir = null,
    taskId = null,
    allowCrossFs = false,
  },
) {
  if (!name) {
    throw new Error('Worktree name or task ID is required: `harness worktree add <name-or-task-id>`.');
  }

  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);

  if (!allowCrossFs) {
    const repoGuard = checkWindowsWslGuard(ctx.repoRoot);
    if (!repoGuard.ok) throw new Error(repoGuard.reason);
  }

  const safeName = String(name).replace(/[^a-zA-Z0-9._-]/g, '-');
  const repoParent = path.dirname(ctx.mainWorktree);
  const repoBaseName = path.basename(ctx.mainWorktree);
  const resolvedTarget = targetDir
    ? path.resolve(cwd, targetDir)
    : path.join(repoParent, `${repoBaseName}-${safeName}`);

  if (!allowCrossFs) {
    const targetGuard = checkWindowsWslGuard(resolvedTarget);
    if (!targetGuard.ok) throw new Error(targetGuard.reason);
  }

  const branchName = branch || `agent/${safeName}`;
  const branchAlreadyExists = refExists(ctx.repoRoot, `refs/heads/${branchName}`);
  const startPoint = baseRef || (refExists(ctx.repoRoot, cfg.baseBranch) ? cfg.baseBranch : 'HEAD');

  const gitArgs = branchAlreadyExists
    ? ['worktree', 'add', resolvedTarget, branchName]
    : ['worktree', 'add', '-b', branchName, resolvedTarget, startPoint];

  runGit(gitArgs, { cwd: ctx.repoRoot });

  // Ensure Windows-safe core.symlinks = false in this repo
  runGit(['config', 'core.symlinks', 'false'], { cwd: resolvedTarget, allowFailure: true });

  const existingWorktrees = listWorktrees(ctx.repoRoot);
  const slotInfo = allocateSlot(ctx.gitCommonDir, resolvedTarget, {
    existingWorktrees,
    basePort: cfg.worktreePortBase,
    portStep: cfg.worktreePortStep,
    branch: branchName,
    taskId: taskId || name,
  });

  // Copy .worktreeinclude entries (.env, etc.)
  const includeResult = copyWorktreeIncludes(ctx.mainWorktree, resolvedTarget);
  slotInfo.copied_includes = includeResult.copied;

  // Write local worktree metadata & deterministic port env file (gitignored)
  writeJson(path.join(resolvedTarget, '.harness.worktree.json'), slotInfo);
  const envWorktreeLines = [
    '# Generated by `harness worktree add` (deterministic per-worktree port offsets)',
    `HARNESS_WORKTREE_SLOT=${slotInfo.slot}`,
    `HARNESS_WORKTREE_BRANCH=${branchName}`,
    `HARNESS_TASK_ID=${slotInfo.task_id || ''}`,
    `PORT=${slotInfo.port}`,
    `API_PORT=${slotInfo.api_port}`,
    `DB_PORT=${slotInfo.db_port}`,
    '',
  ];
  atomicWriteFile(path.join(resolvedTarget, '.env.worktree'), envWorktreeLines.join('\n'));

  // If this task already had a claim stuck on the main worktree, retarget it to the new linked worktree automatically.
  let retargetedClaim = false;
  const resolvedTaskId = taskId || name;
  if (resolvedTaskId) {
    const existingClaim = getClaim(ctx.gitCommonDir, resolvedTaskId);
    if (existingClaim && normalizeWorktreeKey(existingClaim.worktree) === normalizeWorktreeKey(ctx.mainWorktree)) {
      updateClaimTarget(ctx.gitCommonDir, resolvedTaskId, {
        worktree: resolvedTarget,
        branch: branchName,
      });
      retargetedClaim = true;
    }
  }

  return {
    worktreePath: resolvedTarget,
    branch: branchName,
    slot: slotInfo,
    includes: includeResult,
    retargetedClaim,
  };
}

export function listWorktreesWithMeta(cwd) {
  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);
  const worktrees = listWorktrees(ctx.repoRoot);
  const reg = loadRegistry(ctx.gitCommonDir);
  const claims = listClaims(ctx.gitCommonDir);

  return worktrees.map((wt, index) => {
    const key = normalizeWorktreeKey(wt.path);
    const slotInfo =
      reg.slots[key] ||
      (index === 0
        ? { slot: 0, port: cfg.worktreePortBase, api_port: cfg.worktreePortBase + 10, db_port: 5432 }
        : { slot: null, port: null, api_port: null, db_port: null });

    const wtClaims = claims.filter((c) => normalizeWorktreeKey(c.worktree) === key);

    return {
      path: wt.path,
      branch: wt.branch || (wt.detached ? '(detached)' : '(bare)'),
      head: wt.head ? wt.head.slice(0, 7) : null,
      isMain: index === 0,
      slot: slotInfo.slot,
      port: slotInfo.port,
      activeClaims: wtClaims.map((c) => `${c.task_id} (${c.agent}/${c.ide})`),
    };
  });
}

export function removeWorktree(cwd, nameOrPath, { force = false } = {}) {
  if (!nameOrPath) {
    throw new Error('Worktree name or path is required: `harness worktree remove <name-or-path>`.');
  }
  const ctx = getRepoContext(cwd);
  const worktrees = listWorktrees(ctx.repoRoot);

  // Resolve target by exact path, exact basename/generated-name/branch match first, then suffix fallback
  const candidateResolved = path.resolve(cwd, nameOrPath);
  const candidateKey = normalizeWorktreeKey(candidateResolved);
  const lowerInput = String(nameOrPath).toLowerCase();
  const safeInput = String(nameOrPath).replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase();
  const mainBase = path.basename(ctx.mainWorktree).toLowerCase();
  const linkedWorktrees = worktrees.slice(1);

  const match =
    linkedWorktrees.find((wt) => {
      const wtKey = normalizeWorktreeKey(wt.path);
      const wtBase = path.basename(wt.path).toLowerCase();
      if (wtKey === candidateKey) return true;
      if (wtBase === lowerInput || wtBase === `${mainBase}-${safeInput}`) return true;
      if (wt.branch && (wt.branch.toLowerCase() === lowerInput || wt.branch.toLowerCase() === `agent/${safeInput}`)) {
        return true;
      }
      return false;
    }) ||
    linkedWorktrees.find((wt) => path.basename(wt.path).toLowerCase().endsWith(`-${safeInput}`));

  if (!match) {
    throw new Error(`Could not find linked worktree matching "${nameOrPath}". Run \`harness worktree list\`.`);
  }

  // Check active claims in that worktree
  const claims = listClaims(ctx.gitCommonDir);
  const wtKey = normalizeWorktreeKey(match.path);
  const blockingClaims = claims.filter((c) => normalizeWorktreeKey(c.worktree) === wtKey);
  if (blockingClaims.length > 0 && !force) {
    throw new Error(
      `Refusing to remove worktree "${match.path}": active claim(s) exist (${blockingClaims
        .map((c) => c.task_id)
        .join(', ')}). Unlock claims first or pass --force.`,
    );
  }

  let useForce = Boolean(force);
  if (!useForce) {
    // Allow clean removal if the ONLY untracked files are copied .worktreeinclude entries
    const statusRes = runGit(['status', '--porcelain', '--untracked-files=all'], { cwd: match.path, allowFailure: true });
    if (statusRes.ok && statusRes.stdout.trim()) {
      const meta = readJson(path.join(match.path, '.harness.worktree.json'), {});
      const copiedIncludes = (meta && Array.isArray(meta.copied_includes) ? meta.copied_includes : []).map(toPosixPath);
      const dirtyLines = statusRes.stdout
        .split('\n')
        .map((l) => l.trimEnd())
        .filter(Boolean);
      const allAreCopiedIncludes =
        dirtyLines.length > 0 &&
        dirtyLines.every((line) => {
          if (!line.startsWith('?? ')) return false;
          const fileRel = toPosixPath(line.slice(3).replace(/^"|"$/g, ''));
          return copiedIncludes.some((inc) => fileRel === inc || fileRel.startsWith(inc + '/'));
        });
      if (allAreCopiedIncludes) {
        useForce = true;
      }
    }
  }

  const args = useForce ? ['worktree', 'remove', '--force', match.path] : ['worktree', 'remove', match.path];
  runGit(args, { cwd: ctx.repoRoot });
  releaseSlot(ctx.gitCommonDir, match.path);

  return { removedPath: match.path, branch: match.branch };
}

export function pruneWorktrees(cwd, { removeDetached = false, force = false } = {}) {
  const ctx = getRepoContext(cwd);
  const gitPrune = runGit(['worktree', 'prune', '-v'], { cwd: ctx.repoRoot, allowFailure: true });
  const liveWorktrees = listWorktrees(ctx.repoRoot);
  const claims = listClaims(ctx.gitCommonDir);
  const removedDetached = [];
  const skippedDetached = [];

  if (removeDetached) {
    for (const wt of liveWorktrees.slice(1)) {
      if (!wt.detached) continue;
      const wtKey = normalizeWorktreeKey(wt.path);
      const hasClaim = claims.some((c) => normalizeWorktreeKey(c.worktree) === wtKey);
      if (hasClaim && !force) {
        skippedDetached.push({ path: wt.path, reason: 'active claim' });
        continue;
      }
      const st = runGit(['status', '--porcelain'], { cwd: wt.path, allowFailure: true });
      const isDirty = st.ok && st.stdout.trim().length > 0;
      if (isDirty && !force) {
        skippedDetached.push({ path: wt.path, reason: 'dirty working tree' });
        continue;
      }
      const rmArgs = force ? ['worktree', 'remove', '--force', wt.path] : ['worktree', 'remove', wt.path];
      const rmRes = runGit(rmArgs, { cwd: ctx.repoRoot, allowFailure: true });
      if (rmRes.ok) {
        releaseSlot(ctx.gitCommonDir, wt.path);
        removedDetached.push(wt.path);
      } else {
        skippedDetached.push({ path: wt.path, reason: rmRes.stderr || rmRes.stdout });
      }
    }
  } else {
    for (const wt of liveWorktrees.slice(1)) {
      if (wt.detached) {
        skippedDetached.push({ path: wt.path, reason: 'detached HEAD (pass --detached to remove clean ones)' });
      }
    }
  }

  // Prune dead slot entries from worktrees.json registry
  const remainingLive = listWorktrees(ctx.repoRoot);
  const liveKeys = new Set(remainingLive.map((w) => normalizeWorktreeKey(w.path)));
  const prunedSlots = withWorktreeLock(ctx.gitCommonDir, () => {
    const reg = loadRegistry(ctx.gitCommonDir);
    const removed = [];
    for (const key of Object.keys(reg.slots)) {
      if (!liveKeys.has(key)) {
        removed.push(reg.slots[key].path || key);
        delete reg.slots[key];
      }
    }
    if (removed.length > 0) saveRegistry(ctx.gitCommonDir, reg);
    return removed;
  });

  return {
    gitOutput: (gitPrune.stdout || gitPrune.stderr || '').trim(),
    prunedSlots,
    removedDetached,
    skippedDetached,
  };
}
