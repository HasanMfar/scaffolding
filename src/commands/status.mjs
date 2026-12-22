import fs from 'node:fs';
import path from 'node:path';
import { getModelFamily, parseArgs } from '../lib/fs-utils.mjs';
import { getRepoContext, listWorktrees, runGit } from '../lib/git.mjs';
import { loadConfig } from '../lib/config.mjs';
import { listClaims, reapStaleClaims } from '../lib/claims.mjs';
import {
  getHistoryFragmentsDir,
  loadEffectiveTasksDoc,
  readPendingEvents,
  readPendingEventsAcrossWorktrees,
} from '../lib/tasks.mjs';
import { syncRules } from '../lib/rules.mjs';
import { listWorktreesWithMeta } from '../lib/worktree.mjs';

export function runStatusCommand(argv, { cwd = process.cwd() } = {}) {
  const { flags } = parseArgs(argv, { booleanFlags: new Set(['json']) });
  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);
  const reaped = reapStaleClaims(ctx.gitCommonDir);
  const claims = listClaims(ctx.gitCommonDir);
  const rawWorktrees = listWorktrees(ctx.repoRoot);
  const doc = loadEffectiveTasksDoc(ctx.repoRoot, { worktrees: rawWorktrees });
  const localEvents = readPendingEvents(ctx.repoRoot);
  const allWorktreeEvents = readPendingEventsAcrossWorktrees(rawWorktrees);
  const histDir = getHistoryFragmentsDir(ctx.repoRoot);
  const pendingHistory = fs.existsSync(histDir)
    ? fs.readdirSync(histDir).filter((f) => f.endsWith('.md'))
    : [];
  const ruleSync = syncRules(ctx.repoRoot, { checkOnly: true, config: cfg });
  const worktrees = listWorktreesWithMeta(ctx.repoRoot).map((w) => {
    let dirtyCount = 0;
    if (fs.existsSync(w.path)) {
      const st = runGit(['status', '--porcelain'], { cwd: w.path, allowFailure: true });
      if (st.ok && st.stdout.trim()) {
        dirtyCount = st.stdout.split('\n').filter((l) => l.trim()).length;
      }
    }
    const wtResolved = path.resolve(w.path);
    const wtKey = process.platform === 'win32' ? wtResolved.toLowerCase() : wtResolved;
    const wtLatestEvent = allWorktreeEvents
      .filter((e) => e.worktree && (process.platform === 'win32' ? e.worktree.toLowerCase() : e.worktree) === wtKey)
      .pop();
    return {
      ...w,
      dirtyCount,
      latestEvent: wtLatestEvent
        ? {
            task_id: wtLatestEvent.data.task_id,
            status: wtLatestEvent.data.status || wtLatestEvent.data.type,
          }
        : null,
    };
  });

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
    pendingEventsCount: localEvents.length,
    pendingEventsAcrossWorktreesCount: allWorktreeEvents.length,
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
    `Tasks (${doc.tasks.length}, across ${worktrees.length} worktree(s)): todo=${counts.todo} | in-progress=${counts['in-progress']} | needs-review=${counts['needs-review']} | blocked=${counts.blocked} | done=${counts.done}`,
  );
  console.log(
    `Pending branch fragments: ${localEvents.length} local / ${allWorktreeEvents.length} across worktrees, ${pendingHistory.length} history file(s)`,
  );
  console.log(`Active parallel claims (${claims.length}):`);
  if (claims.length === 0) {
    console.log('  (none)');
  } else {
    for (const c of claims) {
      console.log(
        `  - ${c.task_id} [${c.tier}/${c.status}] agent=${c.agent} ide=${c.ide} model=${c.model} family=${getModelFamily(c.model)} branch=${c.branch} attempts=${c.attempts} expires=${c.expires_at}`,
      );
    }
  }
  const coMergeWarnings = [];
  for (const t of doc.tasks) {
    if (!Array.isArray(t.co_merge) || t.co_merge.length === 0) continue;
    if (t.status !== 'needs-review' && t.status !== 'done') continue;
    for (const partnerId of t.co_merge) {
      const partner = doc.tasks.find((x) => x.id === partnerId);
      if (partner && partner.status !== t.status && partner.status !== 'done') {
        coMergeWarnings.push(`${t.id} (${t.status}) must co-merge with ${partnerId} (${partner.status})`);
      }
    }
  }
  if (coMergeWarnings.length > 0) {
    console.log(`Co-merge warnings (${coMergeWarnings.length}):`);
    for (const w of coMergeWarnings) console.log(`  ! ${w}`);
  }
  console.log(`Worktrees (${worktrees.length}):`);
  for (const w of worktrees) {
    const evStr = w.latestEvent ? ` | latest=${w.latestEvent.task_id}:${w.latestEvent.status}` : '';
    const dirtyStr = w.dirtyCount > 0 ? `dirty=${w.dirtyCount}` : 'clean';
    console.log(`  - ${w.branch} | slot=${w.slot ?? '?'} PORT=${w.port ?? '?'} | ${dirtyStr}${evStr} | ${w.path}`);
  }
  return 0;
}
