import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  ensureDir,
  formatFileTimestamp,
  formatUtcTimestamp,
  patternsOverlap,
  readJson,
  toPosixPath,
  withFileLock,
  writeJson,
} from './fs-utils.mjs';

export function getClaimsDir(gitCommonDir) {
  return path.join(gitCommonDir, 'harness', 'claims');
}

export function getAttemptsDir(gitCommonDir) {
  return path.join(gitCommonDir, 'harness', 'attempts');
}

export function getClaimPath(gitCommonDir, taskId) {
  const safeId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(getClaimsDir(gitCommonDir), `${safeId}.json`);
}

function withClaimsLock(gitCommonDir, fn, opts) {
  const lockPath = path.join(getClaimsDir(gitCommonDir), '.claim.lock');
  return withFileLock(lockPath, fn, opts);
}

export function isClaimExpired(claim, now = new Date()) {
  if (!claim || !claim.expires_at) return false;
  const exp = Date.parse(claim.expires_at);
  if (Number.isNaN(exp)) return false;
  return exp <= now.getTime();
}

function reapStaleClaimsUnlocked(gitCommonDir, { now = new Date() } = {}) {
  const dir = getClaimsDir(gitCommonDir);
  if (!fs.existsSync(dir)) return [];

  const reaped = [];
  const reapedDir = path.join(dir, '.reaped');

  for (const fname of fs.readdirSync(dir)) {
    if (!fname.endsWith('.json') || fname.startsWith('.')) continue;
    const abs = path.join(dir, fname);
    let claim;
    try {
      claim = readJson(abs);
    } catch {
      continue;
    }
    if (isClaimExpired(claim, now)) {
      ensureDir(reapedDir);
      const dest = path.join(reapedDir, `${fname.replace(/\.json$/, '')}-${formatFileTimestamp(now)}.json`);
      try {
        fs.renameSync(abs, dest);
      } catch {
        try {
          fs.unlinkSync(abs);
        } catch {
          // already removed concurrently
        }
      }
      reaped.push(claim);
    }
  }

  return reaped;
}

export function reapStaleClaims(gitCommonDir, { now = new Date() } = {}) {
  const dir = getClaimsDir(gitCommonDir);
  if (!fs.existsSync(dir)) return [];
  return withClaimsLock(gitCommonDir, () => reapStaleClaimsUnlocked(gitCommonDir, { now }));
}

export function listClaims(gitCommonDir, { includeExpired = false, now = new Date() } = {}) {
  const dir = getClaimsDir(gitCommonDir);
  if (!fs.existsSync(dir)) return [];
  const claims = [];
  for (const fname of fs.readdirSync(dir).sort()) {
    if (!fname.endsWith('.json') || fname.startsWith('.')) continue;
    const abs = path.join(dir, fname);
    try {
      const claim = readJson(abs);
      if (!claim) continue;
      const expired = isClaimExpired(claim, now);
      if (!includeExpired && expired) continue;
      claims.push({ ...claim, expired });
    } catch {
      // skip corrupt or concurrently removed file
    }
  }
  return claims;
}

export function getClaim(gitCommonDir, taskId, { now = new Date() } = {}) {
  const claimPath = getClaimPath(gitCommonDir, taskId);
  if (!fs.existsSync(claimPath)) return null;
  const claim = readJson(claimPath);
  if (!claim) return null;
  if (isClaimExpired(claim, now)) return null;
  return claim;
}

export function findFileOverlaps(allowedFilesA = [], allowedFilesB = []) {
  const overlaps = [];
  for (const a of allowedFilesA) {
    for (const b of allowedFilesB) {
      if (patternsOverlap(a, b)) {
        overlaps.push({ requested: toPosixPath(a), existing: toPosixPath(b) });
      }
    }
  }
  return overlaps;
}

export function acquireClaim(
  gitCommonDir,
  {
    taskId,
    agent = 'unknown',
    ide = 'cli',
    model = 'unknown',
    tier = 'T2',
    worktree,
    branch,
    pid = process.pid,
    allowedFiles = [],
    leaseTtlMinutes = 60,
    now = new Date(),
  },
) {
  if (!Number.isFinite(leaseTtlMinutes) || leaseTtlMinutes <= 0) {
    throw new Error(`Invalid lease TTL "${leaseTtlMinutes}". Expected a positive number of minutes.`);
  }
  return withClaimsLock(gitCommonDir, () => {
    const reaped = reapStaleClaimsUnlocked(gitCommonDir, { now });
    const claimPath = getClaimPath(gitCommonDir, taskId);

    // 1. Duplicate claim check
    if (fs.existsSync(claimPath)) {
      const existing = readJson(claimPath);
      const err = new Error(
        `Task "${taskId}" is already claimed by agent="${existing.agent}" (ide="${existing.ide}", model="${existing.model}", ` +
          `worktree="${existing.worktree}", branch="${existing.branch}", expires_at="${existing.expires_at}"). ` +
          `Wait for lease expiry or run \`harness task unlock ${taskId} --force\` if abandoned.`,
      );
      err.code = 'CLAIM_DUPLICATE';
      err.existingClaim = existing;
      throw err;
    }

    // 2. Parallel allowed_files overlap collision check
    const activeClaims = listClaims(gitCommonDir, { includeExpired: false, now });
    const normAllowed = allowedFiles.map(toPosixPath).filter(Boolean);
    for (const other of activeClaims) {
      if (other.task_id === taskId) continue;
      const overlaps = findFileOverlaps(normAllowed, other.allowed_files || []);
      if (overlaps.length > 0) {
        const pairStr = overlaps.map((o) => `"${o.requested}" <-> "${o.existing}"`).join(', ');
        const err = new Error(
          `Cannot claim "${taskId}": allowed_files overlap with active parallel claim "${other.task_id}" ` +
            `(agent="${other.agent}", ide="${other.ide}", worktree="${other.worktree}", branch="${other.branch}"). ` +
            `Conflicting paths: ${pairStr}. Wait until "${other.task_id}" finishes or split non-overlapping files in Tier 1.`,
        );
        err.code = 'CLAIM_OVERLAP';
        err.conflictingClaim = other;
        err.overlaps = overlaps;
        throw err;
      }
    }

    // 3. Atomic exclusive write (O_CREAT | O_EXCL)
    const claimedAt = formatUtcTimestamp(now);
    const expiresAt = formatUtcTimestamp(new Date(now.getTime() + leaseTtlMinutes * 60 * 1000));
    const existingAttempts = getAttemptState(gitCommonDir, taskId);

    const record = {
      task_id: taskId,
      agent,
      ide,
      model,
      tier,
      worktree: toPosixPath(worktree || process.cwd()),
      branch: branch || 'unknown',
      pid,
      allowed_files: normAllowed,
      claimed_at: claimedAt,
      heartbeat_at: claimedAt,
      expires_at: expiresAt,
      lease_ttl_minutes: leaseTtlMinutes,
      attempts: existingAttempts.attempts || 0,
      last_error_log: existingAttempts.last_error_log || null,
      status: 'active',
    };

    const fd = fs.openSync(claimPath, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify(record, null, 2) + '\n', 0, 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    return { claim: record, reaped };
  });
}

export function heartbeatClaim(gitCommonDir, taskId, { leaseTtlMinutes = null, now = new Date() } = {}) {
  return withClaimsLock(gitCommonDir, () => {
    const claimPath = getClaimPath(gitCommonDir, taskId);
    if (!fs.existsSync(claimPath)) {
      throw new Error(`No active claim found for task "${taskId}".`);
    }
    const claim = readJson(claimPath);
    if (isClaimExpired(claim, now)) {
      throw new Error(`Claim for task "${taskId}" already expired at ${claim.expires_at}. Re-claim the task.`);
    }
    const ttl = leaseTtlMinutes !== null && leaseTtlMinutes !== undefined ? leaseTtlMinutes : claim.lease_ttl_minutes || 60;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new Error(`Invalid lease TTL "${ttl}". Expected a positive number of minutes.`);
    }
    claim.heartbeat_at = formatUtcTimestamp(now);
    claim.expires_at = formatUtcTimestamp(new Date(now.getTime() + ttl * 60 * 1000));
    claim.lease_ttl_minutes = ttl;
    writeJson(claimPath, claim);
    return claim;
  });
}

export function unlockClaim(gitCommonDir, taskId, { force = false, worktree = null, now = new Date() } = {}) {
  return withClaimsLock(gitCommonDir, () => {
    const claimPath = getClaimPath(gitCommonDir, taskId);
    if (!fs.existsSync(claimPath)) {
      return { unlocked: false, reason: 'no_claim' };
    }
    const claim = readJson(claimPath);
    const expired = isClaimExpired(claim, now);
    const sameWorktree = worktree && toPosixPath(worktree).toLowerCase() === toPosixPath(claim.worktree).toLowerCase();

    if (!force && !expired && !sameWorktree) {
      throw new Error(
        `Refusing to unlock active claim for "${taskId}" held by worktree="${claim.worktree}" (agent="${claim.agent}"). ` +
          `Pass --force to override.`,
      );
    }

    fs.unlinkSync(claimPath);
    return { unlocked: true, previous: claim };
  });
}

export function getAttemptState(gitCommonDir, taskId) {
  const safeId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const attemptPath = path.join(getAttemptsDir(gitCommonDir), `${safeId}.json`);
  return readJson(attemptPath, { task_id: taskId, attempts: 0, last_error_log: null, updated_at: null });
}

export function recordVerifyFailureAttempt(
  gitCommonDir,
  taskId,
  { errorLogPath = null, makeErrorLogPath = null, now = new Date() } = {},
) {
  return withClaimsLock(gitCommonDir, () => {
    const attemptsDir = getAttemptsDir(gitCommonDir);
    ensureDir(attemptsDir);
    const safeId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const attemptPath = path.join(attemptsDir, `${safeId}.json`);

    const state = readJson(attemptPath, { task_id: taskId, attempts: 0, last_error_log: null });
    state.attempts = (Number(state.attempts) || 0) + 1;
    const resolvedLogPath = typeof makeErrorLogPath === 'function' ? makeErrorLogPath(state.attempts) : errorLogPath;
    state.last_error_log = resolvedLogPath;
    state.updated_at = formatUtcTimestamp(now);
    writeJson(attemptPath, state);

    const claimPath = getClaimPath(gitCommonDir, taskId);
    if (fs.existsSync(claimPath)) {
      const claim = readJson(claimPath);
      claim.attempts = state.attempts;
      claim.last_error_log = resolvedLogPath;
      claim.heartbeat_at = formatUtcTimestamp(now);
      atomicWriteFile(claimPath, JSON.stringify(claim, null, 2) + '\n');
    }

    return state;
  });
}

export function updateClaimStatus(gitCommonDir, taskId, status, extra = {}) {
  return withClaimsLock(gitCommonDir, () => {
    const claimPath = getClaimPath(gitCommonDir, taskId);
    if (!fs.existsSync(claimPath)) return null;
    const claim = readJson(claimPath);
    claim.status = status;
    Object.assign(claim, extra);
    writeJson(claimPath, claim);
    return claim;
  });
}

export function resetAttempts(gitCommonDir, taskId) {
  return withClaimsLock(gitCommonDir, () => {
    const safeId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const attemptPath = path.join(getAttemptsDir(gitCommonDir), `${safeId}.json`);
    if (fs.existsSync(attemptPath)) {
      fs.unlinkSync(attemptPath);
    }
    const claimPath = getClaimPath(gitCommonDir, taskId);
    if (fs.existsSync(claimPath)) {
      const claim = readJson(claimPath);
      claim.attempts = 0;
      writeJson(claimPath, claim);
    }
  });
}
