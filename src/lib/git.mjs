import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { toPosixPath, normalizeNewlines } from './fs-utils.mjs';

export function runGit(args, { cwd = process.cwd(), allowFailure = false } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 20 * 1024 * 1024,
    });
    return { ok: true, status: 0, stdout: normalizeNewlines(stdout).trimEnd(), stderr: '' };
  } catch (err) {
    const res = {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: err.stdout ? normalizeNewlines(err.stdout.toString('utf8')).trimEnd() : '',
      stderr: err.stderr ? normalizeNewlines(err.stderr.toString('utf8')).trimEnd() : err.message,
    };
    if (allowFailure) return res;
    const error = new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    error.gitResult = res;
    throw error;
  }
}

export function isGitRepo(cwd = process.cwd()) {
  const res = runGit(['rev-parse', '--is-inside-work-tree'], { cwd, allowFailure: true });
  return res.ok && res.stdout.trim() === 'true';
}

export function getRepoContext(cwd = process.cwd()) {
  if (!isGitRepo(cwd)) {
    throw new Error(`Not inside a Git repository: ${cwd}`);
  }
  const topRes = runGit(['rev-parse', '--show-toplevel'], { cwd });
  const repoRoot = path.resolve(topRes.stdout.trim());

  const gitDirRes = runGit(['rev-parse', '--git-dir'], { cwd: repoRoot });
  const gitDir = path.resolve(repoRoot, gitDirRes.stdout.trim());

  const commonDirRes = runGit(['rev-parse', '--git-common-dir'], { cwd: repoRoot });
  const gitCommonDir = path.resolve(repoRoot, commonDirRes.stdout.trim());

  const branchRes = runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoRoot, allowFailure: true });
  const branch = branchRes.ok
    ? branchRes.stdout.trim()
    : runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, allowFailure: true }).stdout.trim() || 'HEAD';

  const headRes = runGit(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, allowFailure: true });
  const headCommit = headRes.ok ? headRes.stdout.trim() : null;

  const worktrees = listWorktrees(repoRoot);
  const mainWorktree = worktrees.length > 0 ? worktrees[0].path : repoRoot;

  return {
    repoRoot,
    gitDir,
    gitCommonDir,
    branch,
    headCommit,
    mainWorktree,
    isLinkedWorktree: path.resolve(gitDir) !== path.resolve(gitCommonDir),
  };
}

export function listWorktrees(cwd = process.cwd()) {
  const res = runGit(['worktree', 'list', '--porcelain'], { cwd, allowFailure: true });
  if (!res.ok || !res.stdout) return [];
  const entries = [];
  let current = null;
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: path.resolve(line.slice('worktree '.length).trim()), head: null, branch: null, bare: false, detached: false };
    } else if (current) {
      if (line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      } else if (line === 'bare') {
        current.bare = true;
      } else if (line === 'detached') {
        current.detached = true;
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Windows/WSL single-side guard:
 * Prevents mixing Windows-side and WSL-side filesystems across worktrees/agents
 * (which breaks file locking, line endings, Git index performance, and path normalization).
 */
export function checkWindowsWslGuard(
  targetPath,
  {
    platform = process.platform,
    env = process.env,
    procVersion = null,
  } = {},
) {
  const raw = String(targetPath || '');
  const isWslEnv =
    platform === 'linux' &&
    Boolean(
      env.WSL_DISTRO_NAME ||
        env.WSL_INTEROP ||
        (procVersion !== null
          ? /microsoft|wsl/i.test(procVersion)
          : (() => {
              try {
                return /microsoft|wsl/i.test(fs.readFileSync('/proc/version', 'utf8'));
              } catch {
                return false;
              }
            })()),
    );

  if (isWslEnv && /^\/mnt\/[a-zA-Z](\/|$)/.test(raw)) {
    return {
      ok: false,
      reason:
        `Cross-OS filesystem detected (WSL accessing Windows mount "${raw}"). ` +
        `Windows/WSL single-side rule: keep repo, worktrees, and agents either all native Windows OR all inside WSL Linux filesystem (~/...). ` +
        `Pass --allow-cross-fs to override intentionally.`,
    };
  }

  if (platform === 'win32' && /^(\\\\|\/\/)wsl(\.localhost|\$)/i.test(raw)) {
    return {
      ok: false,
      reason:
        `Cross-OS filesystem detected (Windows accessing WSL UNC path "${raw}"). ` +
        `Windows/WSL single-side rule: run harness inside WSL for WSL-hosted repos, or move the repo to native Windows NTFS. ` +
        `Pass --allow-cross-fs to override intentionally.`,
    };
  }

  return { ok: true, reason: null };
}

export function refExists(repoRoot, ref) {
  if (!ref) return false;
  const res = runGit(['rev-parse', '--verify', '--quiet', ref], { cwd: repoRoot, allowFailure: true });
  return res.ok;
}

export function resolveCompareBase(repoRoot, { baseRef = null, baseBranch = 'main' } = {}) {
  const headExists = refExists(repoRoot, 'HEAD');
  if (!headExists) return null;

  if (baseRef) {
    if (!refExists(repoRoot, baseRef)) {
      throw new Error(`Specified base ref does not exist: ${baseRef}`);
    }
    const mb = runGit(['merge-base', baseRef, 'HEAD'], { cwd: repoRoot, allowFailure: true });
    return mb.ok ? mb.stdout.trim() : baseRef;
  }

  const branchRes = runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: repoRoot, allowFailure: true });
  const currentBranch = branchRes.ok ? branchRes.stdout.trim() : null;

  if (currentBranch && currentBranch !== baseBranch && refExists(repoRoot, baseBranch)) {
    const mb = runGit(['merge-base', baseBranch, 'HEAD'], { cwd: repoRoot, allowFailure: true });
    if (mb.ok && mb.stdout.trim()) {
      return mb.stdout.trim();
    }
  }

  return 'HEAD';
}

export function getFileAtRef(repoRoot, ref, relPosixPath) {
  if (!ref) return null;
  const res = runGit(['show', `${ref}:${relPosixPath}`], { cwd: repoRoot, allowFailure: true });
  if (!res.ok) return null;
  return res.stdout;
}

export function getUntrackedFiles(repoRoot) {
  const res = runGit(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split('\n')
    .map((line) => toPosixPath(line))
    .filter(Boolean);
}

export function getStagedFiles(repoRoot, { diffFilter = null } = {}) {
  const args = ['-c', 'core.quotepath=false', 'diff', '--cached', '--no-renames', '--name-only'];
  if (diffFilter) args.push(`--diff-filter=${diffFilter}`);
  const res = runGit(args, { cwd: repoRoot, allowFailure: true });
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split('\n')
    .map((line) => toPosixPath(line))
    .filter(Boolean);
}

export function getStagedFileBuffer(repoRoot, relPosixPath) {
  try {
    return execFileSync('git', ['show', `:${toPosixPath(relPosixPath)}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Computes complete diff stats + raw unified diff relative to compareBase (including staged, unstaged, and untracked files).
 */
export function inspectChanges(repoRoot, { compareBase = null, ignorePatterns = [] } = {}) {
  const isIgnored = (p) => ignorePatterns.some((fn) => fn(p));

  const nameStatusMap = new Map();
  const numstatMap = new Map();
  let diffChunks = [];

  if (compareBase) {
    const nsRes = runGit(['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-status', compareBase], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (nsRes.ok && nsRes.stdout) {
      for (const line of nsRes.stdout.split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        const status = parts[0];
        const filePath = toPosixPath(parts.slice(1).join('\t'));
        if (!isIgnored(filePath)) {
          nameStatusMap.set(filePath, status);
        }
      }
    }

    const statRes = runGit(['-c', 'core.quotepath=false', 'diff', '--no-renames', '--numstat', compareBase], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (statRes.ok && statRes.stdout) {
      for (const line of statRes.stdout.split('\n')) {
        if (!line.trim()) continue;
        const [addedRaw, deletedRaw, ...rest] = line.split('\t');
        const filePath = toPosixPath(rest.join('\t'));
        if (isIgnored(filePath)) continue;
        const added = addedRaw === '-' ? 0 : Number.parseInt(addedRaw, 10) || 0;
        const deleted = deletedRaw === '-' ? 0 : Number.parseInt(deletedRaw, 10) || 0;
        numstatMap.set(filePath, { added, deleted });
      }
    }

    const diffRes = runGit(['-c', 'core.quotepath=false', 'diff', '--no-renames', compareBase], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (diffRes.ok && diffRes.stdout) {
      diffChunks.push(diffRes.stdout);
    }
  } else {
    // No commits yet: inspect staged files
    const stagedRes = runGit(['-c', 'core.quotepath=false', 'diff', '--cached', '--no-renames', '--name-status'], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (stagedRes.ok && stagedRes.stdout) {
      for (const line of stagedRes.stdout.split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        const filePath = toPosixPath(parts.slice(1).join('\t'));
        if (!isIgnored(filePath)) {
          nameStatusMap.set(filePath, parts[0]);
        }
      }
    }
    const statRes = runGit(['-c', 'core.quotepath=false', 'diff', '--cached', '--no-renames', '--numstat'], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (statRes.ok && statRes.stdout) {
      for (const line of statRes.stdout.split('\n')) {
        if (!line.trim()) continue;
        const [addedRaw, deletedRaw, ...rest] = line.split('\t');
        const filePath = toPosixPath(rest.join('\t'));
        if (isIgnored(filePath)) continue;
        const added = addedRaw === '-' ? 0 : Number.parseInt(addedRaw, 10) || 0;
        const deleted = deletedRaw === '-' ? 0 : Number.parseInt(deletedRaw, 10) || 0;
        numstatMap.set(filePath, { added, deleted });
      }
    }
    const diffRes = runGit(['-c', 'core.quotepath=false', 'diff', '--cached', '--no-renames'], {
      cwd: repoRoot,
      allowFailure: true,
    });
    if (diffRes.ok && diffRes.stdout) {
      diffChunks.push(diffRes.stdout);
    }
  }

  // Include untracked files so agents cannot hide new files or bypass diff budget
  const untracked = getUntrackedFiles(repoRoot).filter((p) => !isIgnored(p));
  for (const relPath of untracked) {
    if (!nameStatusMap.has(relPath)) {
      nameStatusMap.set(relPath, '??');
    }
    const absPath = path.join(repoRoot, relPath);
    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      const buf = fs.readFileSync(absPath);
      if (buf.includes(0)) {
        numstatMap.set(relPath, { added: 0, deleted: 0 });
        diffChunks.push(
          [
            `diff --git a/${relPath} b/${relPath}`,
            'new file mode 100644',
            `Binary files /dev/null and b/${relPath} differ`,
          ].join('\n'),
        );
      } else {
        const content = normalizeNewlines(buf.toString('utf8'));
        const lines = content.length === 0 ? [] : content.split('\n');
        const lineCount = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
        numstatMap.set(relPath, { added: lineCount, deleted: 0 });
        diffChunks.push(
          [
            `diff --git a/${relPath} b/${relPath}`,
            'new file mode 100644',
            '--- /dev/null',
            `+++ b/${relPath}`,
            `@@ -0,0 +1,${lineCount} @@`,
            ...lines.slice(0, lineCount).map((l) => `+${l}`),
          ].join('\n'),
        );
      }
    }
  }

  const allChanged = Array.from(nameStatusMap.keys()).sort();
  const newFiles = allChanged.filter((f) => {
    const st = nameStatusMap.get(f);
    return st === 'A' || st === '??';
  });
  const deletedFiles = allChanged.filter((f) => nameStatusMap.get(f) === 'D');

  let addedLines = 0;
  let deletedLines = 0;
  const perFileStats = {};
  for (const f of allChanged) {
    const stat = numstatMap.get(f) || { added: 0, deleted: 0 };
    addedLines += stat.added;
    deletedLines += stat.deleted;
    perFileStats[f] = { status: nameStatusMap.get(f), ...stat };
  }

  return {
    compareBase,
    allChanged,
    newFiles,
    deletedFiles,
    untracked,
    addedLines,
    deletedLines,
    totalChangedLines: addedLines + deletedLines,
    perFileStats,
    diffText: diffChunks.join('\n\n'),
  };
}
