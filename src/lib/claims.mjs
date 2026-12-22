import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  ensureDir,
  formatFileTimestamp,
  formatUtcTimestamp,
  getModelFamily,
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
    const record = buildClaimRecord(gitCommonDir, {
      taskId,
      agent,
      ide,
      model,
      tier,
      worktree,
      branch,
      pid,
      allowedFiles: normAllowed,
      leaseTtlMinutes,
      now,
    });

    writeNewClaimExclusive(claimPath, record);
    return { claim: record, reaped };
  });
}

function buildClaimRecord(
  gitCommonDir,
  { taskId, agent, ide, model, tier, worktree, branch, pid, allowedFiles, leaseTtlMinutes, now },
) {
  const claimedAt = formatUtcTimestamp(now);
  const expiresAt = formatUtcTimestamp(new Date(now.getTime() + leaseTtlMinutes * 60 * 1000));
  const existingAttempts = getAttemptState(gitCommonDir, taskId);
  return {
    task_id: taskId,
    agent,
    ide,
    model,
    tier,
    worktree: toPosixPath(worktree || process.cwd()),
    branch: branch || 'unknown',
    pid,
    allowed_files: allowedFiles,
    claimed_at: claimedAt,
    heartbeat_at: claimedAt,
    expires_at: expiresAt,
    lease_ttl_minutes: leaseTtlMinutes,
    attempts: existingAttempts.attempts || 0,
    last_error_log: existingAttempts.last_error_log || null,
    status: 'active',
  };
}

function writeNewClaimExclusive(claimPath, record) {
  const fd = fs.openSync(claimPath, 'wx');
  try {
    fs.writeSync(fd, JSON.stringify(record, null, 2) + '\n', 0, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function selectNextTask(
  gitCommonDir,
  tasks,
  {
    tier = 'T2',
    status = null,
    milestone = null,
    claim = false,
    agent = 'unknown',
    ide = 'cli',
    model = 'unknown',
    worktree = null,
    branch = null,
    pid = process.pid,
    leaseTtlMinutes = 60,
    now = new Date(),
  } = {},
) {
  const validTiers = new Set(['T1', 'T2', 'T3']);
  if (!validTiers.has(tier)) {
    throw new Error(`Invalid tier "${tier}". Expected one of: T1, T2, T3.`);
  }
  if (claim && (!Number.isFinite(leaseTtlMinutes) || leaseTtlMinutes <= 0)) {
    throw new Error(`Invalid lease TTL "${leaseTtlMinutes}". Expected a positive number of minutes.`);
  }

  const targetStatus = status || (tier === 'T3' ? 'needs-review' : 'todo');
  const taskMap = new Map(tasks.map((t) => [t.id, t]));

  return withClaimsLock(gitCommonDir, () => {
    const reaped = reapStaleClaimsUnlocked(gitCommonDir, { now });
    const activeClaims = listClaims(gitCommonDir, { includeExpired: false, now });
    const activeClaimMap = new Map(activeClaims.map((c) => [c.task_id, c]));
    const skipped = [];

    if (tier === 'T3') {
      const auditorFamily = getModelFamily(model);
      const t3Candidates = [];
      for (const task of tasks) {
        if (milestone && task.milestone !== milestone) continue;
        if (task.status !== targetStatus) continue;
        const existing = activeClaimMap.get(task.id);
        if (existing) {
          const auditorExpired =
            existing.auditor && existing.auditor.expires_at
              ? Date.parse(existing.auditor.expires_at) <= now.getTime()
              : true;
          if (existing.tier === 'T3' || (existing.auditor && !auditorExpired)) {
            skipped.push({
              task_id: task.id,
              reason: 'already_claimed',
              details: existing.auditor ? existing.auditor.agent : existing.agent,
            });
            continue;
          }
        }
        const builderFamily = existing ? getModelFamily(existing.model) : 'unknown';
        const sameFamily =
          auditorFamily !== 'unknown' && builderFamily !== 'unknown' && auditorFamily === builderFamily;
        t3Candidates.push({ task, existing, builderFamily, sameFamily });
      }

      if (t3Candidates.length === 0) {
        return { task: null, claim: null, reaped, skipped };
      }

      // Prefer a candidate built by a different model family than the auditor
      const chosen = t3Candidates.find((c) => !c.sameFamily) || t3Candidates[0];
      const { task, existing, builderFamily, sameFamily } = chosen;
      if (!claim) {
        return {
          task,
          claim: existing || null,
          reaped,
          skipped,
          sameFamilyWarning: sameFamily,
          builderFamily,
          auditorFamily,
        };
      }
      const claimedAt = formatUtcTimestamp(now);
      const expiresAt = formatUtcTimestamp(new Date(now.getTime() + leaseTtlMinutes * 60 * 1000));
      const claimPath = getClaimPath(gitCommonDir, task.id);
      if (existing) {
        const updated = {
          ...existing,
          auditor: {
            agent,
            ide,
            model,
            family: auditorFamily,
            worktree: toPosixPath(worktree || process.cwd()),
            branch: branch || 'unknown',
            pid,
            claimed_at: claimedAt,
            expires_at: expiresAt,
          },
        };
        atomicWriteFile(claimPath, JSON.stringify(updated, null, 2) + '\n');
        return {
          task,
          claim: updated,
          reaped,
          skipped,
          sameFamilyWarning: sameFamily,
          builderFamily,
          auditorFamily,
        };
      }
      const record = buildClaimRecord(gitCommonDir, {
        taskId: task.id,
        agent,
        ide,
        model,
        tier: 'T3',
        worktree,
        branch,
        pid,
        allowedFiles: [],
        leaseTtlMinutes,
        now,
      });
      writeNewClaimExclusive(claimPath, record);
      return {
        task,
        claim: record,
        reaped,
        skipped,
        sameFamilyWarning: sameFamily,
        builderFamily,
        auditorFamily,
      };
    }

    for (const task of tasks) {
      if (milestone && task.milestone !== milestone) continue;
      if (task.status !== targetStatus) continue;
      if (task.tier !== tier) continue;

      const unmetDeps = (task.depends_on || []).filter((depId) => {
        const dep = taskMap.get(depId);
        return !dep || dep.status !== 'done';
      });
      if (unmetDeps.length > 0) {
        skipped.push({ task_id: task.id, reason: 'unmet_dependencies', details: unmetDeps });
        continue;
      }

      const existing = activeClaimMap.get(task.id);
      if (existing) {
        skipped.push({ task_id: task.id, reason: 'already_claimed', details: existing.agent });
        continue;
      }

      const normAllowed = (task.allowed_files || []).map(toPosixPath).filter(Boolean);
      const conflict = activeClaims.find(
        (other) => other.task_id !== task.id && findFileOverlaps(normAllowed, other.allowed_files || []).length > 0,
      );
      if (conflict) {
        skipped.push({
          task_id: task.id,
          reason: 'file_overlap',
          details: conflict.task_id,
        });
        continue;
      }

      if (!claim) {
        return { task, claim: null, reaped, skipped };
      }

      const record = buildClaimRecord(gitCommonDir, {
        taskId: task.id,
        agent,
        ide,
        model,
        tier,
        worktree,
        branch,
        pid,
        allowedFiles: normAllowed,
        leaseTtlMinutes,
        now,
      });
      writeNewClaimExclusive(getClaimPath(gitCommonDir, task.id), record);
      return { task, claim: record, reaped, skipped };
    }

    return { task: null, claim: null, reaped, skipped };
  });
}

export function updateClaimTarget(gitCommonDir, taskId, { worktree, branch } = {}) {
  return withClaimsLock(gitCommonDir, () => {
    const claimPath = getClaimPath(gitCommonDir, taskId);
    if (!fs.existsSync(claimPath)) return null;
    const claim = readJson(claimPath);
    if (!claim) return null;
    if (worktree) claim.worktree = toPosixPath(path.resolve(worktree));
    if (branch) claim.branch = branch;
    claim.heartbeat_at = formatUtcTimestamp();
    atomicWriteFile(claimPath, JSON.stringify(claim, null, 2) + '\n');
    return claim;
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
