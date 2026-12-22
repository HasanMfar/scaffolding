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
import { acquireClaim, getClaim, selectNextTask, updateClaimStatus } from '../src/lib/claims.mjs';
import { verifyTask } from '../src/lib/verify.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'harness.mjs');

function makeTempRepo() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v130-'));
  const dir = path.join(parent, 'repo');
  fs.mkdirSync(dir);
  runGit(['init', '-b', 'main'], { cwd: dir });
  runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  initRepo(dir, { projectName: 'v130-test', skipHooks: true });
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
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('per-task --check-cmd runs during verify and blocks failing assertions', () => {
  const { parent, dir } = makeTempRepo();
  try {
    addTask(
      dir,
      createTaskRecord({
        id: 'L-005',
        title: 'Asset check',
        tier: 'T2',
        allowedFiles: ['src/assets.txt'],
        checkCmds: ['node -e "const fs=require(\'fs\'); process.exit(fs.readFileSync(\'src/assets.txt\',\'utf8\').includes(\'SVG\') ? 1 : 0)"'],
      }),
    );
    ensureDir(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'assets.txt'), 'contains SVG\n', 'utf8');
    runGit(['add', 'tasks.json'], { cwd: dir });
    runGit(['commit', '-m', 'add L-005'], { cwd: dir });

    const failRes = verifyTask(dir, 'L-005', { noCircuitBreaker: true });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.failures.some((f) => f.includes('--check-cmd')));

    fs.writeFileSync(path.join(dir, 'src', 'assets.txt'), 'all png ok\n', 'utf8');
    const passRes = verifyTask(dir, 'L-005', { noCircuitBreaker: true });
    assert.equal(passRes.ok, true, (passRes.failures || []).join('\n'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('T3 task next prefers different builder model family and warns when only same family remains', () => {
  const { parent, dir } = makeTempRepo();
  try {
    const ctx = getRepoContext(dir);
    const tSame = createTaskRecord({ id: 'T-SAME', title: 'Same family', tier: 'T2', status: 'needs-review', allowedFiles: ['src/a.mjs'] });
    const tDiff = createTaskRecord({ id: 'T-DIFF', title: 'Diff family', tier: 'T2', status: 'needs-review', allowedFiles: ['src/b.mjs'] });
    addTask(dir, tSame);
    addTask(dir, tDiff);

    acquireClaim(ctx.gitCommonDir, { taskId: 'T-SAME', agent: 'c', ide: 'cursor', model: 'claude-sonnet-4', tier: 'T2', worktree: dir, branch: 'b1', allowedFiles: ['src/a.mjs'] });
    acquireClaim(ctx.gitCommonDir, { taskId: 'T-DIFF', agent: 'g', ide: 'agy', model: 'gemini-2.5-pro', tier: 'T2', worktree: dir, branch: 'b2', allowedFiles: ['src/b.mjs'] });
    updateClaimStatus(ctx.gitCommonDir, 'T-SAME', 'needs-review');
    updateClaimStatus(ctx.gitCommonDir, 'T-DIFF', 'needs-review');

    // Auditor is anthropic -> must prefer T-DIFF (google) over T-SAME (anthropic)
    const first = selectNextTask(ctx.gitCommonDir, loadTasksDoc(dir).tasks, {
      tier: 'T3',
      claim: true,
      agent: 'aud1',
      model: 'claude-opus-4',
      worktree: dir,
      branch: 'main',
    });
    assert.equal(first.task?.id, 'T-DIFF');
    assert.equal(first.sameFamilyWarning, false);

    // Only T-SAME left -> picks it but sets sameFamilyWarning=true
    const second = selectNextTask(ctx.gitCommonDir, loadTasksDoc(dir).tasks, {
      tier: 'T3',
      claim: true,
      agent: 'aud2',
      model: 'claude-opus-4',
      worktree: dir,
      branch: 'main',
    });
    assert.equal(second.task?.id, 'T-SAME');
    assert.equal(second.sameFamilyWarning, true);
    assert.equal(second.builderFamily, 'anthropic');
    assert.equal(second.auditorFamily, 'anthropic');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('co_merge warns in status and audit, and worktree add retargets main claim', () => {
  const { parent, dir } = makeTempRepo();
  try {
    addTask(dir, createTaskRecord({ id: 'L-002', title: 'Partner', tier: 'T2', status: 'todo', allowedFiles: ['src/p.mjs'] }));
    addTask(dir, createTaskRecord({ id: 'L-003', title: 'Caller', tier: 'T2', status: 'needs-review', coMerge: ['L-002'], allowedFiles: ['src/c.mjs'] }));
    runGit(['add', '-A'], { cwd: dir });
    runGit(['commit', '-m', 'add paired tasks'], { cwd: dir });

    const ctx = getRepoContext(dir);
    acquireClaim(ctx.gitCommonDir, {
      taskId: 'L-003',
      agent: 'claude',
      ide: 'cli',
      model: 'claude-sonnet-4',
      tier: 'T2',
      worktree: dir,
      branch: 'main',
      allowedFiles: ['src/c.mjs'],
    });

    const statusOut = runCli(['status'], dir);
    assert.match(statusOut, /family=anthropic/);
    assert.match(statusOut, /L-003.*co-merge with L-002/);

    const wt = addWorktree(dir, { name: 'L-003', taskId: 'L-003' });
    assert.equal(wt.retargetedClaim, true);
    const norm = (p) => (fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p)).toLowerCase();
    assert.equal(norm(getClaim(ctx.gitCommonDir, 'L-003').worktree), norm(wt.worktreePath));

    emitTaskEvent(wt.worktreePath, { type: 'status_change', task_id: 'L-003', status: 'needs-review' });
    const auditOut = JSON.parse(runCli(['audit', 'L-003', '--verdict', 'pass', '--model', 'gemini-2.5-pro', '--json'], dir));
    assert.ok(auditOut.warnings.some((w) => w.includes('Co-merge reminder') && w.includes('L-002')));

    // Verify same-family self-audit is hard-blocked on verdict=pass
    addTask(dir, createTaskRecord({ id: 'L-SELF', title: 'Self audit', tier: 'T2', status: 'needs-review', allowedFiles: ['src/s.mjs'] }));
    acquireClaim(ctx.gitCommonDir, {
      taskId: 'L-SELF',
      agent: 'deepseek',
      ide: 'cli',
      model: 'deepseek-chat',
      tier: 'T2',
      worktree: dir,
      branch: 'main',
      allowedFiles: ['src/s.mjs'],
    });
    assert.throws(() => runCli(['audit', 'L-SELF', '--verdict', 'pass', '--model', 'deepseek-reasoner'], dir), /Self-audit blocked/);
    assert.throws(
      () => runCli(['audit', 'L-SELF', '--verdict', 'pass', '--model', 'deepseek-reasoner', '--force'], dir),
      /Self-audit blocked/,
    );
    const overrideOut = JSON.parse(
      runCli(['audit', 'L-SELF', '--verdict', 'pass', '--model', 'deepseek-reasoner', '--approved-by', 'human:hasan', '--json'], dir),
    );
    assert.equal(overrideOut.ok, true);
    const fragment = fs.readFileSync(path.join(dir, overrideOut.historyFragment), 'utf8');
    assert.match(fragment, /same-family audit approved by human:hasan/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
