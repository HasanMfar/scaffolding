import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initRepo } from '../src/lib/init.mjs';
import { runGit, getRepoContext } from '../src/lib/git.mjs';
import { createTaskRecord, loadTasksDoc, getTasksPath } from '../src/lib/tasks.mjs';
import { writeJson } from '../src/lib/fs-utils.mjs';
import { acquireClaim, getClaim, selectNextTask, updateClaimStatus } from '../src/lib/claims.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'harness.mjs');

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-next-'));
  runGit(['init', '-b', 'main'], { cwd: dir });
  runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  initRepo(dir, { projectName: 'next-test', skipHooks: true });
  runGit(['add', '-A'], { cwd: dir });
  runGit(['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function addTasks(repoRoot, records) {
  const doc = loadTasksDoc(repoRoot);
  doc.tasks.push(...records);
  writeJson(getTasksPath(repoRoot), doc);
}

function runCliAsync(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('selectNextTask skips unmet deps, claimed tasks, and file overlaps', () => {
  const repo = makeTempRepo();
  const ctx = getRepoContext(repo);

  const tDone = createTaskRecord({ id: 'T-000', title: 'Done base', tier: 'T2', status: 'done', allowedFiles: ['src/base.mjs'] });
  const tBlockedDep = createTaskRecord({ id: 'T-001', title: 'Needs T-002', tier: 'T2', dependsOn: ['T-002'], allowedFiles: ['src/dep.mjs'] });
  const tClaimed = createTaskRecord({ id: 'T-002', title: 'Currently running', tier: 'T2', allowedFiles: ['src/shared.mjs'] });
  const tOverlap = createTaskRecord({ id: 'T-003', title: 'Overlaps shared', tier: 'T2', allowedFiles: ['src/shared.mjs', 'src/other.mjs'] });
  const tReady = createTaskRecord({ id: 'T-004', title: 'Independent ready', tier: 'T2', dependsOn: ['T-000'], allowedFiles: ['src/free.mjs'] });

  addTasks(repo, [tDone, tBlockedDep, tClaimed, tOverlap, tReady]);
  acquireClaim(ctx.gitCommonDir, {
    taskId: 'T-002',
    agent: 'cursor',
    ide: 'cursor',
    model: 'sonnet',
    tier: 'T2',
    worktree: repo,
    branch: 'agent/T-002',
    allowedFiles: ['src/shared.mjs'],
  });

  const res = selectNextTask(ctx.gitCommonDir, loadTasksDoc(repo).tasks, {
    tier: 'T2',
    claim: true,
    agent: 'codex',
    ide: 'cli',
    model: 'gpt-5',
    worktree: repo,
    branch: 'agent/T-004',
  });

  assert.equal(res.task?.id, 'T-004');
  assert.equal(res.claim?.task_id, 'T-004');
  assert.deepEqual(
    res.skipped.map((s) => [s.task_id, s.reason]),
    [
      ['T-001', 'unmet_dependencies'],
      ['T-002', 'already_claimed'],
      ['T-003', 'file_overlap'],
    ],
  );
  fs.rmSync(repo, { recursive: true, force: true });
});

test('selectNextTask for T3 claims needs-review auditor without clobbering T2 file lock', () => {
  const repo = makeTempRepo();
  const ctx = getRepoContext(repo);

  const tReview = createTaskRecord({
    id: 'T-010',
    title: 'Awaiting review',
    tier: 'T2',
    status: 'needs-review',
    allowedFiles: ['src/review.mjs'],
  });
  addTasks(repo, [tReview]);

  acquireClaim(ctx.gitCommonDir, {
    taskId: 'T-010',
    agent: 'cursor',
    ide: 'cursor',
    model: 'claude-sonnet-4',
    tier: 'T2',
    worktree: repo,
    branch: 'agent/T-010',
    allowedFiles: ['src/review.mjs'],
  });
  updateClaimStatus(ctx.gitCommonDir, 'T-010', 'needs-review');

  const first = selectNextTask(ctx.gitCommonDir, loadTasksDoc(repo).tasks, {
    tier: 'T3',
    claim: true,
    agent: 'auditor-1',
    ide: 'antigravity',
    model: 'gemini-2.5-pro',
    worktree: repo,
    branch: 'main',
  });
  assert.equal(first.task?.id, 'T-010');
  assert.equal(first.claim?.tier, 'T2');
  assert.deepEqual(first.claim?.allowed_files, ['src/review.mjs']);
  assert.equal(first.claim?.auditor?.agent, 'auditor-1');

  const second = selectNextTask(ctx.gitCommonDir, loadTasksDoc(repo).tasks, {
    tier: 'T3',
    claim: true,
    agent: 'auditor-2',
    ide: 'cli',
    model: 'o3',
    worktree: repo,
    branch: 'main',
  });
  assert.equal(second.task, null);
  assert.equal(second.skipped[0]?.reason, 'already_claimed');
  assert.equal(getClaim(ctx.gitCommonDir, 'T-010')?.auditor?.agent, 'auditor-1');

  fs.rmSync(repo, { recursive: true, force: true });
});

test('parallel CLI `harness task next --tier T2 --claim` assigns disjoint tasks to concurrent agents', async () => {
  const repo = makeTempRepo();
  addTasks(repo, [
    createTaskRecord({ id: 'T-101', title: 'Task A', tier: 'T2', allowedFiles: ['src/a.mjs'] }),
    createTaskRecord({ id: 'T-102', title: 'Task B', tier: 'T2', allowedFiles: ['src/b.mjs'] }),
  ]);
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'add tasks'], { cwd: repo });

  const [r1, r2] = await Promise.all([
    runCliAsync(['task', 'next', '--tier', 'T2', '--claim', '--agent', 'a1', '--json'], repo),
    runCliAsync(['task', 'next', '--tier', 'T2', '--claim', '--agent', 'a2', '--json'], repo),
  ]);

  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r2.code, 0, r2.stderr);

  const p1 = JSON.parse(r1.stdout);
  const p2 = JSON.parse(r2.stdout);
  assert.ok(p1.task && p2.task);
  assert.notEqual(p1.task.id, p2.task.id);
  assert.deepEqual([p1.task.id, p2.task.id].sort(), ['T-101', 'T-102']);

  fs.rmSync(repo, { recursive: true, force: true });
});
