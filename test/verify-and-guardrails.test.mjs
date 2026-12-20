import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestRepo } from './helpers.mjs';
import { runGit } from '../src/lib/git.mjs';
import { loadConfig, saveConfig } from '../src/lib/config.mjs';
import { createTaskRecord, getTasksPath, loadEffectiveTasksDoc, loadTasksDoc } from '../src/lib/tasks.mjs';
import { verifyTask } from '../src/lib/verify.mjs';
import { writeJson } from '../src/lib/fs-utils.mjs';
import { addWorktree, removeWorktree } from '../src/lib/worktree.mjs';
import { acquireClaim } from '../src/lib/claims.mjs';
import { getRepoContext } from '../src/lib/git.mjs';
import { runAuditCommand } from '../src/commands/audit.mjs';

function addTaskToMain(repoDir, taskSpec) {
  const doc = loadTasksDoc(repoDir);
  doc.tasks.push(createTaskRecord(taskSpec));
  writeJson(getTasksPath(repoDir), doc);
  runGit(['add', 'tasks.json'], { cwd: repoDir });
  runGit(['commit', '--no-verify', '-m', `chore: add ${taskSpec.id}`], { cwd: repoDir });
}

test('verify blocks unlisted helper files, out-of-bounds dirs, diff budget overflow, and direct tasks.json edits on feature branch', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    addTaskToMain(fixture.repoDir, {
      id: 'T-201',
      title: 'Implement math helper',
      tier: 'T2',
      allowedFiles: ['src/math.mjs', 'test/math.test.mjs'],
      outOfBounds: ['src/secret/**'],
      diffBudget: 20,
    });

    const wt = addWorktree(fixture.repoDir, { name: 'T-201' });

    // 1. Touch unlisted helper file + out-of-bounds file
    fs.mkdirSync(path.join(wt.worktreePath, 'src', 'secret'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'unrequested-wrapper.mjs'), 'export const wrap = (x) => x;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'secret', 'hack.mjs'), 'export const x = 1;\n', 'utf8');

    const res1 = verifyTask(wt.worktreePath, 'T-201', { noCircuitBreaker: true });
    assert.equal(res1.ok, false);
    assert.ok(res1.failures.some((f) => f.includes('unrequested-wrapper.mjs')));
    assert.ok(res1.failures.some((f) => f.includes('Out-of-bounds')));

    // Clean up extra files, then violate diff budget (>20 lines)
    fs.unlinkSync(path.join(wt.worktreePath, 'src', 'unrequested-wrapper.mjs'));
    fs.rmSync(path.join(wt.worktreePath, 'src', 'secret'), { recursive: true, force: true });
    const bigFile = Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'math.mjs'), bigFile, 'utf8');

    const res2 = verifyTask(wt.worktreePath, 'T-201', { noCircuitBreaker: true });
    assert.equal(res2.ok, false);
    assert.ok(res2.failures.some((f) => f.includes('Diff budget exceeded')));

    // Shrink math.mjs back within budget, but directly edit tasks.json on feature branch
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    const tasksPath = path.join(wt.worktreePath, 'tasks.json');
    const rawTasks = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
    rawTasks.tasks[0].status = 'in-progress';
    writeJson(tasksPath, rawTasks);

    const res3 = verifyTask(wt.worktreePath, 'T-201', { noCircuitBreaker: true });
    assert.equal(res3.ok, false);
    assert.ok(res3.failures.some((f) => f.includes('Direct edit to tasks.json on feature branch')));

    removeWorktree(fixture.repoDir, 'T-201', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('verify enforces high-risk path gating (blocked for T2, allowed with human/T1 sign-off)', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    addTaskToMain(fixture.repoDir, {
      id: 'T-202',
      title: 'Update auth token validation',
      tier: 'T2',
      allowedFiles: ['src/auth/token.mjs'],
    });

    const wt = addWorktree(fixture.repoDir, { name: 'T-202' });
    fs.mkdirSync(path.join(wt.worktreePath, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'auth', 'token.mjs'), 'export function validate(t) { return Boolean(t); }\n', 'utf8');

    // Without sign-off: blocked!
    const blockedRes = verifyTask(wt.worktreePath, 'T-202', { noCircuitBreaker: true });
    assert.equal(blockedRes.ok, false);
    assert.ok(blockedRes.failures.some((f) => f.includes('High-risk path gating blocked')));

    // With explicit human sign-off: passes!
    const approvedRes = verifyTask(wt.worktreePath, 'T-202', { approvedBy: 'human:alice' });
    assert.equal(approvedRes.ok, true);
    assert.equal(approvedRes.status, 'needs-review');

    removeWorktree(fixture.repoDir, 'T-202', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('verify enforces locked test-first acceptance tests and blocks .skip()', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    addTaskToMain(fixture.repoDir, {
      id: 'T-203',
      title: 'Add parser',
      tier: 'T2',
      allowedFiles: ['src/parser.mjs', 'test/parser.test.mjs'],
      acceptanceTests: ['test/parser.test.mjs'],
    });

    const wt = addWorktree(fixture.repoDir, { name: 'T-203' });
    fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'parser.mjs'), 'export const parse = (s) => s.trim();\n', 'utf8');

    // Missing acceptance test file
    const missingRes = verifyTask(wt.worktreePath, 'T-203', { noCircuitBreaker: true });
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.failures.some((f) => f.includes('Locked acceptance test missing')));

    // Weakened acceptance test with test.skip()
    fs.mkdirSync(path.join(wt.worktreePath, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(wt.worktreePath, 'test', 'parser.test.mjs'),
      "import test from 'node:test';\ntest.skip('parse trims', () => {});\n",
      'utf8',
    );
    const skipRes = verifyTask(wt.worktreePath, 'T-203', { noCircuitBreaker: true });
    assert.equal(skipRes.ok, false);
    assert.ok(skipRes.failures.some((f) => f.includes('contains a skipped test')));

    removeWorktree(fixture.repoDir, 'T-203', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('retry loop circuit breaker auto-stashes/reverts on 3rd failure, preserves raw log, and emits blocked event', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    // Configure deterministic failing command
    const cfg = loadConfig(fixture.repoDir);
    cfg.maxRetries = 3;
    cfg.commands.checkDone = ['node -e "console.error(\'ASSERT_BOOM\'); process.exit(1)"'];
    saveConfig(fixture.repoDir, cfg);
    runGit(['add', '.harness/config.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: configure checkDone'], { cwd: fixture.repoDir });

    addTaskToMain(fixture.repoDir, {
      id: 'T-204',
      title: 'Flaky implementation',
      tier: 'T2',
      allowedFiles: ['src/broken.mjs'],
    });

    const wt = addWorktree(fixture.repoDir, { name: 'T-204' });
    fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    const implPath = path.join(wt.worktreePath, 'src', 'broken.mjs');
    fs.writeFileSync(implPath, 'export const broken = true;\n', 'utf8');

    // Attempt 1
    const r1 = verifyTask(wt.worktreePath, 'T-204');
    assert.equal(r1.ok, false);
    assert.equal(r1.attempts, 1);
    assert.equal(r1.circuitBreakerTriggered, false);
    assert.equal(fs.existsSync(implPath), true, 'Attempt 1 must not revert yet');

    // Attempt 2
    const r2 = verifyTask(wt.worktreePath, 'T-204');
    assert.equal(r2.ok, false);
    assert.equal(r2.attempts, 2);
    assert.equal(r2.circuitBreakerTriggered, false);
    assert.equal(fs.existsSync(implPath), true, 'Attempt 2 must not revert yet');

    // Attempt 3 -> CIRCUIT BREAKER TRIGGERS!
    const r3 = verifyTask(wt.worktreePath, 'T-204');
    assert.equal(r3.ok, false);
    assert.equal(r3.attempts, 3);
    assert.equal(r3.circuitBreakerTriggered, true);
    assert.ok(r3.stashRef, 'Expected stashRef from auto-stash');
    assert.ok(r3.blockedEvent, 'Expected conflict-free blocked event');

    // Implementation file was cleanly reverted/stashed
    assert.equal(fs.existsSync(implPath), false, 'Dirty implementation file must be reverted by stash');

    // Stash entry exists
    const stashList = runGit(['stash', 'list'], { cwd: wt.worktreePath });
    assert.match(stashList.stdout, /harness-circuit-breaker:T-204:attempt-3/);

    // Raw error log is preserved on disk and contains actual stderr output
    const rawLog = fs.readFileSync(path.join(wt.worktreePath, r3.errorLogPath), 'utf8');
    assert.match(rawLog, /ASSERT_BOOM/);

    // Effective task status is now blocked with escalate_to=T1
    const eff = loadEffectiveTasksDoc(wt.worktreePath);
    const task = eff.tasks.find((t) => t.id === 'T-204');
    assert.equal(task.status, 'blocked');
    assert.equal(task.escalate_to, 'T1');

    removeWorktree(fixture.repoDir, 'T-204', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('green verify emits needs-review + self-contained Tier 3 packet and gates audit pass/fail', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const cfg = loadConfig(fixture.repoDir);
    cfg.commands.checkDone = ['node --test test/calc.test.mjs'];
    saveConfig(fixture.repoDir, cfg);
    runGit(['add', '.harness/config.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: set checkDone'], { cwd: fixture.repoDir });

    addTaskToMain(fixture.repoDir, {
      id: 'T-205',
      title: 'Add pure calculator add()',
      tier: 'T2',
      milestone: 'M1',
      allowedFiles: ['src/calc.mjs', 'test/calc.test.mjs'],
      acceptanceTests: ['test/calc.test.mjs'],
      invariants: ['add(a, b) is commutative and pure'],
      acceptanceCriteria: ['add(2, 3) returns 5'],
    });

    const wt = addWorktree(fixture.repoDir, { name: 'T-205' });
    const ctx = getRepoContext(wt.worktreePath);
    acquireClaim(ctx.gitCommonDir, {
      taskId: 'T-205',
      agent: 'cursor',
      ide: 'cursor',
      model: 'claude-sonnet-4',
      tier: 'T2',
      worktree: ctx.repoRoot,
      branch: ctx.branch,
      allowedFiles: ['src/calc.mjs', 'test/calc.test.mjs'],
    });

    // Audit pass BEFORE verify must be blocked
    assert.throws(
      () => runAuditCommand(['T-205', '--verdict', 'pass', '--model', 'gemini-2.5-pro'], { cwd: wt.worktreePath }),
      /not "needs-review"/,
    );

    fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wt.worktreePath, 'test'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      path.join(wt.worktreePath, 'test', 'calc.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('add', () => { assert.equal(add(2, 3), 5); });\n",
      'utf8',
    );

    const vRes = verifyTask(wt.worktreePath, 'T-205');
    assert.equal(vRes.ok, true);
    assert.equal(vRes.status, 'needs-review');
    assert.equal(vRes.recommendedDifferentFamilyFrom, 'anthropic');

    // Inspect self-contained Tier 3 Verification Packet
    const packet = fs.readFileSync(vRes.packetAbsPath, 'utf8');
    assert.match(packet, /Tier 3 Skeptical Verification Packet — T-205/);
    assert.match(packet, /DIFFERENT from `anthropic`/);
    assert.match(packet, /add\(a, b\) is commutative and pure/);
    assert.match(packet, /add\(2, 3\) returns 5/);
    assert.match(packet, /\+export function add\(a, b\)/);
    assert.match(packet, /node --test test\/calc\.test\.mjs/);

    // Tier 3 audit passes using a different model family
    const auditCode = runAuditCommand(
      ['T-205', '--verdict', 'pass', '--model', 'gemini-2.5-pro', '--notes', 'Diff matches spec', '--gotchas', 'None'],
      { cwd: wt.worktreePath },
    );
    assert.equal(auditCode, 0);

    const eff = loadEffectiveTasksDoc(wt.worktreePath);
    assert.equal(eff.tasks.find((t) => t.id === 'T-205').status, 'done');

    removeWorktree(fixture.repoDir, 'T-205', { force: true });
  } finally {
    fixture.cleanup();
  }
});
