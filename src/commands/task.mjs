import { asList, formatUtcTimestamp, getModelFamily, parseArgs, writeJson } from '../lib/fs-utils.mjs';
import { getRepoContext, listWorktrees } from '../lib/git.mjs';
import { loadConfig } from '../lib/config.mjs';
import {
  createTaskRecord,
  emitTaskEvent,
  findTask,
  findTaskPacketAndWorktree,
  getTasksPath,
  loadEffectiveTasksDoc,
  loadTasksDoc,
  readPendingEventsAcrossWorktrees,
  validateAppendOnlyTransition,
} from '../lib/tasks.mjs';
import {
  acquireClaim,
  getClaim,
  heartbeatClaim,
  listClaims,
  reapStaleClaims,
  selectNextTask,
  unlockClaim,
  updateClaimStatus,
  updateClaimTarget,
} from '../lib/claims.mjs';
import { addWorktree } from '../lib/worktree.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'direct', 'force', 'no-event', 'claim', 'worktree']);

export function runTaskCommand(argv, { cwd = process.cwd() } = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    printTaskHelp();
    return 0;
  }

  const { positional, flags } = parseArgs(rest, { booleanFlags: BOOLEAN_FLAGS });
  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);

  switch (sub) {
    case 'add':
      return cmdAdd(ctx, cfg, positional, flags);
    case 'list':
      return cmdList(ctx, flags);
    case 'next':
      return cmdNext(ctx, cfg, flags);
    case 'show':
      return cmdShow(ctx, positional, flags);
    case 'claim':
      return cmdClaim(ctx, cfg, positional, flags);
    case 'heartbeat':
      return cmdHeartbeat(ctx, positional, flags);
    case 'unlock':
      return cmdUnlock(ctx, positional, flags);
    case 'note':
      return cmdNote(ctx, positional, flags);
    case 'block':
      return cmdBlock(ctx, positional, flags);
    case 'reap':
      return cmdReap(ctx, flags);
    default:
      throw new Error(`Unknown task subcommand "${sub}". Run \`harness task --help\`.`);
  }
}

function cmdAdd(ctx, cfg, positional, flags) {
  const id = positional[0] || flags.id;
  const title = flags.title || positional.slice(1).join(' ');
  const record = createTaskRecord({
    id,
    title,
    tier: flags.tier || 'T2',
    status: flags.status || 'todo',
    milestone: flags.milestone || 'M1',
    dependsOn: asList(flags.depends || flags['depends-on']),
    allowedFiles: asList(flags.files || flags['allowed-files']),
    outOfBounds: asList(flags['out-of-bounds'] || flags.oob),
    acceptanceTests: asList(flags.tests || flags['acceptance-tests']),
    invariants: Array.isArray(flags.invariant)
      ? flags.invariant
      : flags.invariant
        ? [String(flags.invariant)]
        : [],
    acceptanceCriteria: Array.isArray(flags.criteria)
      ? flags.criteria
      : flags.criteria
        ? [String(flags.criteria)]
        : [],
    checkCmds: Array.isArray(flags['check-cmd'])
      ? flags['check-cmd']
      : flags['check-cmd']
        ? [String(flags['check-cmd'])]
        : [],
    coMerge: asList(flags['co-merge']),
    diffBudget: flags['diff-budget'] !== undefined ? flags['diff-budget'] : null,
    highRiskApprovedBy: flags['approved-by'] || null,
  });

  const effectiveDoc = loadEffectiveTasksDoc(ctx.repoRoot);
  if (findTask(effectiveDoc, record.id)) {
    throw new Error(`Task "${record.id}" already exists.`);
  }

  const onBaseBranch = !ctx.branch || ctx.branch === cfg.baseBranch || ctx.branch === 'HEAD';
  if (flags.direct || onBaseBranch) {
    const baseDoc = loadTasksDoc(ctx.repoRoot);
    const nextDoc = JSON.parse(JSON.stringify(baseDoc));
    nextDoc.tasks.push(record);
    nextDoc.updated_at = formatUtcTimestamp();
    const check = validateAppendOnlyTransition(baseDoc, nextDoc);
    if (!check.ok) {
      throw new Error(`Append-only violation: ${check.violations.join('; ')}`);
    }
    writeJson(getTasksPath(ctx.repoRoot), nextDoc);
    if (flags.json) {
      console.log(JSON.stringify({ mode: 'direct', task: record }, null, 2));
    } else {
      console.log(`Added task ${record.id} (${record.tier}) directly to tasks.json.`);
    }
  } else {
    const emitted = emitTaskEvent(ctx.repoRoot, {
      type: 'add_task',
      task_id: record.id,
      task: record,
    });
    if (flags.json) {
      console.log(JSON.stringify({ mode: 'event', event: emitted.relPath, task: record }, null, 2));
    } else {
      console.log(`Emitted conflict-free add_task event for ${record.id} at ${emitted.relPath}.`);
    }
  }
  return 0;
}

function cmdList(ctx, flags) {
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  const claims = listClaims(ctx.gitCommonDir);
  const claimMap = new Map(claims.map((c) => [c.task_id, c]));

  let tasks = doc.tasks;
  if (flags.status) tasks = tasks.filter((t) => t.status === flags.status);
  if (flags.tier) tasks = tasks.filter((t) => t.tier === flags.tier);
  if (flags.milestone) tasks = tasks.filter((t) => t.milestone === flags.milestone);

  const enriched = tasks.map((t) => ({
    ...t,
    active_claim: claimMap.get(t.id) || null,
  }));

  if (flags.json) {
    console.log(JSON.stringify(enriched, null, 2));
    return 0;
  }

  if (enriched.length === 0) {
    console.log('(No matching tasks in queue.)');
    return 0;
  }

  for (const t of enriched) {
    const claimStr = t.active_claim
      ? ` [CLAIMED by ${t.active_claim.agent}/${t.active_claim.ide} family=${getModelFamily(t.active_claim.model)} on ${t.active_claim.branch}]`
      : '';
    const coMergeStr = Array.isArray(t.co_merge) && t.co_merge.length ? ` [co-merge: ${t.co_merge.join(',')}]` : '';
    console.log(`${t.id} | ${t.tier} | ${t.status.padEnd(12)} | ${t.milestone || '-'} | ${t.title}${claimStr}${coMergeStr}`);
  }
  return 0;
}

function cmdNext(ctx, cfg, flags) {
  const worktrees = listWorktrees(ctx.repoRoot);
  const events = readPendingEventsAcrossWorktrees(worktrees);
  const doc = loadEffectiveTasksDoc(ctx.repoRoot, { worktrees });
  const tier = flags.tier || 'T2';
  const ttl = flags.ttl !== undefined ? Number(flags.ttl) : cfg.leaseTtlMinutes;
  const shouldClaim = Boolean(flags.claim);
  const shouldCreateWorktree = Boolean(flags.worktree) && shouldClaim && tier !== 'T3';

  const res = selectNextTask(ctx.gitCommonDir, doc.tasks, {
    tier,
    status: flags.status || null,
    milestone: flags.milestone || null,
    claim: shouldClaim,
    agent: flags.agent || process.env.HARNESS_AGENT || 'agent',
    ide: flags.ide || process.env.HARNESS_IDE || 'cli',
    model: flags.model || process.env.HARNESS_MODEL || 'unknown',
    worktree: ctx.repoRoot,
    branch: ctx.branch,
    leaseTtlMinutes: ttl,
  });

  let createdWorktree = null;
  if (shouldCreateWorktree && res.task) {
    try {
      createdWorktree = addWorktree(ctx.repoRoot, {
        name: res.task.id,
        taskId: res.task.id,
        allowCrossFs: Boolean(flags['allow-cross-fs']),
      });
      res.claim =
        updateClaimTarget(ctx.gitCommonDir, res.task.id, {
          worktree: createdWorktree.worktreePath,
          branch: createdWorktree.branch,
        }) || res.claim;
    } catch (err) {
      unlockClaim(ctx.gitCommonDir, res.task.id, { force: true });
      throw err;
    }
  }

  let eventRel = null;
  if (shouldClaim && res.task && tier !== 'T3' && !flags['no-event'] && res.task.status !== 'in-progress') {
    const eventRoot = createdWorktree ? createdWorktree.worktreePath : ctx.repoRoot;
    const ev = emitTaskEvent(eventRoot, {
      type: 'status_change',
      task_id: res.task.id,
      status: 'in-progress',
      agent: res.claim.agent,
      ide: res.claim.ide,
      model: res.claim.model,
    });
    eventRel = ev.relPath;
  }

  const location = res.task
    ? findTaskPacketAndWorktree(res.task.id, {
        worktrees: createdWorktree ? [...worktrees, { path: createdWorktree.worktreePath }] : worktrees,
        claim: res.claim,
        events,
      })
    : null;

  const warnings = [];
  if (shouldClaim && res.task && tier === 'T2' && !createdWorktree && !ctx.isLinkedWorktree) {
    warnings.push(
      `Claimed ${res.task.id} on the main worktree (${ctx.repoRoot}). ` +
        `If you plan to work in a separate worktree, run \`harness task next --tier T2 --claim --worktree\` instead (or \`harness verify\` will reject cross-worktree execution).`,
    );
  }
  if (res.sameFamilyWarning) {
    warnings.push(
      `Cross-model-family advisory: only same-family task available (${res.task.id}: builder family="${res.builderFamily}", auditor family="${res.auditorFamily}"). ` +
        `Consider running Tier 3 with a different model family.`,
    );
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          tier,
          task: res.task,
          claim: res.claim,
          worktree: createdWorktree ? createdWorktree.worktreePath : location ? location.worktree : null,
          createdWorktree,
          packetPath: location ? location.packetPath : null,
          reapedCount: res.reaped.length,
          skipped: res.skipped,
          event: eventRel,
          warnings,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  for (const w of warnings) console.warn(`WARN: ${w}`);
  if (res.reaped.length > 0) {
    console.log(`Reaped ${res.reaped.length} expired lease(s): ${res.reaped.map((r) => r.task_id).join(', ')}`);
  }

  if (!res.task) {
    console.log(`No ready tasks available for tier ${tier}.`);
    if (res.skipped.length > 0) {
      console.log(
        `Skipped: ${res.skipped.map((s) => `${s.task_id} (${s.reason}: ${Array.isArray(s.details) ? s.details.join(',') : s.details})`).join('; ')}`,
      );
    }
    return 0;
  }

  if (shouldClaim) {
    const who = tier === 'T3' && res.claim.auditor ? res.claim.auditor : res.claim;
    console.log(`Picked and claimed ${res.task.id} (${tier}) — ${res.task.title}`);
    console.log(`Agent: ${who.agent}/${who.ide} (model=${who.model}) | Branch: ${who.branch} | Expires: ${who.expires_at}`);
    if (createdWorktree) {
      console.log(`Worktree created: ${createdWorktree.worktreePath} (PORT=${createdWorktree.slot.port})`);
      console.log(`Next: cd "${createdWorktree.worktreePath}"`);
    } else if (tier === 'T3' && location) {
      if (location.worktree) console.log(`Task worktree: ${location.worktree}`);
      if (location.packetPath) console.log(`Audit packet: ${location.packetPath}`);
    }
    if (eventRel) console.log(`Emitted status event: ${eventRel}`);
  } else {
    console.log(`Next ready task for ${tier}: ${res.task.id} — ${res.task.title}`);
    console.log(`Allowed files: ${(res.task.allowed_files || []).join(', ') || '(none)'}`);
    if (tier === 'T3' && location) {
      if (location.worktree) console.log(`Task worktree: ${location.worktree}`);
      if (location.packetPath) console.log(`Audit packet: ${location.packetPath}`);
    }
    console.log(
      `Run \`harness task next --tier ${tier} --claim${tier === 'T2' ? ' --worktree' : ''}\` or \`harness task claim ${res.task.id}\` to claim it.`,
    );
  }
  return 0;
}

function cmdShow(ctx, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('Usage: harness task show <task-id>');
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  const task = findTask(doc, id);
  if (!task) throw new Error(`Task "${id}" not found.`);
  const claim = getClaim(ctx.gitCommonDir, id);

  if (flags.json) {
    console.log(JSON.stringify({ task, claim }, null, 2));
    return 0;
  }

  console.log(`Task: ${task.id} — ${task.title}`);
  console.log(`Tier: ${task.tier} | Status: ${task.status} | Milestone: ${task.milestone || '-'}`);
  console.log(`Depends on: ${(task.depends_on || []).join(', ') || '(none)'}`);
  console.log(`Allowed files: ${(task.allowed_files || []).join(', ') || '(none)'}`);
  console.log(`Out-of-bounds: ${(task.out_of_bounds || []).join(', ') || '(none)'}`);
  console.log(`Acceptance tests: ${(task.acceptance_tests || []).join(', ') || '(none)'}`);
  if (task.check_cmds && task.check_cmds.length) {
    console.log(`Task check commands: ${task.check_cmds.join(' ; ')}`);
  }
  if (task.co_merge && task.co_merge.length) {
    console.log(`Co-merge with: ${task.co_merge.join(', ')}`);
  }
  if (task.invariants && task.invariants.length) {
    console.log('Invariants:');
    for (const inv of task.invariants) console.log(`  - ${inv}`);
  }
  if (task.acceptance_criteria && task.acceptance_criteria.length) {
    console.log('Acceptance Criteria:');
    for (const ac of task.acceptance_criteria) console.log(`  - ${ac}`);
  }
  if (claim) {
    console.log(
      `Active Claim: agent=${claim.agent} ide=${claim.ide} model=${claim.model} branch=${claim.branch} worktree=${claim.worktree} expires=${claim.expires_at} attempts=${claim.attempts}`,
    );
  } else {
    console.log('Active Claim: (none)');
  }
  return 0;
}

function cmdClaim(ctx, cfg, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('Usage: harness task claim <task-id> [--agent ...] [--ide ...] [--model ...]');
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  const task = findTask(doc, id);
  if (!task) throw new Error(`Task "${id}" not found in tasks.json.`);

  if (task.status === 'done') {
    throw new Error(`Task "${id}" is already "done".`);
  }

  // Enforce task dependency completion before claiming
  for (const depId of task.depends_on || []) {
    const dep = findTask(doc, depId);
    if (!dep || dep.status !== 'done') {
      throw new Error(
        `Cannot claim "${id}": dependency "${depId}" is "${dep ? dep.status : 'missing'}" (must be "done").`,
      );
    }
  }

  const requestedTier = flags.tier || task.tier || 'T2';
  const ttl = flags.ttl !== undefined ? Number(flags.ttl) : cfg.leaseTtlMinutes;

  const { claim, reaped } = acquireClaim(ctx.gitCommonDir, {
    taskId: id,
    agent: flags.agent || process.env.HARNESS_AGENT || 'agent',
    ide: flags.ide || process.env.HARNESS_IDE || 'cli',
    model: flags.model || process.env.HARNESS_MODEL || 'unknown',
    tier: requestedTier,
    worktree: ctx.repoRoot,
    branch: ctx.branch,
    allowedFiles: task.allowed_files || [],
    leaseTtlMinutes: ttl,
  });

  let eventRel = null;
  if (!flags['no-event'] && task.status !== 'in-progress') {
    const ev = emitTaskEvent(ctx.repoRoot, {
      type: 'status_change',
      task_id: id,
      status: 'in-progress',
      agent: claim.agent,
      ide: claim.ide,
      model: claim.model,
    });
    eventRel = ev.relPath;
  }

  if (flags.json) {
    console.log(JSON.stringify({ claim, reapedCount: reaped.length, event: eventRel }, null, 2));
  } else {
    if (requestedTier === 'T2' && !ctx.isLinkedWorktree) {
      console.warn(
        `WARN: Claimed ${id} on the main worktree (${ctx.repoRoot}). ` +
          `Prefer creating an isolated worktree first or using \`harness task next --tier T2 --claim --worktree\`.`,
      );
    }
    if (reaped.length > 0) {
      console.log(`Reaped ${reaped.length} expired lease(s): ${reaped.map((r) => r.task_id).join(', ')}`);
    }
    console.log(`Claimed ${id} (${claim.tier}) for ${claim.agent}/${claim.ide} (model=${claim.model}).`);
    console.log(`Worktree: ${claim.worktree} | Branch: ${claim.branch} | Lease expires: ${claim.expires_at}`);
    if (eventRel) console.log(`Emitted status event: ${eventRel}`);
  }
  return 0;
}

function cmdHeartbeat(ctx, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('Usage: harness task heartbeat <task-id> [--ttl <minutes>]');
  const ttl = flags.ttl !== undefined ? Number(flags.ttl) : null;
  const claim = heartbeatClaim(ctx.gitCommonDir, id, { leaseTtlMinutes: ttl });
  if (flags.json) {
    console.log(JSON.stringify(claim, null, 2));
  } else {
    console.log(`Renewed lease for ${id}. New expiry: ${claim.expires_at}`);
  }
  return 0;
}

function cmdUnlock(ctx, positional, flags) {
  const id = positional[0];
  if (!id) throw new Error('Usage: harness task unlock <task-id> [--force]');
  const res = unlockClaim(ctx.gitCommonDir, id, {
    force: Boolean(flags.force),
    worktree: ctx.repoRoot,
  });
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.unlocked) {
    console.log(`Unlocked claim for ${id}.`);
  } else {
    console.log(`No active claim found for ${id}.`);
  }
  return 0;
}

function cmdNote(ctx, positional, flags) {
  const id = positional[0];
  const message = flags.message || positional.slice(1).join(' ');
  if (!id || !message) {
    throw new Error('Usage: harness task note <task-id> --message "..." [--kind assumption|escalation|note]');
  }
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  if (!findTask(doc, id)) throw new Error(`Task "${id}" not found.`);

  const emitted = emitTaskEvent(ctx.repoRoot, {
    type: 'note',
    task_id: id,
    kind: flags.kind || 'assumption',
    author: flags.author || process.env.HARNESS_AGENT || 'agent',
    message,
  });

  if (flags.json) {
    console.log(JSON.stringify({ event: emitted.relPath, data: emitted.event }, null, 2));
  } else {
    console.log(`Recorded ${emitted.event.kind} note for ${id} at ${emitted.relPath}.`);
  }
  return 0;
}

function cmdBlock(ctx, positional, flags) {
  const id = positional[0];
  const reason = flags.reason || positional.slice(1).join(' ');
  if (!id || !reason) {
    throw new Error('Usage: harness task block <task-id> --reason "..." [--escalate T1]');
  }
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  if (!findTask(doc, id)) throw new Error(`Task "${id}" not found.`);

  const emitted = emitTaskEvent(ctx.repoRoot, {
    type: 'status_change',
    task_id: id,
    status: 'blocked',
    blocked_reason: reason,
    escalate_to: flags.escalate || 'T1',
    last_error_log: flags.log || null,
  });

  updateClaimStatus(ctx.gitCommonDir, id, 'blocked', {
    blocked_reason: reason,
    escalate_to: flags.escalate || 'T1',
    ...(flags.log ? { last_error_log: flags.log } : {}),
  });

  if (flags.json) {
    console.log(JSON.stringify({ event: emitted.relPath, data: emitted.event }, null, 2));
  } else {
    console.log(`Marked ${id} as blocked (escalate -> ${emitted.event.escalate_to}) at ${emitted.relPath}.`);
  }
  return 0;
}

function cmdReap(ctx, flags) {
  const reaped = reapStaleClaims(ctx.gitCommonDir);
  if (flags.json) {
    console.log(JSON.stringify({ reaped }, null, 2));
  } else if (reaped.length === 0) {
    console.log('No stale claims to reap.');
  } else {
    console.log(`Reaped ${reaped.length} stale claim(s): ${reaped.map((r) => r.task_id).join(', ')}`);
  }
  return 0;
}

function printTaskHelp() {
  console.log(`Usage: harness task <subcommand>

Subcommands:
  add <id> --title "..." [options]   Add a bounded task (append-only)
  list [--status ...] [--tier ...]   List tasks with live parallel claims
  next --tier <T1|T2|T3> [--claim] [--worktree]  Pick next ready unclaimed task (optional atomic claim/worktree)
  show <id>                          Show full task contract & claim details
  claim <id> [options]               Atomically claim task (blocks duplicates & file overlaps)
  heartbeat <id> [--ttl <min>]       Renew active claim lease
  unlock <id> [--force]              Release a claim
  note <id> --message "..."          Log an explicit assumption/escalation note
  block <id> --reason "..."          Mark task blocked and escalate to T1
  reap                               Reap expired claim leases`);
}
