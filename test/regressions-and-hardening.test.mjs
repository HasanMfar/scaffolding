import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createTestRepo, runCliSubprocess } from './helpers.mjs';
import { getRepoContext, inspectChanges, runGit } from '../src/lib/git.mjs';
import { normalizeNewlines, patternsOverlap, writeJson } from '../src/lib/fs-utils.mjs';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/lib/config.mjs';
import {
  applyEventsToDoc,
  archiveMilestoneHistory,
  createTaskRecord,
  emitHistoryFragment,
  getTasksPath,
  loadTasksDoc,
  syncState,
  validateAppendOnlyTransition,
} from '../src/lib/tasks.mjs';
import { addWorktree, removeWorktree } from '../src/lib/worktree.mjs';
import { acquireClaim, getAttemptState, getClaim } from '../src/lib/claims.mjs';
import { verifyTask } from '../src/lib/verify.mjs';
import { checkHighRiskPaths, runPreCommitChecks, scanFilesForSecrets } from '../src/lib/hooks.mjs';

function spawnCliAsync(args, cwd) {
  const binPath = path.resolve(process.cwd(), 'bin', 'harness.mjs');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

test('patternsOverlap performs exact NFA intersection without false positives or false negatives', () => {
  const cases = [
    ['src/foo.mjs', 'src/bar*.mjs', false],
    ['src/a*.mjs', 'src/b*.mjs', false],
    ['src/a.mjs', '*.mjs', false],
    ['src/auth/login.mjs', 'src/*/logout.mjs', false],
    ['a/**/b.mjs', 'x/**/b.mjs', false],
    ['src/auth', 'src/auth2', false],
    ['src/auth', 'src/auth/*.mjs', true],
    ['src/*a.mjs', 'src/b*.mjs', true],
    ['src/a.mjs', '**/*.mjs', true],
    ['a/**/b.mjs', 'a/b.mjs', true],
    ['a/**/b.mjs', 'a/c/d/b.mjs', true],
    ['src/auth/**', 'src/auth/login.mjs', true],
  ];

  for (const [a, b, expected] of cases) {
    assert.equal(patternsOverlap(a, b), expected, `Expected patternsOverlap("${a}", "${b}") === ${expected}`);
    assert.equal(patternsOverlap(b, a), expected, `Expected symmetry for patternsOverlap("${b}", "${a}") === ${expected}`);
  }
});

test('git mv rename cannot bypass out_of_bounds, allowed_files, or highRiskPaths during verify', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    fs.mkdirSync(path.join(fixture.repoDir, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(fixture.repoDir, 'src', 'auth', 'guard.mjs'), 'export const ok = true;\n', 'utf8');
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(
      createTaskRecord({
        id: 'T-MV-1',
        title: 'Edit allowed file only',
        tier: 'T2',
        allowedFiles: ['src/allowed.mjs'],
        outOfBounds: ['src/auth/**'],
      }),
    );
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', '-A'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: setup mv test'], { cwd: fixture.repoDir });

    const wt = addWorktree(fixture.repoDir, { name: 'T-MV-1' });
    runGit(['mv', 'src/auth/guard.mjs', 'src/allowed.mjs'], { cwd: wt.worktreePath });

    const res = verifyTask(wt.worktreePath, 'T-MV-1', { noCircuitBreaker: true });
    assert.equal(res.ok, false);
    assert.ok(res.changes.allChanged.includes('src/auth/guard.mjs'));
    assert.ok(res.failures.some((f) => f.includes('Out-of-bounds')));
    assert.ok(res.failures.some((f) => f.includes('High-risk path gating blocked')));

    removeWorktree(fixture.repoDir, 'T-MV-1', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('pre-commit scans staged blobs (blocks stale staged secrets), allows git rm .env, catches nested secret files, and permits .env.example', () => {
  // Nested secret files caught; safe env template allowed
  assert.equal(scanFilesForSecrets(process.cwd(), ['certs/server.pem']).length, 1);
  assert.equal(scanFilesForSecrets(process.cwd(), ['services/api/.env']).length, 1);
  assert.deepEqual(checkHighRiskPaths(['services/api/.env'], DEFAULT_CONFIG), ['services/api/.env']);
  assert.deepEqual(checkHighRiskPaths(['.env.example', 'services/api/.env.sample'], DEFAULT_CONFIG), []);

  const fixture = createTestRepo({ withInit: true });
  try {
    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    fs.mkdirSync(path.join(fixture.repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fixture.repoDir, 'src', 'cfg.mjs'), `export const k = "${fakeAws}";\n`, 'utf8');
    runGit(['add', 'src/cfg.mjs'], { cwd: fixture.repoDir });
    // Overwrite working tree to clean WITHOUT re-staging — index still contains the secret!
    fs.writeFileSync(path.join(fixture.repoDir, 'src', 'cfg.mjs'), 'export const k = "clean";\n', 'utf8');

    const preStaged = runPreCommitChecks(fixture.repoDir);
    assert.equal(preStaged.ok, false);
    assert.equal(preStaged.secretFindings.length, 1);
    assert.equal(preStaged.secretFindings[0].rule, 'AWS Access Key ID');

    // Reset and test git rm .env succeeds with allowHighRisk
    runGit(['reset', 'HEAD', 'src/cfg.mjs'], { cwd: fixture.repoDir });
    fs.writeFileSync(path.join(fixture.repoDir, '.env'), 'SECRET=1\n', 'utf8');
    runGit(['add', '-f', '.env'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: accidental env'], { cwd: fixture.repoDir });
    runGit(['rm', '.env'], { cwd: fixture.repoDir });

    const preDel = runPreCommitChecks(fixture.repoDir, { allowHighRisk: true });
    assert.equal(preDel.ok, true, `Expected git rm .env to pass secret scan: ${preDel.errors.join('; ')}`);
    assert.equal(preDel.secretFindings.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test('circuit breaker auto-stash excludes .harness/events so git stash pop succeeds cleanly and records last_error_log', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const cfg = loadConfig(fixture.repoDir);
    cfg.maxRetries = 2;
    cfg.commands.checkDone = ['node -e "console.error(\'CB_FAIL\'); process.exit(1)"'];
    saveConfig(fixture.repoDir, cfg);
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(createTaskRecord({ id: 'T-CB-POP', title: 'Circuit breaker pop', tier: 'T2', allowedFiles: ['src/work.mjs'] }));
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', '-A'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: setup cb pop'], { cwd: fixture.repoDir });

    const wt = addWorktree(fixture.repoDir, { name: 'T-CB-POP' });
    const claimRes = runCliSubprocess(['task', 'claim', 'T-CB-POP'], { cwd: wt.worktreePath });
    assert.equal(claimRes.status, 0, claimRes.stderr);

    fs.mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    const workFile = path.join(wt.worktreePath, 'src', 'work.mjs');
    fs.writeFileSync(workFile, 'export const draft = 42;\n', 'utf8');

    const r1 = verifyTask(wt.worktreePath, 'T-CB-POP');
    assert.equal(r1.ok, false);
    const r2 = verifyTask(wt.worktreePath, 'T-CB-POP');
    assert.equal(r2.ok, false);
    assert.equal(r2.circuitBreakerTriggered, true);
    assert.ok(r2.stashRef);
    assert.equal(fs.existsSync(workFile), false);

    // Attempt state persisted real last_error_log
    const ctx = getRepoContext(wt.worktreePath);
    const attemptState = getAttemptState(ctx.gitCommonDir, 'T-CB-POP');
    assert.equal(attemptState.attempts, 2);
    assert.equal(attemptState.last_error_log, r2.errorLogPath);

    // `git stash pop` restores stashed implementation cleanly with ZERO collision on .harness/events/
    const popRes = runGit(['stash', 'pop'], { cwd: wt.worktreePath, allowFailure: true });
    assert.equal(popRes.ok, true, `Expected clean git stash pop: ${popRes.stderr}`);
    assert.equal(normalizeNewlines(fs.readFileSync(workFile, 'utf8')), 'export const draft = 42;\n');

    removeWorktree(fixture.repoDir, 'T-CB-POP', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('verify blocks node:test { skip: true }, .only(), .todo(), allows { skip: false }, and rejects wrong-worktree verify', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(
      createTaskRecord({
        id: 'T-SKP',
        title: 'Check skip variants',
        tier: 'T2',
        allowedFiles: ['src/s.mjs', 'test/s.test.mjs'],
        acceptanceTests: ['test/s.test.mjs'],
      }),
    );
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add T-SKP'], { cwd: fixture.repoDir });

    const wt1 = addWorktree(fixture.repoDir, { name: 'T-SKP' });
    const wt2 = addWorktree(fixture.repoDir, { name: 'OTHER' });
    const ctx1 = getRepoContext(wt1.worktreePath);
    acquireClaim(ctx1.gitCommonDir, {
      taskId: 'T-SKP',
      agent: 'a1',
      ide: 'cursor',
      model: 'claude-sonnet-4',
      worktree: ctx1.repoRoot,
      branch: ctx1.branch,
      allowedFiles: ['src/s.mjs', 'test/s.test.mjs'],
    });

    // Running verify from a different worktree must throw
    assert.throws(() => verifyTask(wt2.worktreePath, 'T-SKP'), /actively claimed in another worktree/i);

    fs.mkdirSync(path.join(wt1.worktreePath, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wt1.worktreePath, 'test'), { recursive: true });
    fs.writeFileSync(path.join(wt1.worktreePath, 'src', 's.mjs'), 'export const s = 1;\n', 'utf8');

    const badVariants = [
      "import test from 'node:test';\ntest('x', { skip: true }, () => {});\n",
      "import test from 'node:test';\ntest('x', { todo: 'later' }, () => {});\n",
      "import test from 'node:test';\ntest.only('x', () => {});\n",
      "import test from 'node:test';\ntest.todo('x');\n",
    ];
    for (const content of badVariants) {
      fs.writeFileSync(path.join(wt1.worktreePath, 'test', 's.test.mjs'), content, 'utf8');
      const v = verifyTask(wt1.worktreePath, 'T-SKP', { noCircuitBreaker: true });
      assert.equal(v.ok, false, `Expected skip/weakened variant to fail: ${content}`);
      assert.ok(v.failures.some((f) => f.includes('contains a skipped test')));
    }

    // Explicit { skip: false } is NOT a skipped test and must pass
    fs.writeFileSync(
      path.join(wt1.worktreePath, 'test', 's.test.mjs'),
      "import test from 'node:test';\ntest('x', { skip: false }, () => {});\n",
      'utf8',
    );
    const vOk = verifyTask(wt1.worktreePath, 'T-SKP', { noCircuitBreaker: true });
    assert.equal(vOk.ok, true);

    removeWorktree(fixture.repoDir, 'T-SKP', { force: true });
    removeWorktree(fixture.repoDir, 'OTHER', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('numeric flag validation, same-ms event causality, exact milestone archiving, untracked binary handling, and task block claim sync', () => {
  // Same-ms causality: add_task always applies before status_change
  const ts = '2026-12-20T14:00:00.100Z';
  const events = [
    { filename: 'T-1-2026-12-20T14-00-00-100Z-000001.json', data: { type: 'status_change', task_id: 'T-1', status: 'in-progress', timestamp: ts } },
    { filename: 'T-1-2026-12-20T14-00-00-100Z-ffffff.json', data: { type: 'add_task', task_id: 'T-1', task: { id: 'T-1', title: 'X', allowed_files: ['a.mjs'] }, timestamp: ts } },
  ];
  const { nextDoc, skipped } = applyEventsToDoc({ version: 1, tasks: [] }, events);
  assert.equal(skipped.length, 0);
  assert.equal(nextDoc.tasks[0].status, 'in-progress');

  // Removing created_at violates append-only transition
  const t1 = createTaskRecord({ id: 'T-IMM', title: 'Immutable', allowedFiles: ['a.mjs'] });
  const t1NoCreated = { ...t1 };
  delete t1NoCreated.created_at;
  assert.equal(validateAppendOnlyTransition({ version: 1, tasks: [t1] }, { version: 1, tasks: [t1NoCreated] }).ok, false);

  const fixture = createTestRepo({ withInit: true });
  try {
    // Reject invalid --diff-budget and --ttl
    const badBudget = runCliSubprocess(['task', 'add', 'T-BAD', '--title', 'Bad', '--files', 'a.mjs', '--diff-budget', 'abc'], { cwd: fixture.repoDir });
    assert.notEqual(badBudget.status, 0);
    const zeroBudget = runCliSubprocess(['task', 'add', 'T-BAD2', '--title', 'Bad', '--files', 'a.mjs', '--diff-budget', '0'], { cwd: fixture.repoDir });
    assert.notEqual(zeroBudget.status, 0);

    const addOk = runCliSubprocess(['task', 'add', 'T-GOOD', '--title', 'Good', '--files', 'a.mjs'], { cwd: fixture.repoDir });
    assert.equal(addOk.status, 0);
    const badTtl = runCliSubprocess(['task', 'claim', 'T-GOOD', '--ttl', 'abc'], { cwd: fixture.repoDir });
    assert.notEqual(badTtl.status, 0);

    // Claim + block updates live claim status to blocked
    const claimOk = runCliSubprocess(['task', 'claim', 'T-GOOD', '--no-event'], { cwd: fixture.repoDir });
    assert.equal(claimOk.status, 0);
    const blockOk = runCliSubprocess(['task', 'block', 'T-GOOD', '--reason', 'Need T1 decision'], { cwd: fixture.repoDir });
    assert.equal(blockOk.status, 0);
    const ctx = getRepoContext(fixture.repoDir);
    assert.equal(getClaim(ctx.gitCommonDir, 'T-GOOD').status, 'blocked');

    // Milestone archiving does NOT prefix-collide M1 vs M1-hotfix
    emitHistoryFragment(fixture.repoDir, { taskId: 'T-1', title: 'M1 work', milestone: 'M1' });
    emitHistoryFragment(fixture.repoDir, { taskId: 'T-1-sub', title: 'Hotfix work', milestone: 'M1-hotfix' });
    syncState(fixture.repoDir);
    const arch = archiveMilestoneHistory(fixture.repoDir, 'M1');
    assert.equal(arch.archivedCount, 1);
    const remainingHistory = fs.readFileSync(path.join(fixture.repoDir, 'HISTORY.md'), 'utf8');
    assert.match(remainingHistory, /T-1-sub/);
    assert.doesNotMatch(remainingHistory, /### .* \| T-1 —/);

    // Untracked binary file counts 0 lines and contains no null bytes in diffText
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0a, 0x0a, 0x00, 0xff]);
    fs.writeFileSync(path.join(fixture.repoDir, 'logo.png'), bin);
    const ch = inspectChanges(fixture.repoDir, { compareBase: 'HEAD' });
    assert.equal(ch.perFileStats['logo.png'].added, 0);
    assert.equal(ch.diffText.includes('\u0000'), false);
    assert.match(ch.diffText, /Binary files \/dev\/null and b\/logo\.png differ/);
  } finally {
    fixture.cleanup();
  }
});

test('high-concurrency 8-process claim race, parallel worktree slot locking, and spaces in repo path', async () => {
  const fixture = createTestRepo({ withInit: true, name: 'My Cool Repo' });
  try {
    const doc = loadTasksDoc(fixture.repoDir);
    for (let i = 1; i <= 8; i += 1) {
      doc.tasks.push(createTaskRecord({ id: `T-HC-${i}`, title: `Race ${i}`, allowedFiles: ['src/shared.mjs'] }));
    }
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add 8 race tasks'], { cwd: fixture.repoDir });

    const raceResults = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        spawnCliAsync(['task', 'claim', `T-HC-${i + 1}`, '--agent', `a${i + 1}`, '--no-event'], fixture.repoDir),
      ),
    );
    const winners = raceResults.filter((r) => r.status === 0);
    const losers = raceResults.filter((r) => r.status !== 0);
    assert.equal(winners.length, 1, `Expected 1 winner in 8-way race, got ${winners.length}`);
    assert.equal(losers.length, 7);
    for (const loser of losers) {
      assert.match(loser.stderr, /overlap/i, `Expected clean overlap error, got: ${loser.stderr}`);
    }

    // Parallel worktree creation inside a repo path containing spaces
    const [w1, w2, w3] = await Promise.all([
      spawnCliAsync(['worktree', 'add', 'SP1', '--json'], fixture.repoDir),
      spawnCliAsync(['worktree', 'add', 'SP2', '--json'], fixture.repoDir),
      spawnCliAsync(['worktree', 'add', 'SP3', '--json'], fixture.repoDir),
    ]);
    assert.equal(w1.status, 0, w1.stderr);
    assert.equal(w2.status, 0, w2.stderr);
    assert.equal(w3.status, 0, w3.stderr);

    const slots = [JSON.parse(w1.stdout).slot.slot, JSON.parse(w2.stdout).slot.slot, JSON.parse(w3.stdout).slot.slot].sort();
    assert.deepEqual(slots, [1, 2, 3], 'Concurrent worktree adds must receive unique deterministic slots');

    // Real pre-commit hook execution inside worktree whose path contains spaces
    const wt1Path = JSON.parse(w1.stdout).worktreePath;
    fs.writeFileSync(path.join(wt1Path, 'note.txt'), 'clean commit\n', 'utf8');
    runGit(['add', 'note.txt'], { cwd: wt1Path });
    const commitRes = runGit(['commit', '-m', 'feat: commit in spaced path'], { cwd: wt1Path, allowFailure: true });
    assert.equal(commitRes.ok, true, `Expected pre-commit hook to pass in spaced path: ${commitRes.stderr}`);

    removeWorktree(fixture.repoDir, 'SP1', { force: true });
    removeWorktree(fixture.repoDir, 'SP2', { force: true });
    removeWorktree(fixture.repoDir, 'SP3', { force: true });
  } finally {
    fixture.cleanup();
  }
});
