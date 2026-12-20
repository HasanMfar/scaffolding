import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../lib/fs-utils.mjs';
import { getRepoContext } from '../lib/git.mjs';
import { loadConfig } from '../lib/config.mjs';
import { listClaims, reapStaleClaims } from '../lib/claims.mjs';
import { getHistoryFragmentsDir, loadEffectiveTasksDoc, readPendingEvents } from '../lib/tasks.mjs';
import { syncRules } from '../lib/rules.mjs';
import { listWorktreesWithMeta } from '../lib/worktree.mjs';

export function runStatusCommand(argv, { cwd = process.cwd() } = {}) {
  const { flags } = parseArgs(argv, { booleanFlags: new Set(['json']) });
  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);
  const reaped = reapStaleClaims(ctx.gitCommonDir);
  const claims = listClaims(ctx.gitCommonDir);
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  const pendingEvents = readPendingEvents(ctx.repoRoot);
  const histDir = getHistoryFragmentsDir(ctx.repoRoot);
  const pendingHistory = fs.existsSync(histDir)
    ? fs.readdirSync(histDir).filter((f) => f.endsWith('.md'))
    : [];
  const ruleSync = syncRules(ctx.repoRoot, { checkOnly: true, config: cfg });
  const worktrees = listWorktreesWithMeta(ctx.repoRoot);

  const counts = { todo: 0, 'in-progress': 0, blocked: 0, 'needs-review': 0, done: 0 };
  for (const t of doc.tasks) {
    counts[t.status] = (counts[t.status] || 0) + 1;
  }

  const summary = {
    repoRoot: ctx.repoRoot,
    branch: ctx.branch,
    isLinkedWorktree: ctx.isLinkedWorktree,
    ruleSyncOk: ruleSync.ok,
    agentsLineCount: ruleSync.lineCount,
    maxAgentsLines: ruleSync.maxLines,
    tasksTotal: doc.tasks.length,
    taskCounts: counts,
    activeClaims: claims,
    reapedClaimsCount: reaped.length,
    pendingEventsCount: pendingEvents.length,
    pendingHistoryCount: pendingHistory.length,
    worktrees,
  };

  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  console.log(`Harness Status — ${path.basename(ctx.repoRoot)} (branch: ${ctx.branch}${ctx.isLinkedWorktree ? ', linked worktree' : ''})`);
  console.log(`Rules: ${ruleSync.ok ? 'IN SYNC' : 'DRIFTED'} (AGENTS.md: ${ruleSync.lineCount}/${ruleSync.maxLines} lines)`);
  console.log(
    `Tasks (${doc.tasks.length}): todo=${counts.todo} | in-progress=${counts['in-progress']} | needs-review=${counts['needs-review']} | blocked=${counts.blocked} | done=${counts.done}`,
  );
  console.log(`Pending branch fragments: ${pendingEvents.length} event(s), ${pendingHistory.length} history file(s)`);
  console.log(`Active parallel claims (${claims.length}):`);
  if (claims.length === 0) {
    console.log('  (none)');
  } else {
    for (const c of claims) {
      console.log(
        `  - ${c.task_id} [${c.tier}/${c.status}] agent=${c.agent} ide=${c.ide} model=${c.model} branch=${c.branch} attempts=${c.attempts} expires=${c.expires_at}`,
      );
    }
  }
  console.log(`Worktrees (${worktrees.length}):`);
  for (const w of worktrees) {
    console.log(`  - ${w.branch} | slot=${w.slot ?? '?'} PORT=${w.port ?? '?'} | ${w.path}`);
  }
  return 0;
}
