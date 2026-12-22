import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  ensureDir,
  formatUtcTimestamp,
  getModelFamily,
  matchesAnyGlob,
  normalizeNewlines,
  toPosixPath,
} from './fs-utils.mjs';

export { getModelFamily };
import {
  getFileAtRef,
  getRepoContext,
  inspectChanges,
  resolveCompareBase,
  runGit,
} from './git.mjs';
import { loadConfig } from './config.mjs';
import {
  emitTaskEvent,
  findTask,
  loadEffectiveTasksDoc,
  validateAppendOnlyTransition,
} from './tasks.mjs';
import {
  getClaim,
  recordVerifyFailureAttempt,
  resetAttempts,
  updateClaimStatus,
} from './claims.mjs';
import { syncRules } from './rules.mjs';
import {
  checkHighRiskPaths,
  runCommandList,
  scanFilesForSecrets,
} from './hooks.mjs';

const SKIPPED_TEST_RE =
  /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\s*\(|\bt\.(?:skip|todo)\s*\(|\bx(?:it|test|describe)\s*\(|@pytest\.mark\.skip\b|\b(?:it|test|describe|suite)\s*\([^)]*,\s*\{[^}]*\b(?:skip|todo)\s*:(?!\s*false\b)/;

export function renderVerificationPacket({
  task,
  ctx,
  claim,
  changes,
  diffBudget,
  commandResults,
  verifiedAt,
  highRiskMatched,
  approvedBy,
}) {
  const builderModel = claim ? claim.model : 'unknown';
  const builderFamily = getModelFamily(builderModel);
  const builderInfo = claim
    ? `agent=${claim.agent}, ide=${claim.ide}, model=${claim.model} (family=${builderFamily}), tier=${claim.tier}, worktree=${claim.worktree}`
    : 'No active claim recorded (unclaimed run)';

  const lines = [
    `# Tier 3 Skeptical Verification Packet — ${task.id}`,
    '',
    '> **Instructions for Fresh Tier 3 Verifier Session (Zero-Context / Cross-Model-Family)**',
    `> - Start a **fresh session** with NO prior builder chat history.`,
    `> - Builder used: \`${builderInfo}\`.`,
    builderFamily !== 'unknown'
      ? `> - **Recommended Auditor Model Family:** Choose a model family DIFFERENT from \`${builderFamily}\` to avoid correlated blind spots.`
      : `> - **Recommended Auditor Model Family:** Use an independent model family from the builder.`,
    '> - Audit ONLY the raw `git diff`, deterministic test logs, invariants, and acceptance criteria below.',
    '> - **Never trust builder self-summaries.** Do NOT invent new features or silently patch code; issue a `pass` or `fail` verdict.',
    '',
    '## 1. Task Contract & Bounds',
    `- **Task ID:** \`${task.id}\``,
    `- **Title:** ${task.title}`,
    `- **Required Tier:** \`${task.tier}\``,
    `- **Milestone:** \`${task.milestone || 'unassigned'}\``,
    `- **Branch:** \`${ctx.branch}\` (compare base: \`${changes.compareBase || 'unborn'}\`)`,
    `- **Verified At:** \`${verifiedAt}\``,
    `- **Diff Budget:** ${changes.totalChangedLines} / ${diffBudget} lines (+${changes.addedLines} / -${changes.deletedLines})`,
    `- **Allowed Files:** ${task.allowed_files.length ? task.allowed_files.map((f) => `\`${f}\``).join(', ') : '(none)'}`,
    `- **Out-of-Bounds:** ${task.out_of_bounds && task.out_of_bounds.length ? task.out_of_bounds.map((f) => `\`${f}\``).join(', ') : '(none)'}`,
    `- **High-Risk Paths Touched:** ${highRiskMatched.length ? `${highRiskMatched.map((f) => `\`${f}\``).join(', ')} (approved by: ${approvedBy || 'T1'})` : 'None'}`,
    '',
    '### Invariants',
    ...(task.invariants && task.invariants.length
      ? task.invariants.map((inv) => `- ${inv}`)
      : ['- (None explicitly listed — check PLAN.md and DECISIONS.md)']),
    '',
    '### Acceptance Criteria ("Done" Definition)',
    ...(task.acceptance_criteria && task.acceptance_criteria.length
      ? task.acceptance_criteria.map((c) => `- [ ] ${c}`)
      : ['- [ ] Changes satisfy task title and pass all deterministic tests with no bloat']),
    '',
    '### Locked Acceptance Tests',
    ...(task.acceptance_tests && task.acceptance_tests.length
      ? task.acceptance_tests.map((t) => `- \`${t}\``)
      : ['- (None specified)']),
    '',
    '## 2. Deterministic Checks Summary (Zero-Token Gate: PASSED)',
    '- Rule sync & `AGENTS.md` < 100 lines: **PASS**',
    '- `tasks.json` append/status-flip-only & conflict-free state: **PASS**',
    `- Allowed files & anti-bloat scope (${changes.allChanged.length} file(s)): **PASS**`,
    `- Diff budget (${changes.totalChangedLines} <= ${diffBudget} lines): **PASS**`,
    '- High-risk path gating: **PASS**',
    '- Secret scanner: **PASS**',
    '',
    '### Changed Files',
    ...(changes.allChanged.length
      ? changes.allChanged.map((f) => {
          const st = changes.perFileStats[f];
          return `- \`${f}\` (${st.status}, +${st.added}/-${st.deleted})`;
        })
      : ['- (No implementation files changed)']),
    '',
    '### Command Execution Logs',
    ...(commandResults.length === 0
      ? ['- (No check-done/check-fast commands configured in `.harness/config.json`)']
      : commandResults.flatMap((r) => [
          `#### \`${r.command}\` — exit ${r.exitCode} (${r.durationMs}ms)`,
          '```text',
          (r.stdout || '(no stdout)').slice(0, 12000),
          ...(r.stderr ? ['--- STDERR ---', r.stderr.slice(0, 6000)] : []),
          '```',
          '',
        ])),
    '## 3. Raw `git diff` (Ground Truth)',
    '```diff',
    (changes.diffText || '(empty diff)').slice(0, 60000),
    '```',
    '',
    '## 4. Tier 3 Audit Verdict Commands',
    'Inspect every acceptance criterion and invariant against the raw diff above, then record your verdict:',
    '',
    '**If PASS (ready to commit & merge):**',
    '```bash',
    `harness audit ${task.id} --verdict pass --model <your-model-name> --notes "Verified diff against all acceptance criteria." --gotchas "None"`,
    '```',
    '',
    '**If FAIL (return to Tier 2 or escalate to Tier 1):**',
    '```bash',
    `harness audit ${task.id} --verdict fail --escalate T2 --model <your-model-name> --notes "<exact failing invariant or diff issue>"`,
    '```',
    '',
  ];

  return lines.join('\n');
}

export function verifyTask(
  cwd,
  taskId,
  {
    baseRef = null,
    approvedBy = null,
    allowDirectState = false,
    skipCommands = false,
    noCircuitBreaker = false,
    reverify = false,
  } = {},
) {
  if (!taskId) {
    throw new Error('Task ID is required: `harness verify <task-id>`.');
  }

  const ctx = getRepoContext(cwd);
  const cfg = loadConfig(ctx.repoRoot);
  const doc = loadEffectiveTasksDoc(ctx.repoRoot);
  const task = findTask(doc, taskId);

  if (!task) {
    throw new Error(`Task "${taskId}" not found in tasks.json.`);
  }
  if (task.status === 'done' && !reverify) {
    throw new Error(`Task "${taskId}" is already marked "done". Pass --reverify to run verification again.`);
  }

  const claim = getClaim(ctx.gitCommonDir, taskId);
  if (claim && claim.worktree) {
    const claimWt = toPosixPath(claim.worktree);
    const curWt = toPosixPath(ctx.repoRoot);
    const sameWt = process.platform === 'win32'
      ? claimWt.toLowerCase() === curWt.toLowerCase()
      : claimWt === curWt;
    if (!sameWt) {
      throw new Error(
        `Task "${taskId}" is actively claimed in another worktree ("${claim.worktree}", agent="${claim.agent}", ide="${claim.ide}"). ` +
          `Run \`harness verify ${taskId}\` from that worktree, or unlock the claim first.`,
      );
    }
  }

  const failures = [];
  const warnings = [];
  const checkLogs = [];

  // 0. Check task dependencies are done
  for (const depId of task.depends_on || []) {
    const dep = findTask(doc, depId);
    if (!dep) {
      failures.push(`Dependency "${depId}" declared on ${taskId} does not exist in tasks.json.`);
    } else if (dep.status !== 'done') {
      failures.push(`Dependency "${depId}" is currently "${dep.status}" (must be "done" before verifying ${taskId}).`);
    }
  }

  // 1. Rule sync & AGENTS.md < 100 lines
  const ruleRes = syncRules(ctx.repoRoot, { checkOnly: true, config: cfg });
  if (!ruleRes.ok) {
    failures.push(...ruleRes.errors);
  }

  // 2. Inspect changes against compare base
  const compareBase = resolveCompareBase(ctx.repoRoot, { baseRef, baseBranch: cfg.baseBranch });
  const artifactGlobs = cfg.harnessArtifactGlobs || [];
  const rawAllChanges = inspectChanges(ctx.repoRoot, {
    compareBase,
    ignorePatterns: [],
  });

  // Check tasks.json append/status-flip-only integrity if touched
  if (rawAllChanges.allChanged.includes('tasks.json') && compareBase) {
    const prevRaw = getFileAtRef(ctx.repoRoot, compareBase, 'tasks.json');
    if (prevRaw) {
      try {
        const beforeDoc = JSON.parse(prevRaw);
        const afterDoc = JSON.parse(fs.readFileSync(path.join(ctx.repoRoot, 'tasks.json'), 'utf8'));
        const appendRes = validateAppendOnlyTransition(beforeDoc, afterDoc);
        if (!appendRes.ok) {
          failures.push(`tasks.json append/status-flip-only violation:\n  - ${appendRes.violations.join('\n  - ')}`);
        }
      } catch (err) {
        failures.push(`tasks.json could not be parsed: ${err.message}`);
      }
    }
  }

  // Enforce conflict-free branch updates on feature branches (no direct edits to tasks.json / HISTORY.md)
  const onFeatureBranch = ctx.branch && ctx.branch !== cfg.baseBranch && ctx.branch !== 'HEAD';
  if (onFeatureBranch && !cfg.allowDirectStateEditsOnFeatureBranch && !allowDirectState) {
    const forbiddenDirect = ['tasks.json', 'HISTORY.md'].filter((f) => rawAllChanges.allChanged.includes(f));
    if (forbiddenDirect.length > 0) {
      failures.push(
        `Direct edit to ${forbiddenDirect.join(', ')} on feature branch "${ctx.branch}" is forbidden in parallel 3A mode ` +
          `to avoid merge conflicts. Revert those files and emit conflict-free updates via \`harness\` CLI events (.harness/events/ and .harness/history/), ` +
          `then fold on "${cfg.baseBranch}" with \`harness sync-state\`.`,
      );
    }
  }

  // Implementation changes (excluding harness artifacts)
  const changes = inspectChanges(ctx.repoRoot, {
    compareBase,
    ignorePatterns: [(p) => matchesAnyGlob(p, artifactGlobs)],
  });

  // 3. Allowed files, out-of-bounds, and anti-bloat checks
  const allowedFiles = (task.allowed_files || []).map(toPosixPath).filter(Boolean);
  const outOfBounds = (task.out_of_bounds || []).map(toPosixPath).filter(Boolean);

  if (allowedFiles.length === 0 && task.tier !== 'T1') {
    failures.push(
      `Task "${taskId}" (tier ${task.tier}) has an empty allowed_files list. ` +
        `Every task must be bounded with explicit target files by Tier 1 before verification.`,
    );
  }

  const outOfBoundsHits = changes.allChanged.filter((f) => matchesAnyGlob(f, outOfBounds));
  if (outOfBoundsHits.length > 0) {
    failures.push(
      `Out-of-bounds directory/file touched: ${outOfBoundsHits.join(', ')}. ` +
        `Revert these changes or escalate to Tier 1 to revise task scope.`,
    );
  }

  if (allowedFiles.length > 0) {
    const unlistedFiles = changes.allChanged.filter((f) => !matchesAnyGlob(f, allowedFiles));
    if (unlistedFiles.length > 0) {
      failures.push(
        `Anti-bloat / scope violation: touched file(s) outside allowed_files: ${unlistedFiles.join(', ')}. ` +
          `Allowed: [${allowedFiles.join(', ')}]. Unrequested helper files, wrapper classes, or legacy shims are forbidden; escalate to Tier 1 if scope must expand.`,
      );
    }
  }

  // 4. High-risk path gating
  const highRiskMatched = checkHighRiskPaths(changes.allChanged, cfg);
  const effectiveApprover = approvedBy || task.high_risk_approved_by || (task.tier === 'T1' ? 'T1' : null);
  if (highRiskMatched.length > 0 && !effectiveApprover) {
    failures.push(
      `High-risk path gating blocked "${taskId}" (tier ${task.tier}): touched sensitive path(s): ${highRiskMatched.join(', ')}. ` +
        `High-risk areas (auth, migrations, crypto, prod config) require Tier 1 or explicit human sign-off ` +
        `(pass --approved-by T1 or --approved-by human:<name>, or set high_risk_approved_by on the task).`,
    );
  }

  // 5. Diff budget check (~150 lines default)
  const diffBudget = Number.isFinite(task.diff_budget) && task.diff_budget > 0 ? task.diff_budget : cfg.diffBudgetLines;
  if (changes.totalChangedLines > diffBudget) {
    failures.push(
      `Diff budget exceeded: ${changes.totalChangedLines} changed lines (+${changes.addedLines}/-${changes.deletedLines}) > limit of ${diffBudget} lines. ` +
        `Escalate to Tier 1 to split "${taskId}" into smaller atomic tasks or trim bloat.`,
    );
  }

  // 6. Secret scan on non-deleted changed files
  const presentChanged = changes.allChanged.filter((f) => !changes.deletedFiles.includes(f));
  const secretFindings = scanFilesForSecrets(ctx.repoRoot, presentChanged);
  if (secretFindings.length > 0) {
    failures.push(
      `Secret scan failed (${secretFindings.length} finding(s)): ` +
        secretFindings.map((f) => `${f.file}${f.line ? `:${f.line}` : ''} [${f.rule}] (${f.sample})`).join('; '),
    );
  }

  // 7. Test-first / Invariant-first acceptance test verification
  for (const rawTestPath of task.acceptance_tests || []) {
    const relTest = toPosixPath(rawTestPath);
    const absTest = path.join(ctx.repoRoot, relTest);
    if (!fs.existsSync(absTest)) {
      failures.push(
        `Locked acceptance test missing: "${relTest}". Test-first handoff requires acceptance tests to exist and pass.`,
      );
      continue;
    }
    const testContent = normalizeNewlines(fs.readFileSync(absTest, 'utf8'));
    if (SKIPPED_TEST_RE.test(testContent)) {
      failures.push(
        `Locked acceptance test "${relTest}" contains a skipped test or weakened modifier (.skip / .only / .todo / { skip: true } / xit / pytest.mark.skip). ` +
          `Weakening or skipping tests to pass verification is forbidden.`,
      );
    }
  }

  // 8. Run per-task custom checks (--check-cmd) first, then global check-done (falling back to check-fast)
  const taskCheckCmds = Array.isArray(task.check_cmds) ? task.check_cmds.filter(Boolean) : [];
  let commandResults = [];
  if (!skipCommands && taskCheckCmds.length > 0) {
    const taskCmdRun = runCommandList(taskCheckCmds, { cwd: ctx.repoRoot, label: 'task-check' });
    commandResults.push(...taskCmdRun.results);
    for (const r of taskCmdRun.results) {
      checkLogs.push(
        `=== TASK CHECK: ${r.command} (exit=${r.exitCode}, ${r.durationMs}ms) ===\n` +
          `${r.stdout || '(no stdout)'}\n` +
          (r.stderr ? `--- STDERR ---\n${r.stderr}\n` : ''),
      );
      if (!r.ok) {
        failures.push(`Task-specific check failed (--check-cmd): \`${r.command}\` exited with code ${r.exitCode}.`);
      }
    }
  }

  const commandsToRun = skipCommands
    ? []
    : cfg.commands.checkDone && cfg.commands.checkDone.length > 0
      ? cfg.commands.checkDone
      : cfg.commands.checkFast || [];

  if (commandsToRun.length > 0) {
    const cmdRun = runCommandList(commandsToRun, { cwd: ctx.repoRoot, label: 'check-done' });
    commandResults.push(...cmdRun.results);
    for (const r of cmdRun.results) {
      checkLogs.push(
        `=== COMMAND: ${r.command} (exit=${r.exitCode}, ${r.durationMs}ms) ===\n` +
          `${r.stdout || '(no stdout)'}\n` +
          (r.stderr ? `--- STDERR ---\n${r.stderr}\n` : ''),
      );
      if (!r.ok) {
        failures.push(`Deterministic check failed: \`${r.command}\` exited with code ${r.exitCode}.`);
      }
    }
  }

  // 9. Handle FAILURE + Retry Loop Circuit Breaker
  if (failures.length > 0) {
    const logsDir = path.join(ctx.repoRoot, '.harness', 'logs');
    ensureDir(logsDir);

    const safeTaskId = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const attemptState = recordVerifyFailureAttempt(ctx.gitCommonDir, taskId, {
      makeErrorLogPath: (n) => toPosixPath(path.relative(ctx.repoRoot, path.join(logsDir, `${safeTaskId}-attempt-${n}.log`))),
    });
    const attemptNum = attemptState.attempts;
    const logFilename = `${safeTaskId}-attempt-${attemptNum}.log`;
    const logAbsPath = path.join(logsDir, logFilename);
    const logRelPath = toPosixPath(path.relative(ctx.repoRoot, logAbsPath));

    const rawLogBody = [
      `HARNESS VERIFY FAILURE LOG`,
      `Task: ${taskId} (${task.title})`,
      `Attempt: ${attemptNum} / ${cfg.maxRetries}`,
      `Timestamp: ${formatUtcTimestamp()}`,
      `Branch: ${ctx.branch}`,
      `Changed Files (${changes.allChanged.length}): ${changes.allChanged.join(', ') || '(none)'}`,
      `Diff Lines: ${changes.totalChangedLines} (+${changes.addedLines}/-${changes.deletedLines})`,
      '',
      '=== FAILURES ===',
      ...failures.map((f, idx) => `${idx + 1}. ${f}`),
      '',
      '=== RAW COMMAND OUTPUT ===',
      ...(checkLogs.length ? checkLogs : ['(No command output)']),
      '',
    ].join('\n');

    atomicWriteFile(logAbsPath, rawLogBody);

    let circuitBreakerTriggered = false;
    let stashRef = null;
    let blockedEvent = null;

    if (!noCircuitBreaker && attemptNum >= cfg.maxRetries) {
      circuitBreakerTriggered = true;

      // Auto-stash/revert dirty implementation files explicitly by path, excluding conflict-free harness artifacts
      // so `git stash pop` later restores work cleanly without colliding on .harness/events/ or .harness/logs/.
      const statusRes = runGit(['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], {
        cwd: ctx.repoRoot,
        allowFailure: true,
      });
      if (statusRes.ok && statusRes.stdout.trim().length > 0) {
        const filesToStash = [];
        for (const rawLine of statusRes.stdout.split('\n')) {
          if (!rawLine.trim()) continue;
          const pathPart = rawLine.slice(3).trim();
          const paths = pathPart.includes(' -> ') ? pathPart.split(' -> ') : [pathPart];
          for (const p of paths) {
            const clean = toPosixPath(p.replace(/^"|"$/g, ''));
            if (clean && !matchesAnyGlob(clean, artifactGlobs)) {
              filesToStash.push(clean);
            }
          }
        }
        const uniqueFiles = Array.from(new Set(filesToStash));
        if (uniqueFiles.length > 0) {
          const stashMsg = `harness-circuit-breaker:${taskId}:attempt-${attemptNum}`;
          const stashRes = runGit(['stash', 'push', '-u', '-m', stashMsg, '--', ...uniqueFiles], {
            cwd: ctx.repoRoot,
            allowFailure: true,
          });
          if (stashRes.ok && !/No local changes to save/i.test(stashRes.stdout)) {
            const topStash = runGit(['rev-parse', '--short', 'stash@{0}'], { cwd: ctx.repoRoot, allowFailure: true });
            stashRef = topStash.ok ? `stash@{0} (${topStash.stdout.trim()})` : 'stash@{0}';
          }
        }
      }

      ensureDir(logsDir);
      atomicWriteFile(logAbsPath, rawLogBody);

      // Emit conflict-free blocked event with raw log reference for Tier 1 escalation
      blockedEvent = emitTaskEvent(ctx.repoRoot, {
        type: 'status_change',
        task_id: taskId,
        status: 'blocked',
        escalate_to: 'T1',
        blocked_reason: `Circuit breaker tripped after ${attemptNum}/${cfg.maxRetries} failed verification attempts: ${failures[0]}`,
        last_error_log: logRelPath,
        stash_ref: stashRef,
        failures,
      });

      updateClaimStatus(ctx.gitCommonDir, taskId, 'blocked', {
        last_error_log: logRelPath,
        stash_ref: stashRef,
      });
    }

    return {
      ok: false,
      taskId,
      attempts: attemptNum,
      maxRetries: cfg.maxRetries,
      circuitBreakerTriggered,
      stashRef,
      errorLogPath: logRelPath,
      blockedEvent: blockedEvent ? blockedEvent.relPath : null,
      failures,
      warnings,
      changes,
    };
  }

  // 10. GREEN GATE -> Emit needs-review event + generate Tier 3 Verification Packet
  const verifiedAt = formatUtcTimestamp();
  resetAttempts(ctx.gitCommonDir, taskId);

  const reviewEvent = emitTaskEvent(ctx.repoRoot, {
    type: 'status_change',
    task_id: taskId,
    status: 'needs-review',
    verified_at: verifiedAt,
    diff_lines: changes.totalChangedLines,
    changed_files: changes.allChanged,
    builder_agent: claim ? claim.agent : 'unknown',
    builder_ide: claim ? claim.ide : 'unknown',
    builder_model: claim ? claim.model : 'unknown',
    ...(effectiveApprover && highRiskMatched.length > 0 ? { high_risk_approved_by: effectiveApprover } : {}),
  });

  updateClaimStatus(ctx.gitCommonDir, taskId, 'needs-review', {
    verified_at: verifiedAt,
  });

  const packetsDir = path.join(ctx.repoRoot, '.harness', 'packets');
  ensureDir(packetsDir);
  const packetFile = `${taskId.replace(/[^a-zA-Z0-9_-]/g, '_')}.md`;
  const packetAbsPath = path.join(packetsDir, packetFile);
  const packetRelPath = toPosixPath(path.relative(ctx.repoRoot, packetAbsPath));

  const packetContent = renderVerificationPacket({
    task,
    ctx,
    claim,
    changes,
    diffBudget,
    commandResults,
    verifiedAt,
    highRiskMatched,
    approvedBy: effectiveApprover,
  });
  atomicWriteFile(packetAbsPath, packetContent);

  return {
    ok: true,
    taskId,
    status: 'needs-review',
    reviewEvent: reviewEvent.relPath,
    packetPath: packetRelPath,
    packetAbsPath,
    diffLines: changes.totalChangedLines,
    diffBudget,
    changedFiles: changes.allChanged,
    commandResults,
    warnings,
    recommendedDifferentFamilyFrom: claim ? getModelFamily(claim.model) : null,
  };
}
