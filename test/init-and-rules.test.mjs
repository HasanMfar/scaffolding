import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestRepo } from './helpers.mjs';
import { countLines, syncRules } from '../src/lib/rules.mjs';

test('init creates lean AGENTS.md (<100 lines), state docs, hooks, and regular-file IDE rules', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const expectedFiles = [
      'AGENTS.md',
      'PLAN.md',
      'tasks.json',
      'HISTORY.md',
      'DECISIONS.md',
      'docs/tiers.md',
      'docs/architecture.md',
      'docs/testing.md',
      '.worktreeinclude',
      '.harness/config.json',
      '.githooks/pre-commit',
      'CLAUDE.md',
      '.cursor/rules/harness.mdc',
      '.windsurfrules',
      '.github/copilot-instructions.md',
      'GEMINI.md',
    ];

    for (const rel of expectedFiles) {
      const abs = path.join(fixture.repoDir, rel);
      assert.equal(fs.existsSync(abs), true, `Expected ${rel} to exist`);
      assert.equal(fs.lstatSync(abs).isSymbolicLink(), false, `Expected ${rel} NOT to be a symlink`);
    }

    const agentsText = fs.readFileSync(path.join(fixture.repoDir, 'AGENTS.md'), 'utf8');
    const lines = countLines(agentsText);
    assert.ok(lines > 10 && lines < 100, `AGENTS.md should be < 100 lines, got ${lines}`);

    const claudeText = fs.readFileSync(path.join(fixture.repoDir, 'CLAUDE.md'), 'utf8');
    assert.match(claudeText, /@AGENTS\.md/);

    const cursorText = fs.readFileSync(path.join(fixture.repoDir, '.cursor/rules/harness.mdc'), 'utf8');
    assert.match(cursorText, /alwaysApply:\s*true/);

    const check = syncRules(fixture.repoDir, { checkOnly: true });
    assert.equal(check.ok, true);
    assert.equal(check.drifted.length, 0);
    assert.equal(check.missing.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test('sync-rules detects IDE rule drift and repairs it deterministically', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const geminiPath = path.join(fixture.repoDir, 'GEMINI.md');
    fs.appendFileSync(geminiPath, '\n# rogue edit\n', 'utf8');

    const checkBefore = syncRules(fixture.repoDir, { checkOnly: true });
    assert.equal(checkBefore.ok, false);
    assert.deepEqual(checkBefore.drifted, ['GEMINI.md']);

    const repair = syncRules(fixture.repoDir, { checkOnly: false });
    assert.equal(repair.ok, true);
    assert.deepEqual(repair.updated, ['GEMINI.md']);

    const checkAfter = syncRules(fixture.repoDir, { checkOnly: true });
    assert.equal(checkAfter.ok, true);
  } finally {
    fixture.cleanup();
  }
});

test('sync-rules fails if AGENTS.md reaches 100 or more lines', () => {
  const fixture = createTestRepo({ withInit: true });
  try {
    const agentsPath = path.join(fixture.repoDir, 'AGENTS.md');
    const bloated = Array.from({ length: 105 }, (_, i) => `Line ${i + 1}`).join('\n') + '\n';
    fs.writeFileSync(agentsPath, bloated, 'utf8');

    const check = syncRules(fixture.repoDir, { checkOnly: true });
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.includes('exceeding the lean map limit')));
  } finally {
    fixture.cleanup();
  }
});
