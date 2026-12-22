#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { asList, parseArgs } from '../src/lib/fs-utils.mjs';
import { getRepoContext, isGitRepo } from '../src/lib/git.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { initRepo } from '../src/lib/init.mjs';
import { syncRules } from '../src/lib/rules.mjs';
import { syncState } from '../src/lib/tasks.mjs';
import { verifyTask } from '../src/lib/verify.mjs';
import { runCommandList } from '../src/lib/hooks.mjs';
import { installGlobalSkill, promoteRepoSkill } from '../src/lib/skills.mjs';
import { runTaskCommand } from '../src/commands/task.mjs';
import { runWorktreeCommand } from '../src/commands/worktree.mjs';
import { runAuditCommand } from '../src/commands/audit.mjs';
import { runHooksCommand } from '../src/commands/hooks.mjs';
import { runStatusCommand } from '../src/commands/status.mjs';

const VERSION = '1.5.0';

const COMMAND_USAGE = {
  init: 'harness init [--name <name>] [--base-branch <branch>] [--force] [--skip-hooks] [--json]',
  status: 'harness status [--json]',
  'sync-rules': 'harness sync-rules [--check] [--json]',
  'sync-state': 'harness sync-state [--archive <milestone>] [--keep-fragments] [--json]',
  'check-fast': 'harness check-fast',
  'check-done': 'harness check-done',
  verify:
    'harness verify <task-id> [--base <ref>] [--approved-by T1|human:<name>] [--skip-commands] [--no-circuit-breaker] [--reverify] [--json]',
  audit:
    'harness audit <task-id> --verdict pass|fail --model <auditor-model> [--notes "..."] [--gotchas "..."] [--escalate T1|T2] [--approved-by human:<name>] [--json]',
  'promote-skill':
    'harness promote-skill <slug> [--title "..."] [--mistake "..."] [--root-cause "..."] [--rule "..."] [--step "..."] [--json]',
};

function printMainHelp() {
  console.log(`harness v${VERSION} — Multi-Agent Coding Harness (Zero-Dependency, Windows-Native)

Usage: harness <command> [options]

Core Workflow Commands:
  init [--name <name>] [--force] [--skip-hooks]     Scaffold harness files, synced IDE rules, and Git hooks
  status [--json]                                   Show queue counts, active parallel claims, worktrees, rule sync
  sync-rules [--check] [--json]                     Sync AGENTS.md (<100 lines) to CLAUDE/Cursor/Windsurf/Copilot/Gemini
  sync-state [--archive <milestone>] [--json]       Fold .harness/events & history into tasks.json & HISTORY.md

Parallel Tasks & Worktrees:
  task <add|list|next|show|claim|heartbeat|unlock|note|block|reap>
  worktree <add|list|remove|prune>                  Manage isolated worktrees (.worktreeinclude, port slots, WSL guard, prune)

Verification Gate & Cost-Tiered Validation:
  check-fast                                        Run fast inner-loop checks from .harness/config.json
  check-done                                        Run full deterministic validation suite
  verify <task-id> [options]                        Single CLI gate -> needs-review + Tier 3 packet (or circuit breaker)
  audit <task-id> --verdict pass|fail --model <m>   Record skeptical Tier 3 audit verdict & history fragment

Hooks & Skills:
  hooks <install|run-pre-commit|check-secrets|check-protected>
  promote-skill <slug> [--mistake ...] [--rule ...] Promote repeat agent mistake into .agents/skills/<slug>/SKILL.md
  install-skill [--target <dir>] [--dry-run]        Install global scaffolding skill to ~/.agents & ~/.gemini

Run \`harness <command> --help\` for subcommand details.`);
}

export function runCli(argv, { cwd = process.cwd() } = {}) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printMainHelp();
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(VERSION);
    return 0;
  }
  if (COMMAND_USAGE[cmd] && (rest.includes('--help') || rest.includes('-h'))) {
    console.log(`Usage: ${COMMAND_USAGE[cmd]}`);
    return 0;
  }

  switch (cmd) {
    case 'init': {
      const { flags } = parseArgs(rest, { booleanFlags: new Set(['force', 'skip-hooks', 'json']) });
      const res = initRepo(cwd, {
        projectName: flags.name || null,
        baseBranch: flags['base-branch'] || null,
        force: Boolean(flags.force),
        skipHooks: Boolean(flags['skip-hooks']),
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Initialized Multi-Agent Coding Harness in ${res.repoRoot}`);
        if (res.created.length) console.log(`Created/updated: ${res.created.join(', ')}`);
        if (res.skipped.length) console.log(`Preserved existing: ${res.skipped.join(', ')}`);
        console.log(
          `Synced IDE rules (AGENTS.md ${res.ruleSync.lineCount}/${res.ruleSync.maxLines} lines): ` +
            `${[...res.ruleSync.updated, ...res.ruleSync.unchanged].join(', ')}`,
        );
        if (res.hooksInstalled) {
          console.log(`Installed Git hooks at ${res.hooksInstalled.preCommitPath}`);
        }
      }
      return 0;
    }

    case 'sync-rules': {
      const { flags } = parseArgs(rest, { booleanFlags: new Set(['check', 'json']) });
      const repoRoot = isGitRepo(cwd) ? getRepoContext(cwd).repoRoot : path.resolve(cwd);
      const res = syncRules(repoRoot, { checkOnly: Boolean(flags.check) });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        if (flags.check) {
          console.log(
            `Rule sync OK: AGENTS.md (${res.lineCount}/${res.maxLines} lines) matches all ${res.unchanged.length} IDE targets.`,
          );
        } else {
          console.log(
            `Synced rules from AGENTS.md (${res.lineCount}/${res.maxLines} lines). ` +
              `Updated: ${res.updated.length ? res.updated.join(', ') : 'none'} | Unchanged: ${res.unchanged.length}`,
          );
        }
      } else {
        for (const e of res.errors) console.error(`ERROR: ${e}`);
      }
      return res.ok ? 0 : 1;
    }

    case 'sync-state': {
      const { flags } = parseArgs(rest, { booleanFlags: new Set(['keep-fragments', 'json']) });
      const ctx = getRepoContext(cwd);
      const res = syncState(ctx.repoRoot, {
        keepFragments: Boolean(flags['keep-fragments']),
        archiveMilestone: flags.archive || null,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `State synced: applied ${res.appliedEvents.length} event(s), folded ${res.foldedHistory.length} history fragment(s).`,
        );
        if (res.skippedEvents.length > 0) {
          console.log(`Skipped ${res.skippedEvents.length} event(s):`);
          for (const s of res.skippedEvents) console.log(`  - ${s.filename}: ${s.reason}`);
        }
        if (res.archiveResult) {
          if (res.archiveResult.archivedCount > 0) {
            console.log(
              `Archived ${res.archiveResult.archivedCount} HISTORY.md entries for milestone "${res.archiveResult.milestone}" -> ${res.archiveResult.archivePath}`,
            );
          } else {
            console.log(`No HISTORY.md entries found to archive for milestone "${res.archiveResult.milestone}".`);
          }
        }
      }
      return 0;
    }

    case 'status':
      return runStatusCommand(rest, { cwd });

    case 'task':
      return runTaskCommand(rest, { cwd });

    case 'worktree':
      return runWorktreeCommand(rest, { cwd });

    case 'check-fast':
    case 'check-done': {
      const { flags } = parseArgs(rest, { booleanFlags: new Set(['json']) });
      const repoRoot = isGitRepo(cwd) ? getRepoContext(cwd).repoRoot : path.resolve(cwd);
      const cfg = loadConfig(repoRoot);
      const key = cmd === 'check-fast' ? 'checkFast' : 'checkDone';
      const commands = (cfg.commands && cfg.commands[key]) || [];
      if (commands.length === 0) {
        if (flags.json) {
          console.log(JSON.stringify({ ok: true, label: cmd, results: [], note: 'No commands configured.' }, null, 2));
        } else {
          console.log(`No ${cmd} commands configured in .harness/config.json (commands.${key}).`);
        }
        return 0;
      }
      const runRes = runCommandList(commands, { cwd: repoRoot, label: cmd });
      if (flags.json) {
        console.log(JSON.stringify(runRes, null, 2));
      } else {
        for (const r of runRes.results) {
          console.log(`[${r.ok ? 'PASS' : 'FAIL'}] ${r.command} (${r.durationMs}ms, exit=${r.exitCode})`);
          if (r.stdout) console.log(r.stdout);
          if (r.stderr) console.error(r.stderr);
        }
      }
      return runRes.ok ? 0 : 1;
    }

    case 'verify': {
      const { positional, flags } = parseArgs(rest, {
        booleanFlags: new Set(['json', 'allow-direct-state', 'skip-commands', 'no-circuit-breaker', 'reverify']),
      });
      const taskId = positional[0];
      const res = verifyTask(cwd, taskId, {
        baseRef: flags.base || null,
        approvedBy: flags['approved-by'] || null,
        allowDirectState: Boolean(flags['allow-direct-state']),
        skipCommands: Boolean(flags['skip-commands']),
        noCircuitBreaker: Boolean(flags['no-circuit-breaker']),
        reverify: Boolean(flags.reverify),
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`VERIFY PASSED for ${res.taskId} -> status="needs-review"`);
        console.log(`Diff: ${res.diffLines}/${res.diffBudget} lines across ${res.changedFiles.length} file(s)`);
        console.log(`Status event: ${res.reviewEvent}`);
        console.log(`Tier 3 Verification Packet: ${res.packetPath}`);
        if (res.recommendedDifferentFamilyFrom && res.recommendedDifferentFamilyFrom !== 'unknown') {
          console.log(
            `Tier 3 Handoff: Open a FRESH session using a model family DIFFERENT from "${res.recommendedDifferentFamilyFrom}" and feed it ${res.packetPath}.`,
          );
        }
        console.log(`STOP: Tier 2 complete for ${res.taskId}. Do NOT run \`harness audit\` or pick another task in this session.`);
      } else {
        console.error(`VERIFY FAILED for ${res.taskId} (attempt ${res.attempts}/${res.maxRetries})`);
        for (const f of res.failures) console.error(`  - ${f}`);
        console.error(`Raw failure log saved to: ${res.errorLogPath}`);
        if (res.circuitBreakerTriggered) {
          console.error('');
          console.error(`!!! CIRCUIT BREAKER TRIGGERED (${res.attempts}/${res.maxRetries} attempts) !!!`);
          console.error(`Working tree auto-stashed/reverted: ${res.stashRef || '(no dirty working tree files)'}`);
          console.error(`Task marked "blocked" for Tier 1 escalation: ${res.blockedEvent}`);
          console.error(`Action: Stop retrying in Tier 2. Start a fresh Tier 1 session with ${res.errorLogPath} to revise the plan.`);
        }
      }
      return res.ok ? 0 : 1;
    }

    case 'audit':
      return runAuditCommand(rest, { cwd });

    case 'hooks':
      return runHooksCommand(rest, { cwd });

    case 'promote-skill': {
      const { positional, flags } = parseArgs(rest, { booleanFlags: new Set(['json']) });
      const name = positional[0] || flags.name;
      if (!name) {
        throw new Error('Usage: harness promote-skill <slug> [--title "..."] [--mistake "..."] [--root-cause "..."] [--rule "..."] [--step "..."]');
      }
      const repoRoot = isGitRepo(cwd) ? getRepoContext(cwd).repoRoot : path.resolve(cwd);
      const steps = Array.isArray(flags.step)
        ? flags.step
        : flags.step
          ? [String(flags.step)]
          : asList(flags.steps);
      const res = promoteRepoSkill(repoRoot, {
        name,
        title: flags.title || null,
        description: flags.description || null,
        mistake: flags.mistake || '',
        rootCause: flags['root-cause'] || '',
        rule: flags.rule || '',
        steps,
        verification: flags.verification || '',
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Promoted recurring mistake into repo skill: ${res.relPath}`);
      }
      return 0;
    }

    case 'install-skill': {
      const { flags } = parseArgs(rest, { booleanFlags: new Set(['dry-run', 'json', 'help', 'h']) });
      if (flags.help || flags.h) {
        console.log(`Usage: harness install-skill [--target <dir>] [--dry-run] [--json]

Install the bundled global \`scaffolding\` skill as regular files (no symlinks).
Default targets:
  - ~/.agents/skills/scaffolding
  - ~/.gemini/config/skills/scaffolding`);
        return 0;
      }
      if (flags.target === true || flags.targets === true) {
        throw new Error('Option --target requires a directory path.');
      }
      const customTargets = asList(flags.target || flags.targets);
      const res = installGlobalSkill({
        ...(customTargets.length ? { targets: customTargets } : {}),
        dryRun: Boolean(flags['dry-run']),
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const prefix = res.dryRun ? '[DRY RUN] Would install' : 'Installed';
        console.log(`${prefix} scaffolding skill from ${res.sourceDir} to:`);
        for (const t of res.targets) console.log(`  - ${t}`);
      }
      return 0;
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run \`harness --help\`.`);
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const entryReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryReal.toLowerCase() === selfReal.toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exitCode = code;
  } catch (err) {
    console.error(`Error: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
