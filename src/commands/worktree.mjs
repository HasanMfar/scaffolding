import { parseArgs } from '../lib/fs-utils.mjs';
import { addWorktree, listWorktreesWithMeta, removeWorktree } from '../lib/worktree.mjs';

const BOOLEAN_FLAGS = new Set(['json', 'force', 'allow-cross-fs']);

export function runWorktreeCommand(argv, { cwd = process.cwd() } = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(`Usage: harness worktree <add|list|remove>

Subcommands:
  add <name-or-task-id> [--branch <br>] [--base <ref>] [--dir <path>] [--allow-cross-fs]
  list [--json]
  remove <name-or-path> [--force]`);
    return 0;
  }

  const { positional, flags } = parseArgs(rest, { booleanFlags: BOOLEAN_FLAGS });

  if (sub === 'add') {
    const name = positional[0];
    const res = addWorktree(cwd, {
      name,
      branch: flags.branch || null,
      baseRef: flags.base || null,
      targetDir: flags.dir || flags.path || null,
      taskId: flags.task || name,
      allowCrossFs: Boolean(flags['allow-cross-fs']),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Created isolated worktree: ${res.worktreePath}`);
      console.log(`Branch: ${res.branch} | Slot: ${res.slot.slot} | PORT=${res.slot.port} (API_PORT=${res.slot.api_port}, DB_PORT=${res.slot.db_port})`);
      if (res.includes.copied.length > 0) {
        console.log(`Copied from .worktreeinclude: ${res.includes.copied.join(', ')}`);
      }
      console.log(`Next: cd "${res.worktreePath}" && harness task claim ${res.slot.task_id} --agent <agent> --ide <ide> --model <model>`);
    }
    return 0;
  }

  if (sub === 'list') {
    const items = listWorktreesWithMeta(cwd);
    if (flags.json) {
      console.log(JSON.stringify(items, null, 2));
      return 0;
    }
    for (const item of items) {
      const slotStr = item.slot !== null ? `slot=${item.slot} PORT=${item.port}` : 'slot=?';
      const claimsStr = item.activeClaims.length ? ` | claims: ${item.activeClaims.join(', ')}` : '';
      const mainTag = item.isMain ? ' [MAIN]' : '';
      console.log(`${item.branch.padEnd(22)} | ${slotStr.padEnd(18)} | ${item.path}${mainTag}${claimsStr}`);
    }
    return 0;
  }

  if (sub === 'remove' || sub === 'rm') {
    const target = positional[0];
    const res = removeWorktree(cwd, target, { force: Boolean(flags.force) });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Removed worktree ${res.removedPath} (branch ${res.branch || 'unknown'}) and freed its port slot.`);
    }
    return 0;
  }

  throw new Error(`Unknown worktree subcommand "${sub}". Use add, list, or remove.`);
}
