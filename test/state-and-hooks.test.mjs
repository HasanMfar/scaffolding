import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempDir, createTestRepo, removeTempDir, runCliSubprocess } from './helpers.mjs';
import { runGit } from '../src/lib/git.mjs';
import {
  createTaskRecord,
  emitHistoryFragment,
  emitTaskEvent,
  getTasksPath,
  loadTasksDoc,
  syncState,
  validateAppendOnlyTransition,
} from '../src/lib/tasks.mjs';
import { writeJson } from '../src/lib/fs-utils.mjs';
import { addWorktree, removeWorktree } from '../src/lib/worktree.mjs';
import { runPreCommitChecks, scanTextForSecrets } from '../src/lib/hooks.mjs';
import {
  getBundledSkillDir,
  getDefaultGlobalSkillTargets,
  installGlobalSkill,
  promoteRepoSkill,
} from '../src/lib/skills.mjs';

test('tasks.json enforces append/status-flip-only (blocks deletions and reordering)', () => {
  const t1 = createTaskRecord({ id: 'T-001', title: 'First', allowedFiles: ['a.mjs'] });
  const t2 = createTaskRecord({ id: 'T-002', title: 'Second', allowedFiles: ['b.mjs'] });
  const t3 = createTaskRecord({ id: 'T-003', title: 'Third', allowedFiles: ['c.mjs'] });

  const before = { version: 1, tasks: [t1, t2] };

  // Valid: flip status + append t3
  const validAfter = {
    version: 1,
    tasks: [{ ...t1, status: 'done' }, { ...t2, status: 'in-progress' }, t3],
  };
  assert.equal(validateAppendOnlyTransition(before, validAfter).ok, true);

  // Invalid: delete t2
  const deletedAfter = { version: 1, tasks: [t1] };
  const delRes = validateAppendOnlyTransition(before, deletedAfter);
  assert.equal(delRes.ok, false);
  assert.ok(delRes.violations.some((v) => v.includes('Deleting tasks is forbidden')));

  // Invalid: reorder t1 and t2
  const reorderedAfter = { version: 1, tasks: [t2, t1] };
  const reorderRes = validateAppendOnlyTransition(before, reorderedAfter);
  assert.equal(reorderRes.ok, false);
  assert.ok(reorderRes.violations.some((v) => v.includes('Reordering or deleting tasks is forbidden')));
});

test('parallel branches emit conflict-free fragments, merge cleanly, fold via sync-state, and archive milestones', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const doc = loadTasksDoc(fixture.repoDir);
    doc.tasks.push(
      createTaskRecord({ id: 'T-301', title: 'Feature A', milestone: 'M1', allowedFiles: ['src/a.mjs'] }),
      createTaskRecord({ id: 'T-302', title: 'Feature B', milestone: 'M1', allowedFiles: ['src/b.mjs'] }),
      createTaskRecord({ id: 'T-303', title: 'Feature C', milestone: 'M2', allowedFiles: ['src/c.mjs'] }),
    );
    writeJson(getTasksPath(fixture.repoDir), doc);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add M1 and M2 tasks'], { cwd: fixture.repoDir });

    const wt1 = addWorktree(fixture.repoDir, { name: 'T-301' });
    const wt2 = addWorktree(fixture.repoDir, { name: 'T-302' });

    // Branch 1 writes src/a.mjs + conflict-free event & history fragment
    fs.mkdirSync(path.join(wt1.worktreePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt1.worktreePath, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    emitTaskEvent(wt1.worktreePath, { type: 'status_change', task_id: 'T-301', status: 'done', auditor_model: 'gemini-2.5-pro' });
    emitHistoryFragment(wt1.worktreePath, {
      taskId: 'T-301',
      title: 'Feature A',
      milestone: 'M1',
      agent: 'cursor',
      model: 'claude-sonnet-4',
      auditorModel: 'gemini-2.5-pro',
      filesChanged: ['src/a.mjs'],
    });
    runGit(['add', '-A'], { cwd: wt1.worktreePath });
    runGit(['commit', '--no-verify', '-m', 'feat(T-301): feature A'], { cwd: wt1.worktreePath });

    // Branch 2 writes src/b.mjs + conflict-free event & history fragment
    fs.mkdirSync(path.join(wt2.worktreePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    emitTaskEvent(wt2.worktreePath, { type: 'status_change', task_id: 'T-302', status: 'done', auditor_model: 'gpt-5' });
    emitHistoryFragment(wt2.worktreePath, {
      taskId: 'T-302',
      title: 'Feature B',
      milestone: 'M1',
      agent: 'claude-code',
      model: 'claude-opus-4',
      auditorModel: 'gpt-5',
      filesChanged: ['src/b.mjs'],
    });
    runGit(['add', '-A'], { cwd: wt2.worktreePath });
    runGit(['commit', '--no-verify', '-m', 'feat(T-302): feature B'], { cwd: wt2.worktreePath });

    // Merge BOTH parallel branches into main -> ZERO merge conflicts!
    runGit(['merge', '--no-ff', wt1.branch, '-m', 'merge T-301'], { cwd: fixture.repoDir });
    runGit(['merge', '--no-ff', wt2.branch, '-m', 'merge T-302'], { cwd: fixture.repoDir });

    // Also add an M2 history fragment to verify selective archiving
    emitHistoryFragment(fixture.repoDir, {
      taskId: 'T-303',
      title: 'Feature C',
      milestone: 'M2',
      filesChanged: ['src/c.mjs'],
    });

    // Fold state on main
    const fold = syncState(fixture.repoDir);
    assert.equal(fold.appliedEvents.length, 2);
    assert.equal(fold.foldedHistory.length, 3);

    const updatedDoc = loadTasksDoc(fixture.repoDir);
    assert.equal(updatedDoc.tasks.find((t) => t.id === 'T-301').status, 'done');
    assert.equal(updatedDoc.tasks.find((t) => t.id === 'T-302').status, 'done');
    assert.equal(updatedDoc.tasks.find((t) => t.id === 'T-303').status, 'todo');

    const historyText = fs.readFileSync(path.join(fixture.repoDir, 'HISTORY.md'), 'utf8');
    assert.match(historyText, /T-301/);
    assert.match(historyText, /T-302/);
    assert.match(historyText, /T-303/);

    // Archive milestone M1 -> moves T-301 & T-302 to docs/archive/M1-HISTORY.md, keeps T-303 in HISTORY.md
    const archive = syncState(fixture.repoDir, { archiveMilestone: 'M1' });
    assert.equal(archive.archiveResult.archivedCount, 2);
    assert.equal(archive.archiveResult.archivePath, 'docs/archive/M1-HISTORY.md');

    const archivedContent = fs.readFileSync(path.join(fixture.repoDir, 'docs', 'archive', 'M1-HISTORY.md'), 'utf8');
    assert.match(archivedContent, /T-301/);
    assert.match(archivedContent, /T-302/);

    const activeHistory = fs.readFileSync(path.join(fixture.repoDir, 'HISTORY.md'), 'utf8');
    assert.doesNotMatch(activeHistory, /### .*T-301/);
    assert.match(activeHistory, /T-303/);
    assert.match(activeHistory, /docs\/archive\/M1-HISTORY\.md/);

    // tasks.json remained append-only (still has all 3 tasks)
    assert.equal(loadTasksDoc(fixture.repoDir).tasks.length, 3);

    removeWorktree(fixture.repoDir, 'T-301', { force: true });
    removeWorktree(fixture.repoDir, 'T-302', { force: true });
  } finally {
    fixture.cleanup();
  }
});

test('secret scanner and pre-commit checks catch secrets & protected paths while allowing safe placeholders', () => {
  // Construct test strings dynamically so our own repo secret scanner never flags this test file
  const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const fakeGh = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const safePlaceholder = 'api_key = "your_example_placeholder_value"';
  const ignoredLine = `const key = "${fakeAws}"; // harness-secret-ok`;

  const findings = scanTextForSecrets(
    [
      `const a = "${fakeAws}";`,
      `const b = "${fakeGh}";`,
      safePlaceholder,
      ignoredLine,
    ].join('\n'),
    'src/config.mjs',
  );

  assert.equal(findings.length, 2);
  assert.equal(findings[0].rule, 'AWS Access Key ID');
  assert.equal(findings[1].rule, 'GitHub Token');

  const fixture = createTestRepo({ withInit: true });
  try {
    fs.mkdirSync(path.join(fixture.repoDir, 'src', 'auth'), { recursive: true });
    fs.writeFileSync(path.join(fixture.repoDir, 'src', 'auth', 'login.mjs'), `export const k = "${fakeAws}";\n`, 'utf8');
    runGit(['add', 'src/auth/login.mjs'], { cwd: fixture.repoDir });

    const pre = runPreCommitChecks(fixture.repoDir);
    assert.equal(pre.ok, false);
    assert.equal(pre.secretFindings.length, 1);
    assert.deepEqual(pre.highRiskFiles, ['src/auth/login.mjs']);
  } finally {
    fixture.cleanup();
  }
});

test('promote-skill writes .agents/skills/<slug>/SKILL.md and install-skill copies without symlinks', () => {
  const fixture = createTestRepo({ withInit: true });
  const tempTargetsRoot = createTempDir('harness-skill-install-');
  try {
    const promoted = promoteRepoSkill(fixture.repoDir, {
      name: 'No Raw SQL',
      mistake: 'Agent concatenated user input into SQL string',
      rootCause: 'Skipped repository query builder helper',
      rule: 'Always use parameterized queries via db.query(sql, params)',
      steps: ['Import db helper', 'Pass params array', 'Add injection unit test'],
    });
    assert.equal(promoted.relPath, '.agents/skills/no-raw-sql/SKILL.md');
    const skillBody = fs.readFileSync(promoted.absPath, 'utf8');
    assert.match(skillBody, /name: no-raw-sql/);
    assert.match(skillBody, /Always use parameterized queries/);

    assert.equal(path.basename(getBundledSkillDir()), 'scaffolding');
    const defaultTargets = getDefaultGlobalSkillTargets(tempTargetsRoot);
    assert.deepEqual(defaultTargets, [
      path.join(tempTargetsRoot, '.agents', 'skills', 'scaffolding'),
      path.join(tempTargetsRoot, '.gemini', 'config', 'skills', 'scaffolding'),
    ]);

    const t1 = path.join(tempTargetsRoot, 'agents', 'scaffolding');
    const t2 = path.join(tempTargetsRoot, 'gemini', 'scaffolding');
    const installed = installGlobalSkill({ targets: [t1, t2] });
    assert.equal(installed.targets.length, 2);
    for (const target of [t1, t2]) {
      const skillFile = path.join(target, 'SKILL.md');
      const refFile = path.join(target, 'references', 'tier-prompts.md');
      assert.equal(fs.existsSync(skillFile), true);
      assert.equal(fs.existsSync(refFile), true);
      assert.equal(fs.lstatSync(skillFile).isSymbolicLink(), false);
      assert.match(fs.readFileSync(skillFile, 'utf8'), /^name:\s*scaffolding$/m);
    }

    assert.throws(
      () => installGlobalSkill({ targets: [getBundledSkillDir()] }),
      /cannot be the same as or inside source/,
    );
    assert.throws(
      () => installGlobalSkill({ targets: [path.join(getBundledSkillDir(), 'nested')] }),
      /cannot be the same as or inside source/,
    );

    const fakeHome = path.join(tempTargetsRoot, 'fake-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const helpRes = runCliSubprocess(['install-skill', '--help'], {
      cwd: tempTargetsRoot,
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage: harness install-skill/);
    assert.equal(fs.existsSync(path.join(fakeHome, '.agents')), false);

    const missingTargetRes = runCliSubprocess(['install-skill', '--target'], {
      cwd: tempTargetsRoot,
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    assert.notEqual(missingTargetRes.status, 0);
    assert.match(missingTargetRes.stderr, /--target requires a directory path/);
    assert.equal(fs.existsSync(path.join(tempTargetsRoot, 'true')), false);

    const dryJsonRes = runCliSubprocess(['install-skill', '--dry-run', '--json'], {
      cwd: tempTargetsRoot,
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    assert.equal(dryJsonRes.status, 0, dryJsonRes.stderr);
    const dryPayload = JSON.parse(dryJsonRes.stdout);
    assert.equal(dryPayload.dryRun, true);
    assert.equal(path.basename(dryPayload.sourceDir), 'scaffolding');
    assert.deepEqual(dryPayload.targets, getDefaultGlobalSkillTargets(fakeHome));
  } finally {
    fixture.cleanup();
    removeTempDir(tempTargetsRoot);
  }
});
