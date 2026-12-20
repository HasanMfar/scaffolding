import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createTestRepo, runCliSubprocess } from './helpers.mjs';
import { runGit } from '../src/lib/git.mjs';
import { createTaskRecord, emitHistoryFragment, emitTaskEvent, getTasksPath, loadEffectiveTasksDoc, loadTasksDoc, syncState } from '../src/lib/tasks.mjs';
import { writeJson } from '../src/lib/fs-utils.mjs';
import { addWorktree, removeWorktree } from '../src/lib/worktree.mjs';
import { verifyTask } from '../src/lib/verify.mjs';
import { runAuditCommand } from '../src/commands/audit.mjs';

function spawnCliAsync(args, cwd) {
  const binPath = path.resolve(process.cwd(), 'bin', 'harness.mjs');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

test('concurrent multi-process claim race allows exactly one winner', async () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(
      createTaskRecord({ id: 'T-RACE-1', title: 'Race task 1', allowedFiles: ['src/shared.mjs'] }),
      createTaskRecord({ id: 'T-RACE-2', title: 'Race task 2', allowedFiles: ['src/shared.mjs'] }),
    );
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add race tasks'], { cwd: fixture.repoDir });

    const wt1 = addWorktree(fixture.repoDir, { name: 'R1' });
    const wt2 = addWorktree(fixture.repoDir, { name: 'R2' });

    // Launch two parallel Node processes simultaneously racing to claim overlapping tasks
    const [res1, res2] = await Promise.all([
      spawnCliAsync(['task', 'claim', 'T-RACE-1', '--agent', 'a1', '--ide', 'cursor', '--no-event'], wt1.worktreePath),
      spawnCliAsync(['task', 'claim', 'T-RACE-2', '--agent', 'a2', '--ide', 'claude', '--no-event'], wt2.worktreePath),
    ]);

    const successes = [res1, res2].filter((r) => r.status === 0);
    const failures = [res1, res2].filter((r) => r.status !== 0);
    assert.equal(successes.length, 1, `Expected exactly 1 winner, got ${successes.length}`);
    assert.equal(failures.length, 1, `Expected exactly 1 blocked loser, got ${failures.length}`);
    assert.match(failures[0].stderr, /overlap/i);

    removeWorktree(fixture.repoDir, 'R1', { force: true });
    removeWorktree(fixture.repoDir, 'R2', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('dependencies block claiming/verifying until upstream task is done; T1 bypasses T2 high-risk restriction', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(
      createTaskRecord({ id: 'T-DEP-1', title: 'Upstream schema', tier: 'T1', allowedFiles: ['src/auth/schema.mjs'] }),
      createTaskRecord({ id: 'T-DEP-2', title: 'Downstream handler', tier: 'T2', dependsOn: ['T-DEP-1'], allowedFiles: ['src/handler.mjs'] }),
    );
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add dependent tasks'], { cwd: fixture.repoDir });

    // Claiming T-DEP-2 while T-DEP-1 is todo must fail
    const claimDepFail = runCliSubprocess(['task', 'claim', 'T-DEP-2'], { cwd: fixture.repoDir });
    assert.notEqual(claimDepFail.status, 0);
    assert.match(claimDepFail.stderr, /dependency "T-DEP-1"/i);

    // T1 task touching high-risk path src/auth/schema.mjs passes verify without extra --approved-by flag
    const wt1 = addWorktree(fixture.repoDir, { name: 'T-DEP-1' });
    fs.mkdirSync(path.join(wt1.worktreePath, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(wt1.worktreePath, 'src', 'auth', 'schema.mjs'), 'export const VERSION = 1;\n', 'utf8');

    const v1 = verifyTask(wt1.worktreePath, 'T-DEP-1');
    assert.equal(v1.ok, true);

    removeWorktree(fixture.repoDir, 'T-DEP-1', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('audit fail routes T2 vs T1 escalation, sync-state is idempotent, and worktree remove protects real untracked work', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(createTaskRecord({ id: 'T-401', title: 'Audit routing test', tier: 'T2', allowedFiles: ['src/x.mjs'] }));
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add T-401'], { cwd: fixture.repoDir });

    const wt = addWorktree(fixture.repoDir, { name: 'T-401' });

    // Real user untracked file blocks removeWorktree without --force
    fs.writeFileSync(path.join(wt.worktreePath, 'unsaved-notes.txt'), 'important work\n', 'utf8');
    assert.throws(() => removeWorktree(fixture.repoDir, 'T-401'), /untracked files/i);
    fs.unlinkSync(path.join(wt.worktreePath, 'unsaved-notes.txt'));

    // Tier 3 audit fail -> escalate T2 resets to todo
    const failT2 = runAuditCommand(['T-401', '--verdict', 'fail', '--escalate', 'T2', '--model', 'gpt-5', '--notes', 'Missing edge case'], { cwd: wt.worktreePath });
    assert.equal(failT2, 1);
    assert.equal(loadEffectiveTasksDoc(wt.worktreePath).tasks.find((t) => t.id === 'T-401').status, 'todo');

    // Tier 3 audit fail -> escalate T1 sets blocked
    const failT1 = runAuditCommand(['T-401', '--verdict', 'fail', '--escalate', 'T1', '--model', 'gpt-5', '--notes', 'Spec contradiction'], { cwd: wt.worktreePath });
    assert.equal(failT1, 1);
    const blockedTask = loadEffectiveTasksDoc(wt.worktreePath).tasks.find((t) => t.id === 'T-401');
    assert.equal(blockedTask.status, 'blocked');
    assert.equal(blockedTask.escalate_to, 'T1');

    // Feature branch `task add` emits conflict-free event instead of modifying tasks.json directly
    const addOnBranch = runCliSubprocess(['task', 'add', 'T-402', '--title', 'Branch added task', '--files', 'src/y.mjs'], { cwd: wt.worktreePath });
    assert.equal(addOnBranch.status, 0);
    assert.match(addOnBranch.stdout, /conflict-free add_task event/);
    assert.equal(loadTasksDoc(wt.worktreePath).tasks.length, 1, 'tasks.json on disk must stay untouched on feature branch');
    assert.equal(loadEffectiveTasksDoc(wt.worktreePath).tasks.length, 2, 'effective view includes pending event');

    // Sync-state idempotency with --keep-fragments on main
    emitHistoryFragment(fixture.repoDir, { taskId: 'T-401', title: 'Audit test', milestone: 'M1' });
    emitTaskEvent(fixture.repoDir, { type: 'note', task_id: 'T-401', kind: 'assumption', message: 'Test note' });
    syncState(fixture.repoDir, { keepFragments: true });
    syncState(fixture.repoDir, { keepFragments: true });

    const historyText = fs.readFileSync(path.join(fixture.repoDir, 'HISTORY.md'), 'utf8');
    const occurrences = (historyText.match(/history-entry: .*T-401\.md/g) || []).length;
    assert.equal(occurrences, 1, 'Re-running sync-state must not duplicate HISTORY.md entries');

    const syncedDoc = loadTasksDoc(fixture.repoDir);
    assert.equal(syncedDoc.tasks[0].notes.length, 1, 'Re-running sync-state must not duplicate notes');

    removeWorktree(fixture.repoDir, 'T-401', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('real git commit executes .githooks/pre-commit (blocks leaked secret, allows clean commit)', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    fs.mkdirSync(path.join(fixture.repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fixture.repoDir, 'src', 'leak.mjs'), `export const key = "${fakeAws}";\n`, 'utf8');
    runGit(['add', 'src/leak.mjs'], { cwd: fixture.repoDir });

    // Real `git commit` (NO --no-verify!) must be blocked by pre-commit hook
    const blockedCommit = runGit(['commit', '-m', 'should fail secret hook'], { cwd: fixture.repoDir, allowFailure: true });
    assert.equal(blockedCommit.ok, false, 'Expected pre-commit hook to block leaked secret');
    assert.match(blockedCommit.stderr + blockedCommit.stdout, /Secret scan blocked commit/i);

    // Fix the file and commit cleanly through the real pre-commit hook
    fs.writeFileSync(path.join(fixture.repoDir, 'src', 'leak.mjs'), 'export const safe = true;\n', 'utf8');
    runGit(['add', 'src/leak.mjs'], { cwd: fixture.repoDir });
    const cleanCommit = runGit(['commit', '-m', 'feat: clean commit'], { cwd: fixture.repoDir, allowFailure: true });
    assert.equal(cleanCommit.ok, true, `Expected clean commit to pass pre-commit hook: ${cleanCommit.stderr}`);
  } finally {
    fixture.cleanup();
  }
});
