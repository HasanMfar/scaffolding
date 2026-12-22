import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initRepo } from '../src/lib/init.mjs';
import { getRepoContext, runGit } from '../src/lib/git.mjs';
import { createTaskRecord, emitTaskEvent, getTasksPath, loadTasksDoc } from '../src/lib/tasks.mjs';
import { ensureDir, writeJson } from '../src/lib/fs-utils.mjs';
import { addWorktree } from '../src/lib/worktree.mjs';
import { acquireClaim, getClaim, updateClaimStatus } from '../src/lib/claims.mjs';
import { runPreCommitChecks } from '../src/lib/hooks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'harness.mjs');

function makeTempRepo() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-wt-fixes-'));
  const dir = path.join(parent, 'repo');
  fs.mkdirSync(dir);
  runGit(['init', '-b', 'main'], { cwd: dir });
  runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  initRepo(dir, { projectName: 'wt-fixes', skipHooks: true });
  runGit(['add', '-A'], { cwd: dir });
  runGit(['commit', '-m', 'init'], { cwd: dir });
  return { parent, dir };
}

function addTask(repoRoot, record) {
  const doc = loadTasksDoc(repoRoot);
  doc.tasks.push(record);
  writeJson(getTasksPath(repoRoot), doc);
}

function runCli(args, cwd) {
  const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return stdout;
}

test('T3 task next and status see needs-review events, packets, and dirty counts across worktrees', () => {
  const { parent, dir } = makeTempRepo();
  try {
    addTask(
      dir,
      createTaskRecord({ id: 'L-003', title: 'Linked WT task', tier: 'T2', allowedFiles: ['src/app.mjs'] }),
    );
    runGit(['add', '-A'], { cwd: dir });
    runGit(['commit', '-m', 'add L-003'], { cwd: dir });

    const wt = addWorktree(dir, { name: 'L-003', taskId: 'L-003' });
    const ctx = getRepoContext(dir);

    acquireClaim(ctx.gitCommonDir, {
      taskId: 'L-003',
      agent: 'cursor',
      ide: 'cursor',
      model: 'claude-sonnet-4',
      tier: 'T2',
      worktree: wt.worktreePath,
      branch: wt.branch,
      allowedFiles: ['src/app.mjs'],
    });
    updateClaimStatus(ctx.gitCommonDir, 'L-003', 'needs-review');

    // Emit needs-review event and packet ONLY inside the linked worktree
    emitTaskEvent(wt.worktreePath, {
      type: 'status_change',
      task_id: 'L-003',
      status: 'needs-review',
      verified_at: new Date().toISOString(),
    });
    const packetPath = path.join(wt.worktreePath, '.harness', 'packets', 'L-003.md');
    ensureDir(path.dirname(packetPath));
    fs.writeFileSync(packetPath, '# Packet L-003\n', 'utf8');

    // Also add an uncommitted file in the linked worktree so dirtyCount > 0
    ensureDir(path.join(wt.worktreePath, 'src'));
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');

    // From main, status must see needs-review=1 and dirtyCount > 0 for the linked worktree
    const statusJson = JSON.parse(runCli(['status', '--json'], dir));
    assert.equal(statusJson.taskCounts['needs-review'], 1);
    assert.equal(statusJson.pendingEventsAcrossWorktreesCount, 1);
    const linkedInfo = statusJson.worktrees.find((w) => path.resolve(w.path) === path.resolve(wt.worktreePath));
    assert.ok(linkedInfo);
    assert.ok(linkedInfo.dirtyCount >= 2);
    assert.equal(linkedInfo.latestEvent?.task_id, 'L-003');
    assert.equal(linkedInfo.latestEvent?.status, 'needs-review');

    // From main, T3 task next --claim must find L-003 and return exact worktree + packetPath
    const nextJson = JSON.parse(
      runCli(['task', 'next', '--tier', 'T3', '--claim', '--agent', 'gemini', '--model', 'gemini-2.5-pro', '--json'], dir),
    );
    assert.equal(nextJson.task?.id, 'L-003');
    assert.equal(path.resolve(nextJson.worktree), path.resolve(wt.worktreePath));
    assert.equal(path.resolve(nextJson.packetPath), path.resolve(packetPath));

    // From main, T3 audit pass should succeed by reading the cross-worktree needs-review event
    const auditJson = JSON.parse(
      runCli(['audit', 'L-003', '--verdict', 'pass', '--model', 'gemini-2.5-pro', '--json'], dir),
    );
    assert.equal(auditJson.ok, true);
    assert.equal(auditJson.status, 'done');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('harness task next --tier T2 --claim --worktree creates worktree and locks claim on it', () => {
  const { parent, dir } = makeTempRepo();
  try {
    addTask(
      dir,
      createTaskRecord({ id: 'L-005', title: 'Atomic WT claim', tier: 'T2', allowedFiles: ['src/l5.mjs'] }),
    );
    runGit(['add', '-A'], { cwd: dir });
    runGit(['commit', '-m', 'add L-005'], { cwd: dir });

    const out = JSON.parse(
      runCli(['task', 'next', '--tier', 'T2', '--claim', '--worktree', '--agent', 'codex', '--model', 'gpt-5', '--json'], dir),
    );
    assert.equal(out.task?.id, 'L-005');
    assert.ok(out.createdWorktree);
    assert.equal(path.resolve(out.claim.worktree), path.resolve(out.createdWorktree.worktreePath));
    assert.equal(out.claim.branch, 'agent/L-005');

    const ctx = getRepoContext(dir);
    const live = getClaim(ctx.gitCommonDir, 'L-005');
    assert.equal(path.resolve(live.worktree), path.resolve(out.createdWorktree.worktreePath));
    assert.ok(fs.existsSync(path.join(out.createdWorktree.worktreePath, out.event)));
    assert.equal(fs.existsSync(path.join(dir, out.event)), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('pre-commit allows high-risk path covered by a task with passing Tier 3 audit', () => {
  const { parent, dir } = makeTempRepo();
  try {
    addTask(
      dir,
      createTaskRecord({
        id: 'L-001',
        title: 'Android workflow',
        tier: 'T1',
        status: 'done',
        allowedFiles: ['.github/workflows/android.yml'],
      }),
    );
    emitTaskEvent(dir, {
      type: 'status_change',
      task_id: 'L-001',
      status: 'done',
      auditor_model: 'gemini-2.5-pro',
      audited_at: new Date().toISOString(),
    });
    runGit(['add', '-A'], { cwd: dir });
    runGit(['commit', '-m', 'add audited L-001'], { cwd: dir });

    ensureDir(path.join(dir, '.github', 'workflows'));
    fs.writeFileSync(path.join(dir, '.github', 'workflows', 'android.yml'), 'name: Android\n', 'utf8');
    runGit(['add', '.github/workflows/android.yml'], { cwd: dir });

    const okRes = runPreCommitChecks(dir, { skipCheckFast: true });
    assert.equal(okRes.ok, true, okRes.errors.join('\n'));

    // Un-audited high-risk path must still be blocked
    fs.writeFileSync(path.join(dir, '.github', 'workflows', 'unapproved.yml'), 'name: Bad\n', 'utf8');
    runGit(['add', '.github/workflows/unapproved.yml'], { cwd: dir });

    const failRes = runPreCommitChecks(dir, { skipCheckFast: true });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.errors.some((e) => e.includes('unapproved.yml')));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('harness worktree prune --detached removes clean detached worktree and keeps dirty one', () => {
  const { parent, dir } = makeTempRepo();
  try {
    const cleanDetached = path.join(parent, 'detached-clean');
    const dirtyDetached = path.join(parent, 'detached-dirty');
    runGit(['worktree', 'add', '--detach', cleanDetached, 'HEAD'], { cwd: dir });
    runGit(['worktree', 'add', '--detach', dirtyDetached, 'HEAD'], { cwd: dir });
    fs.writeFileSync(path.join(dirtyDetached, 'wip.txt'), 'keep me\n', 'utf8');

    const res = JSON.parse(runCli(['worktree', 'prune', '--detached', '--json'], dir));
    const norm = (p) => (fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p)).toLowerCase();
    assert.ok(res.removedDetached.some((p) => path.basename(p) === path.basename(cleanDetached)));
    assert.equal(fs.existsSync(cleanDetached), false);
    assert.ok(res.skippedDetached.some((s) => norm(s.path) === norm(dirtyDetached)));
    assert.equal(fs.existsSync(dirtyDetached), true);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
