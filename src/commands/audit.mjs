import { formatUtcTimestamp, matchesAnyGlob, parseArgs } from '../lib/fs-utils.mjs';
import { getRepoContext, inspectChanges, listWorktrees, resolveCompareBase } from '../lib/git.mjs';
import { loadConfig } from '../lib/config.mjs';
import {
  emitHistoryFragment,
  emitTaskEvent,
  findTask,
  loadEffectiveTasksDoc,
} from '../lib/tasks.mjs';
import { getClaim, unlockClaim } from '../lib/claims.mjs';
import { getModelFamily } from '../lib/verify.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'force', 'keep-claim']);

export function runAuditCommand(argv, { cwd = process.cwd() } = {}) {
  const { positional, flags } = parseArgs(argv, { booleanFlags: BOOLEAN_FLAGS });
  const taskId = positional[0];
  const verdict = String(flags.verdict || '').toLowerCase();
  const auditorModel = flags.model || flags['auditor-model'] || 'unknown';
  const notes = flags.notes || '';
  const gotchas = flags.gotchas || 'None noted.';

  if (!taskId || (verdict !== 'pass' && verdict !== 'fail')) {
    throw new Error(
      'Usage: harness audit <task-id> --verdict pass|fail --model <auditor-model> [--notes "..."] [--gotchas "..."] [--escalate T1|T2]',
    );
  }

  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);
  const worktrees = listWorktrees(ctx.repoRoot);
  const doc = loadEffectiveTasksDoc(ctx.repoRoot, { worktrees });
  const task = findTask(doc, taskId);
  if (!task) throw new Error(`Task "${taskId}" not found.`);

  if (verdict === 'pass' && task.status !== 'needs-review' && !flags.force) {
    throw new Error(
      `Task "${taskId}" has status "${task.status}", not "needs-review". ` +
        `Run \`harness verify ${taskId}\` first so all deterministic checks pass before Tier 3 approval.`,
    );
  }

  const claim = getClaim(ctx.gitCommonDir, taskId);
  const builderModel = (claim && claim.model) || 'unknown';
  const builderFamily = getModelFamily(builderModel);
  const auditorFamily = getModelFamily(auditorModel);
  const warnings = [];

  const approvedBy = typeof flags['approved-by'] === 'string' ? flags['approved-by'].trim() : '';
  const humanApproved = /^human:\S+/.test(approvedBy);
  let sameFamilyApprovedBy = null;

  if (builderFamily !== 'unknown' && auditorFamily !== 'unknown' && builderFamily === auditorFamily) {
    if (verdict === 'pass' && !humanApproved) {
      throw new Error(
        `Self-audit blocked: builder (${builderModel}) and Tier 3 auditor (${auditorModel}) are both in model family "${auditorFamily}". ` +
          `Start a FRESH Tier 3 session using a DIFFERENT model family, OR warn the user, ask for permission, and re-run with --approved-by human:<name>.`,
      );
    }
    if (verdict === 'pass') sameFamilyApprovedBy = approvedBy;
    warnings.push(
      `Cross-model-family advisory: builder (${builderModel}) and Tier 3 auditor (${auditorModel}) are both in family "${auditorFamily}". ` +
        `Using a different model family for Tier 3 auditing is recommended.`,
    );
  }
  if (Array.isArray(task.co_merge) && task.co_merge.length > 0) {
    const pendingPartners = task.co_merge.filter((pid) => {
      const p = findTask(doc, pid);
      return !p || p.status !== 'done';
    });
    if (pendingPartners.length > 0) {
      warnings.push(
        `Co-merge reminder: ${taskId} declares co_merge with [${task.co_merge.join(', ')}] ` +
          `(pending: ${pendingPartners.join(', ')}). Merge these branches together into ${cfg.baseBranch}.`,
      );
    }
  }

  if (verdict === 'pass') {
    const compareBase = resolveCompareBase(ctx.repoRoot, { baseBranch: cfg.baseBranch });
    const artifactGlobs = cfg.harnessArtifactGlobs || [];
    const changes = inspectChanges(ctx.repoRoot, {
      compareBase,
      ignorePatterns: [(p) => matchesAnyGlob(p, artifactGlobs)],
    });

    const eventRes = emitTaskEvent(ctx.repoRoot, {
      type: 'status_change',
      task_id: taskId,
      status: 'done',
      auditor_model: auditorModel,
      audit_notes: notes || 'Passed Tier 3 skeptical audit.',
      audited_at: formatUtcTimestamp(),
      ...(sameFamilyApprovedBy ? { same_family_approved_by: sameFamilyApprovedBy } : {}),
    });

    const historyRes = emitHistoryFragment(ctx.repoRoot, {
      taskId,
      title: task.title,
      commit: ctx.headCommit || 'uncommitted',
      agent: claim ? claim.agent : 'unknown',
      ide: claim ? claim.ide : 'unknown',
      model: builderModel,
      tier: claim ? claim.tier : task.tier,
      auditorModel,
      milestone: task.milestone || 'unassigned',
      filesChanged: changes.allChanged,
      verification: `harness verify + Tier 3 audit PASS (${auditorModel})${sameFamilyApprovedBy ? ` [same-family audit approved by ${sameFamilyApprovedBy}]` : ''}`,
      gotchas,
    });

    if (!flags['keep-claim'] && claim) {
      unlockClaim(ctx.gitCommonDir, taskId, { force: true });
    }

    const result = {
      ok: true,
      taskId,
      verdict: 'pass',
      status: 'done',
      event: eventRes.relPath,
      historyFragment: historyRes.relPath,
      warnings,
    };

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const w of warnings) console.warn(`WARN: ${w}`);
      console.log(`Tier 3 audit PASSED for ${taskId} (auditor=${auditorModel}).`);
      console.log(`Status event: ${eventRes.relPath}`);
      console.log(`History fragment: ${historyRes.relPath}`);
      console.log(`Next: commit your branch atomically, merge to ${cfg.baseBranch}, and run \`harness sync-state\`.`);
      console.log(`STOP: Tier 3 audit complete. Start a FRESH session for the next task.`);
    }
    return 0;
  }

  // verdict === 'fail'
  const escalateTo = flags.escalate || 'T2';
  const nextStatus = escalateTo === 'T1' ? 'blocked' : 'todo';
  const eventRes = emitTaskEvent(ctx.repoRoot, {
    type: 'status_change',
    task_id: taskId,
    status: nextStatus,
    escalate_to: escalateTo,
    blocked_reason: nextStatus === 'blocked' ? notes || 'Tier 3 audit failed; escalated to T1.' : undefined,
    auditor_model: auditorModel,
    audit_notes: notes || 'Failed Tier 3 skeptical audit.',
    audited_at: formatUtcTimestamp(),
  });

  const result = {
    ok: false,
    taskId,
    verdict: 'fail',
    status: nextStatus,
    escalateTo,
    event: eventRes.relPath,
    warnings,
  };

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const w of warnings) console.warn(`WARN: ${w}`);
    console.log(`Tier 3 audit FAILED for ${taskId} -> status="${nextStatus}", escalate_to="${escalateTo}".`);
    console.log(`Event: ${eventRes.relPath}`);
    if (notes) console.log(`Findings: ${notes}`);
  }
  return 1;
}
