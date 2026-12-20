import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initRepo } from '../src/lib/init.mjs';
import { runGit } from '../src/lib/git.mjs';

export function createTempDir(prefix = 'harness-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTempDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort cleanup on Windows temp dirs
  }
}

export function createTestRepo({ withInit = true, name = 'demo-repo' } = {}) {
  const parent = createTempDir('harness-suite-');
  const repoDir = path.join(parent, name);
  fs.mkdirSync(repoDir, { recursive: true });

  runGit(['init', '-b', 'main'], { cwd: repoDir });
  runGit(['config', 'user.name', 'Harness Test'], { cwd: repoDir });
  runGit(['config', 'user.email', 'test@harness.local'], { cwd: repoDir });
  runGit(['config', 'core.symlinks', 'false'], { cwd: repoDir });

  if (withInit) {
    initRepo(repoDir, { projectName: name, baseBranch: 'main' });
    runGit(['add', '-A'], { cwd: repoDir });
    runGit(['commit', '--no-verify', '-m', 'chore: init harness'], { cwd: repoDir });
  }

  return {
    parent,
    repoDir,
    cleanup() {
      removeTempDir(parent);
    },
  };
}

export function runCliSubprocess(args, { cwd, env = {} } = {}) {
  const binPath = path.resolve(process.cwd(), 'bin', 'harness.mjs');
  try {
    const stdout = execFileSync(process.execPath, [binPath, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: err.stdout ? err.stdout.toString('utf8') : '',
      stderr: err.stderr ? err.stderr.toString('utf8') : err.message,
    };
  }
}
