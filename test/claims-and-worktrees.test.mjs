import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestRepo } from './helpers.mjs';
import { checkWindowsWslGuard, getRepoContext, runGit } from '../src/lib/git.mjs';
import { addWorktree, listWorktreesWithMeta, removeWorktree } from '../src/lib/worktree.mjs';
import {
  acquireClaim,
  getClaim,
  heartbeatClaim,
  listClaims,
  unlockClaim,
} from '../src/lib/claims.mjs';
import { writeJson } from '../src/lib/fs-utils.mjs';

test('Windows/WSL single-side guard blocks cross-filesystem paths and allows single-side paths', () => {
  const wslCross = checkWindowsWslGuard('/mnt/c/Users/Hasan/repo', {
    platform: 'linux',
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
  });
  assert.equal(wslCross.ok, false);
  assert.match(wslCross.reason, /single-side/i);

  const winCross = checkWindowsWslGuard('\\\\wsl.localhost\\Ubuntu\\home\\user\\repo', {
    platform: 'win32',
    env: {},
  });
  assert.equal(winCross.ok, false);
  assert.match(winCross.reason, /single-side/i);

  const winCrossLegacy = checkWindowsWslGuard('\\\\wsl$\\Ubuntu\\home\\user\\repo', {
    platform: 'win32',
    env: {},
  });
  assert.equal(winCrossLegacy.ok, false);

  const nativeWin = checkWindowsWslGuard('E:\\WORK\\Rubahak\\The Scaffolding', {
    platform: 'win32',
    env: {},
  });
  assert.equal(nativeWin.ok, true);

  const nativeWsl = checkWindowsWslGuard('/home/user/projects/repo', {
    platform: 'linux',
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
  });
  assert.equal(nativeWsl.ok, true);
});

test('worktrees copy .worktreeinclude, assign deterministic port slots, and reuse freed slots', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    // Create local untracked .env and .vscode/settings.json in main worktree
    fs.writeFileSync(path.join(fixture.repoDir, '.env'), 'SAMPLE_VAR=hello\n', 'utf8');
    fs.mkdirSync(path.join(fixture.repoDir, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(fixture.repoDir, '.vscode', 'settings.json'), '{"editor.tabSize": 2}\n', 'utf8');
    // Also add an unsafe traversal entry to .worktreeinclude to confirm it is skipped
    fs.appendFileSync(path.join(fixture.repoDir, '.worktreeinclude'), '../escape.txt\n', 'utf8');

    const wt1 = addWorktree(fixture.repoDir, { name: 'T-001' });
    const wt2 = addWorktree(fixture.repoDir, { name: 'T-002' });

    assert.equal(wt1.slot.slot, 1);
    assert.equal(wt1.slot.port, 3100);
    assert.equal(wt2.slot.slot, 2);
    assert.equal(wt2.slot.port, 3200);

    // .worktreeinclude copied files
    assert.equal(fs.readFileSync(path.join(wt1.worktreePath, '.env'), 'utf8'), 'SAMPLE_VAR=hello\n');
    assert.equal(
      fs.readFileSync(path.join(wt1.worktreePath, '.vscode', 'settings.json'), 'utf8'),
      '{"editor.tabSize": 2}\n',
    );
    assert.ok(wt1.includes.skipped.some((s) => s.entry === '../escape.txt'));

    // .env.worktree generated
    const envWt1 = fs.readFileSync(path.join(wt1.worktreePath, '.env.worktree'), 'utf8');
    assert.match(envWt1, /PORT=3100/);
    assert.match(envWt1, /HARNESS_WORKTREE_SLOT=1/);

    const listed = listWorktreesWithMeta(fixture.repoDir);
    assert.equal(listed.length, 3);

    // Remove wt1 and verify slot 1 is recycled by wt3
    removeWorktree(fixture.repoDir, 'T-001');
    const wt3 = addWorktree(fixture.repoDir, { name: 'T-003' });
    assert.equal(wt3.slot.slot, 1);
    assert.equal(wt3.slot.port, 3100);

    removeWorktree(fixture.repoDir, 'T-002');
    removeWorktree(fixture.repoDir, 'T-003');
  } finally {
    fixture.cleanup();
  }
});

test('atomic cross-worktree claims block duplicates, block overlapping allowed_files, allow disjoint parallel claims, and reap stale leases', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const wt1 = addWorktree(fixture.repoDir, { name: 'T-101' });
    const wt2 = addWorktree(fixture.repoDir, { name: 'T-102' });

    const ctx1 = getRepoContext(wt1.worktreePath);
    const ctx2 = getRepoContext(wt2.worktreePath);
    assert.equal(ctx1.gitCommonDir, ctx2.gitCommonDir, 'Both worktrees must share the exact same gitCommonDir');

    // Worktree 1 claims T-101
    const { claim: claim1 } = acquireClaim(ctx1.gitCommonDir, {
      taskId: 'T-101',
      agent: 'cursor',
      ide: 'cursor',
      model: 'claude-sonnet-4',
      tier: 'T2',
      worktree: ctx1.repoRoot,
      branch: ctx1.branch,
      allowedFiles: ['src/auth/**', 'src/shared.mjs'],
      leaseTtlMinutes: 60,
    });
    assert.equal(claim1.task_id, 'T-101');

    // Claims stored in gitCommonDir must be completely untracked by git status
    const status1 = runGit(['status', '--porcelain'], { cwd: ctx1.repoRoot });
    assert.equal(status1.stdout.trim(), '');

    // Worktree 2 trying to duplicate-claim T-101 must fail
    assert.throws(
      () =>
        acquireClaim(ctx2.gitCommonDir, {
          taskId: 'T-101',
          agent: 'claude-code',
          ide: 'cli',
          model: 'claude-opus-4',
          worktree: ctx2.repoRoot,
          branch: ctx2.branch,
          allowedFiles: ['src/auth/**'],
        }),
      (err) => err.code === 'CLAIM_DUPLICATE',
    );

    // Worktree 2 trying to claim T-102 with overlapping glob (`src/auth/login.mjs` overlaps `src/auth/**`) must fail
    assert.throws(
      () =>
        acquireClaim(ctx2.gitCommonDir, {
          taskId: 'T-102',
          agent: 'claude-code',
          ide: 'cli',
          model: 'claude-opus-4',
          worktree: ctx2.repoRoot,
          branch: ctx2.branch,
          allowedFiles: ['src/auth/login.mjs'],
        }),
      (err) => err.code === 'CLAIM_OVERLAP' && err.conflictingClaim.task_id === 'T-101',
    );

    // Worktree 2 claiming T-103 with disjoint files must SUCCEED in parallel!
    const { claim: claim3 } = acquireClaim(ctx2.gitCommonDir, {
      taskId: 'T-103',
      agent: 'antigravity',
      ide: 'antigravity',
      model: 'gemini-2.5-pro',
      worktree: ctx2.repoRoot,
      branch: ctx2.branch,
      allowedFiles: ['src/billing/invoice.mjs', 'test/billing.test.mjs'],
    });
    assert.equal(claim3.task_id, 'T-103');
    assert.equal(listClaims(ctx1.gitCommonDir).length, 2);

    // Removing worktree 1 while it holds an active claim is blocked without --force
    assert.throws(() => removeWorktree(fixture.repoDir, 'T-101'), /active claim/i);

    // Non-owning worktree cannot unlock without --force
    assert.throws(() => unlockClaim(ctx2.gitCommonDir, 'T-101', { worktree: ctx2.repoRoot }), /Refusing to unlock/);

    // Heartbeat extends lease
    const renewed = heartbeatClaim(ctx1.gitCommonDir, 'T-101', { leaseTtlMinutes: 120 });
    assert.equal(renewed.lease_ttl_minutes, 120);

    // Simulate expired lease on T-101 -> Worktree 2 can reap and acquire overlapping T-102 automatically
    const claim1File = path.join(ctx1.gitCommonDir, 'harness', 'claims', 'T-101.json');
    const expiredObj = { ...renewed, expires_at: new Date(Date.now() - 60_000).toISOString() };
    writeJson(claim1File, expiredObj);

    const { claim: claim2, reaped } = acquireClaim(ctx2.gitCommonDir, {
      taskId: 'T-102',
      agent: 'claude-code',
      ide: 'cli',
      model: 'claude-opus-4',
      worktree: ctx2.repoRoot,
      branch: ctx2.branch,
      allowedFiles: ['src/auth/login.mjs'],
    });
    assert.equal(claim2.task_id, 'T-102');
    assert.equal(reaped.length, 1);
    assert.equal(reaped[0].task_id, 'T-101');
    assert.equal(getClaim(ctx1.gitCommonDir, 'T-101'), null);

    // Unlock remaining and clean up worktrees
    unlockClaim(ctx2.gitCommonDir, 'T-102', { force: true });
    unlockClaim(ctx2.gitCommonDir, 'T-103', { force: true });
    removeWorktree(fixture.repoDir, 'T-101');
    removeWorktree(fixture.repoDir, 'T-102');
  } finally {
    fixture.cleanup();
  }
});
