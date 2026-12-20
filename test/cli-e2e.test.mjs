import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestRepo, runCliSubprocess } from './helpers.mjs';
import { runGit } from '../src/lib/git.mjs';

test('CLI end-to-end workflow: init -> task add -> worktree -> claim -> verify -> audit -> merge -> sync-state -> status', () => {
  const fixture = createTestRepo({ withInit: false, name: 'e2e-app' });
  try {
    // 1. harness init
    const initRes = runCliSubprocess(['init', '--name', 'e2e-app'], { cwd: fixture.repoDir });
    assert.equal(initRes.status, 0, initRes.stderr);
    runGit(['add', '-A'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: init'], { cwd: fixture.repoDir });

    // 2. harness task add (Tier 1)
    const addRes = runCliSubprocess(
      [
        'task',
        'add',
        'T-001',
        '--title',
        'Add greet function',
        '--tier',
        'T2',
        '--milestone',
        'M1',
        '--files',
        'src/greet.mjs,test/greet.test.mjs',
        '--out-of-bounds',
        'src/auth/**',
        '--tests',
        'test/greet.test.mjs',
        '--invariant',
        'greet(name) trims whitespace',
        '--criteria',
        'Unit test passes cleanly',
      ],
      { cwd: fixture.repoDir },
    );
    assert.equal(addRes.status, 0, addRes.stderr);
    runGit(['add', 'tasks.json'], { cwd: fixture.repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: add T-001'], { cwd: fixture.repoDir });

    // 3. harness worktree add
    const wtAddRes = runCliSubprocess(['worktree', 'add', 'T-001', '--json'], { cwd: fixture.repoDir });
    assert.equal(wtAddRes.status, 0, wtAddRes.stderr);
    const wtMeta = JSON.parse(wtAddRes.stdout);
    const wtPath = wtMeta.worktreePath;
    assert.equal(wtMeta.slot.slot, 1);

    // 4. harness task claim inside worktree
    const claimRes = runCliSubprocess(
      ['task', 'claim', 'T-001', '--agent', 'cursor', '--ide', 'cursor', '--model', 'claude-sonnet-4'],
      { cwd: wtPath },
    );
    assert.equal(claimRes.status, 0, claimRes.stderr);

    // 5. Log an explicit assumption note
    const noteRes = runCliSubprocess(
      ['task', 'note', 'T-001', '--kind', 'assumption', '--message', 'Empty name defaults to world'],
      { cwd: wtPath },
    );
    assert.equal(noteRes.status, 0, noteRes.stderr);

    // 6. Implement code + locked acceptance test
    fs.mkdirSync(path.join(wtPath, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wtPath, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(wtPath, 'src', 'greet.mjs'),
      "export function greet(name = '') { const n = name.trim() || 'world'; return `Hello, ${n}!`; }\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(wtPath, 'test', 'greet.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/greet.mjs';\ntest('greet trims', () => { assert.equal(greet('  Ada  '), 'Hello, Ada!'); });\n",
      'utf8',
    );

    // 7. harness verify T-001 -> needs-review + packet
    const verifyRes = runCliSubprocess(['verify', 'T-001', '--json'], { cwd: wtPath });
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    const vJson = JSON.parse(verifyRes.stdout);
    assert.equal(vJson.ok, true);
    assert.equal(vJson.status, 'needs-review');
    assert.equal(fs.existsSync(vJson.packetAbsPath), true);

    // 8. harness audit T-001 --verdict pass (Tier 3, different model family)
    const auditRes = runCliSubprocess(
      ['audit', 'T-001', '--verdict', 'pass', '--model', 'gemini-2.5-pro', '--notes', 'All invariants verified'],
      { cwd: wtPath },
    );
    assert.equal(auditRes.status, 0, auditRes.stderr);

    // 9. Commit atomically on feature branch & merge to main
    runGit(['add', '-A'], { cwd: wtPath });
    runGit(['commit', '--no-verify', '-m', 'feat(T-001): add greet function'], { cwd: wtPath });
    runGit(['merge', '--no-ff', wtMeta.branch, '-m', 'merge T-001'], { cwd: fixture.repoDir });

    // 10. Fold state on main via harness sync-state
    const syncRes = runCliSubprocess(['sync-state', '--json'], { cwd: fixture.repoDir });
    assert.equal(syncRes.status, 0, syncRes.stderr);
    const syncJson = JSON.parse(syncRes.stdout);
    assert.ok(syncJson.appliedEvents.length >= 3);
    assert.equal(syncJson.foldedHistory.length, 1);

    // 11. Check harness status --json
    const statusRes = runCliSubprocess(['status', '--json'], { cwd: fixture.repoDir });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.taskCounts.done, 1);
    assert.equal(statusJson.ruleSyncOk, true);
    assert.equal(statusJson.activeClaims.length, 0);

    // 12. Clean up worktree
    const rmRes = runCliSubprocess(['worktree', 'remove', 'T-001'], { cwd: fixture.repoDir });
    assert.equal(rmRes.status, 0, rmRes.stderr);
  } finally {
    fixture.cleanup();
  }
});
