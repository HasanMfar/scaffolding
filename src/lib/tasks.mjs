import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  atomicWriteFile,
  ensureDir,
  formatFileTimestamp,
  formatUtcTimestamp,
  normalizeNewlines,
  readJson,
  toPosixPath,
  writeJson,
} from './fs-utils.mjs';

export const VALID_TIERS = ['T1', 'T2', 'T3'];
export const VALID_STATUSES = ['todo', 'in-progress', 'blocked', 'needs-review', 'done'];

let eventSeqCounter = 0;

function eventTypePriority(type) {
  if (type === 'add_task') return 0;
  if (type === 'note') return 1;
  if (type === 'status_change') return 2;
  return 3;
}

function sortEventItems(events) {
  return [...events].sort((a, b) => {
    const ta = String((a.data && a.data.timestamp) || '');
    const tb = String((b.data && b.data.timestamp) || '');
    if (ta !== tb) return ta.localeCompare(tb);
    const pa = eventTypePriority(a.data && a.data.type);
    const pb = eventTypePriority(b.data && b.data.type);
    if (pa !== pb) return pa - pb;
    const sa = typeof (a.data && a.data.seq) === 'number' ? a.data.seq : Number.MAX_SAFE_INTEGER;
    const sb = typeof (b.data && b.data.seq) === 'number' ? b.data.seq : Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return String(a.filename || '').localeCompare(String(b.filename || ''));
  });
}

export function getTasksPath(repoRoot) {
  return path.join(repoRoot, 'tasks.json');
}

export function getHistoryPath(repoRoot) {
  return path.join(repoRoot, 'HISTORY.md');
}

export function getEventsDir(repoRoot) {
  return path.join(repoRoot, '.harness', 'events');
}

export function getHistoryFragmentsDir(repoRoot) {
  return path.join(repoRoot, '.harness', 'history');
}

export function createEmptyTasksDoc() {
  return {
    version: 1,
    updated_at: formatUtcTimestamp(),
    tasks: [],
  };
}

export function loadTasksDoc(repoRoot) {
  const filePath = getTasksPath(repoRoot);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing tasks.json at ${filePath}. Run \`harness init\` first.`);
  }
  const doc = readJson(filePath);
  validateTasksSchema(doc);
  return doc;
}

export function validateTasksSchema(doc) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.tasks)) {
    throw new Error('Invalid tasks.json: expected an object with a "tasks" array.');
  }
  const seen = new Set();
  for (const t of doc.tasks) {
    if (!t || typeof t !== 'object') {
      throw new Error('Invalid tasks.json: every task entry must be an object.');
    }
    if (!t.id || typeof t.id !== 'string') {
      throw new Error('Invalid tasks.json: every task must have a string "id".');
    }
    if (seen.has(t.id)) {
      throw new Error(`Invalid tasks.json: duplicate task id "${t.id}".`);
    }
    seen.add(t.id);
    if (!VALID_TIERS.includes(t.tier)) {
      throw new Error(`Invalid tasks.json: task "${t.id}" has invalid tier "${t.tier}" (expected T1, T2, or T3).`);
    }
    if (!VALID_STATUSES.includes(t.status)) {
      throw new Error(
        `Invalid tasks.json: task "${t.id}" has invalid status "${t.status}" (expected ${VALID_STATUSES.join(', ')}).`,
      );
    }
    if (!Array.isArray(t.allowed_files)) {
      throw new Error(`Invalid tasks.json: task "${t.id}" must declare an "allowed_files" array.`);
    }
  }
  return true;
}

/**
 * Enforces append/status-flip-only on tasks.json:
 * - No existing task may be deleted.
 * - No existing task may be reordered.
 * - New tasks may only be appended to the end with unique IDs.
 * - Immutable identity fields (id, created_at) may not be altered.
 */
export function validateAppendOnlyTransition(beforeDoc, afterDoc) {
  const violations = [];
  try {
    validateTasksSchema(afterDoc);
  } catch (err) {
    return { ok: false, violations: [err.message] };
  }

  if (!beforeDoc || !Array.isArray(beforeDoc.tasks)) {
    return { ok: true, violations: [] };
  }

  const prev = beforeDoc.tasks;
  const next = afterDoc.tasks;

  if (next.length < prev.length) {
    violations.push(
      `tasks.json shrank from ${prev.length} to ${next.length} entries. Deleting tasks is forbidden (append/status-flip-only).`,
    );
  }

  const checkLen = Math.min(prev.length, next.length);
  for (let i = 0; i < checkLen; i += 1) {
    const oldTask = prev[i];
    const newTask = next[i];
    if (oldTask.id !== newTask.id) {
      violations.push(
        `tasks.json entry at index ${i} changed ID from "${oldTask.id}" to "${newTask.id}". Reordering or deleting tasks is forbidden (append/status-flip-only).`,
      );
    }
    if (oldTask.created_at && oldTask.created_at !== newTask.created_at) {
      violations.push(`Task "${oldTask.id}" altered or removed immutable created_at timestamp.`);
    }
  }

  return { ok: violations.length === 0, violations };
}

export function findTask(doc, taskId) {
  return doc.tasks.find((t) => t.id === taskId) || null;
}

/**
 * Returns the effective view of tasks.json with any pending `.harness/events/*.json` overlaid in memory.
 * This lets feature branches see their own emitted events immediately without mutating tasks.json directly.
 */
export function loadEffectiveTasksDoc(repoRoot, { worktrees = null } = {}) {
  const baseDoc = loadTasksDoc(repoRoot);
  const events = worktrees
    ? readPendingEventsAcrossWorktrees(worktrees)
    : readPendingEvents(repoRoot);
  if (events.length === 0) return baseDoc;
  const { nextDoc } = applyEventsToDoc(baseDoc, events);
  return nextDoc;
}

export function readPendingEvents(repoRoot) {
  const dir = getEventsDir(repoRoot);
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const events = [];
  for (const filename of files) {
    const abs = path.join(dir, filename);
    const parsed = readJson(abs);
    if (parsed) {
      events.push({ filename, absPath: abs, worktree: path.resolve(repoRoot), data: parsed });
    }
  }
  return sortEventItems(events);
}

/**
 * Aggregates pending `.harness/events/*.json` across all provided Git worktrees.
 * Deduplicates by event_id/filename so merged fragments present in both main and
 * a linked worktree are only applied once, while preserving source worktree metadata.
 */
export function readPendingEventsAcrossWorktrees(worktrees = []) {
  const seen = new Set();
  const events = [];
  for (const wt of worktrees) {
    const wtPath = typeof wt === 'string' ? wt : wt && wt.path;
    if (!wtPath || !fs.existsSync(wtPath)) continue;
    for (const item of readPendingEvents(wtPath)) {
      const dedupeKey = (item.data && item.data.event_id) || item.filename;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      events.push(item);
    }
  }
  return sortEventItems(events);
}

/**
 * Finds the best worktree path and packet path for a task by checking the task's
 * active claim, event source worktrees, and all live worktrees.
 */
export function findTaskPacketAndWorktree(taskId, { worktrees = [], claim = null, events = [] } = {}) {
  const safeId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const packetRel = toPosixPath(path.join('.harness', 'packets', `${safeId}.md`));
  const candidates = [];
  const pushUnique = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!candidates.some((c) => (process.platform === 'win32' ? c.toLowerCase() : c) === key)) {
      candidates.push(resolved);
    }
  };

  if (claim && claim.worktree) pushUnique(claim.worktree);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.data && ev.data.task_id === taskId && ev.worktree) {
      pushUnique(ev.worktree);
    }
  }
  for (const wt of worktrees) {
    pushUnique(typeof wt === 'string' ? wt : wt && wt.path);
  }

  for (const wtPath of candidates) {
    const packetAbs = path.join(wtPath, packetRel);
    if (fs.existsSync(packetAbs)) {
      return { worktree: wtPath, packetPath: packetAbs, packetRel };
    }
  }

  return { worktree: candidates[0] || null, packetPath: null, packetRel };
}

export function emitTaskEvent(repoRoot, eventPayload) {
  const dir = getEventsDir(repoRoot);
  ensureDir(dir);
  const now = new Date();
  const timestamp = eventPayload.timestamp || formatUtcTimestamp(now);
  const safeTaskId = String(eventPayload.task_id || 'global').replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileTs = formatFileTimestamp(now);
  const seq = ++eventSeqCounter;
  const seqStr = String(seq).padStart(4, '0');
  const rand = crypto.randomBytes(3).toString('hex');
  const filename = `${safeTaskId}-${fileTs}-${seqStr}-${rand}.json`;
  const absPath = path.join(dir, filename);

  const event = {
    event_id: filename.replace(/\.json$/, ''),
    timestamp,
    seq,
    ...eventPayload,
  };
  writeJson(absPath, event);
  return { filename, absPath, relPath: toPosixPath(path.relative(repoRoot, absPath)), event };
}

export function emitHistoryFragment(
  repoRoot,
  {
    taskId,
    title = '',
    date = formatUtcTimestamp().slice(0, 10),
    commit = 'pending',
    agent = 'unknown',
    ide = 'unknown',
    model = 'unknown',
    tier = 'T2',
    auditorModel = 'none',
    milestone = '',
    filesChanged = [],
    verification = '',
    gotchas = 'None noted.',
  },
) {
  const dir = getHistoryFragmentsDir(repoRoot);
  ensureDir(dir);
  const safeTaskId = String(taskId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `${date}-${safeTaskId}.md`;
  const absPath = path.join(dir, filename);

  const lines = [
    `<!-- history-entry: ${filename} -->`,
    `### ${date} | ${taskId}${title ? ` — ${title}` : ''}`,
    `- **Commit:** \`${commit}\``,
    `- **Milestone:** ${milestone || 'unassigned'}`,
    `- **Builder:** tier=${tier}, agent=${agent}, ide=${ide}, model=${model}`,
    `- **Tier 3 Auditor:** ${auditorModel}`,
    `- **Files Changed:** ${filesChanged.length ? filesChanged.map((f) => `\`${f}\``).join(', ') : '(none)'}`,
    `- **Verification:** ${verification || 'harness verify passed'}`,
    `- **Gotchas:** ${gotchas || 'None noted.'}`,
    '',
  ];

  atomicWriteFile(absPath, lines.join('\n'));
  return { filename, absPath, relPath: toPosixPath(path.relative(repoRoot, absPath)) };
}

export function applyEventsToDoc(baseDoc, events) {
  const nextDoc = JSON.parse(JSON.stringify(baseDoc));
  const applied = [];
  const skipped = [];

  for (const item of sortEventItems(events)) {
    const ev = item.data;
    if (ev.type === 'add_task' && ev.task) {
      const existing = findTask(nextDoc, ev.task.id);
      if (existing) {
        skipped.push({ filename: item.filename, reason: `task ${ev.task.id} already exists` });
        continue;
      }
      nextDoc.tasks.push({
        id: ev.task.id,
        title: ev.task.title,
        tier: ev.task.tier || 'T2',
        status: ev.task.status || 'todo',
        milestone: ev.task.milestone || 'M1',
        depends_on: Array.isArray(ev.task.depends_on) ? ev.task.depends_on : [],
        allowed_files: (ev.task.allowed_files || []).map(toPosixPath),
        out_of_bounds: (ev.task.out_of_bounds || []).map(toPosixPath),
        acceptance_tests: (ev.task.acceptance_tests || []).map(toPosixPath),
        invariants: ev.task.invariants || [],
        acceptance_criteria: ev.task.acceptance_criteria || [],
        ...(Array.isArray(ev.task.check_cmds) && ev.task.check_cmds.length ? { check_cmds: ev.task.check_cmds } : {}),
        ...(Array.isArray(ev.task.co_merge) && ev.task.co_merge.length ? { co_merge: ev.task.co_merge } : {}),
        ...(ev.task.diff_budget ? { diff_budget: ev.task.diff_budget } : {}),
        ...(ev.task.high_risk_approved_by ? { high_risk_approved_by: ev.task.high_risk_approved_by } : {}),
        notes: ev.task.notes || [],
        created_at: ev.task.created_at || ev.timestamp || formatUtcTimestamp(),
        updated_at: ev.timestamp || formatUtcTimestamp(),
      });
      applied.push(item);
      continue;
    }

    const task = findTask(nextDoc, ev.task_id);
    if (!task) {
      skipped.push({ filename: item.filename, reason: `unknown task_id "${ev.task_id}"` });
      continue;
    }

    if (ev.type === 'status_change') {
      if (!VALID_STATUSES.includes(ev.status)) {
        skipped.push({ filename: item.filename, reason: `invalid status "${ev.status}"` });
        continue;
      }
      task.status = ev.status;
      task.updated_at = ev.timestamp || formatUtcTimestamp();
      if (ev.blocked_reason !== undefined) task.blocked_reason = ev.blocked_reason;
      if (ev.escalate_to !== undefined) task.escalate_to = ev.escalate_to;
      if (ev.last_error_log !== undefined) task.last_error_log = ev.last_error_log;
      if (ev.stash_ref !== undefined) task.stash_ref = ev.stash_ref;
      if (ev.verified_at !== undefined) task.verified_at = ev.verified_at;
      if (ev.auditor_model !== undefined) task.auditor_model = ev.auditor_model;
      if (ev.audited_at !== undefined) task.audited_at = ev.audited_at;
      if (ev.audit_notes !== undefined) task.audit_notes = ev.audit_notes;
      if (ev.high_risk_approved_by !== undefined) task.high_risk_approved_by = ev.high_risk_approved_by;
      if (ev.status !== 'blocked') {
        delete task.blocked_reason;
        delete task.escalate_to;
      }
      applied.push(item);
    } else if (ev.type === 'note') {
      if (!Array.isArray(task.notes)) task.notes = [];
      const alreadyExists = task.notes.some((n) => n.event_id && n.event_id === ev.event_id);
      if (!alreadyExists) {
        task.notes.push({
          event_id: ev.event_id,
          timestamp: ev.timestamp,
          kind: ev.kind || 'note',
          author: ev.author || 'agent',
          message: ev.message || '',
        });
      }
      task.updated_at = ev.timestamp || formatUtcTimestamp();
      applied.push(item);
    } else {
      skipped.push({ filename: item.filename, reason: `unsupported event type "${ev.type}"` });
    }
  }

  nextDoc.updated_at = formatUtcTimestamp();
  return { nextDoc, applied, skipped };
}

export function syncState(repoRoot, { keepFragments = false, archiveMilestone = null } = {}) {
  const baseDoc = loadTasksDoc(repoRoot);
  const events = readPendingEvents(repoRoot);
  const { nextDoc, applied, skipped } = applyEventsToDoc(baseDoc, events);

  const transitionCheck = validateAppendOnlyTransition(baseDoc, nextDoc);
  if (!transitionCheck.ok) {
    throw new Error(`Append-only invariant failed during sync-state:\n- ${transitionCheck.violations.join('\n- ')}`);
  }

  if (applied.length > 0) {
    writeJson(getTasksPath(repoRoot), nextDoc);
  }

  if (!keepFragments) {
    for (const item of applied) {
      if (fs.existsSync(item.absPath)) {
        fs.unlinkSync(item.absPath);
      }
    }
  }

  // Fold conflict-free history fragments into HISTORY.md
  const historyDir = getHistoryFragmentsDir(repoRoot);
  const historyPath = getHistoryPath(repoRoot);
  const foldedHistory = [];
  if (fs.existsSync(historyDir)) {
    const fragFiles = fs
      .readdirSync(historyDir)
      .filter((f) => f.endsWith('.md'))
      .sort();

    if (fragFiles.length > 0) {
      let currentHistory = fs.existsSync(historyPath)
        ? normalizeNewlines(fs.readFileSync(historyPath, 'utf8'))
        : '# Work History (Append-Only)\n\n';

      let changed = false;
      for (const fname of fragFiles) {
        const abs = path.join(historyDir, fname);
        const content = normalizeNewlines(fs.readFileSync(abs, 'utf8')).trim();
        const marker = `<!-- history-entry: ${fname} -->`;
        if (!currentHistory.includes(marker)) {
          if (!currentHistory.endsWith('\n\n')) {
            currentHistory = currentHistory.trimEnd() + '\n\n';
          }
          currentHistory += (content.includes(marker) ? content : `${marker}\n${content}`) + '\n\n';
          changed = true;
        }
        foldedHistory.push(fname);
        if (!keepFragments && fs.existsSync(abs)) {
          fs.unlinkSync(abs);
        }
      }
      if (changed) {
        atomicWriteFile(historyPath, currentHistory.trimEnd() + '\n');
      }
    }
  }

  // Optional milestone archiving of HISTORY.md into docs/archive/<milestone>-HISTORY.md
  let archiveResult = null;
  if (archiveMilestone) {
    archiveResult = archiveMilestoneHistory(repoRoot, archiveMilestone, nextDoc);
  }

  return {
    appliedEvents: applied.map((e) => e.filename),
    skippedEvents: skipped,
    foldedHistory,
    archiveResult,
    tasksCount: nextDoc.tasks.length,
  };
}

function parseHistoryEntries(rawText) {
  const lines = normalizeNewlines(rawText).split('\n');
  const headerLines = [];
  const entries = [];
  let current = null;

  for (const line of lines) {
    const isCommentMarker = /^<!--\s*history-entry:/.test(line);
    const isHeading = /^###\s+/.test(line);

    if (isCommentMarker) {
      if (current) entries.push(current.join('\n').trim());
      current = [line];
    } else if (isHeading) {
      // Attach heading to current entry if current only holds its immediately preceding comment marker
      if (current && current.length === 1 && /^<!--\s*history-entry:/.test(current[0])) {
        current.push(line);
      } else {
        if (current) entries.push(current.join('\n').trim());
        current = [line];
      }
    } else if (current) {
      current.push(line);
    } else {
      headerLines.push(line);
    }
  }
  if (current) entries.push(current.join('\n').trim());

  return {
    header: headerLines.join('\n').trimEnd(),
    entries: entries.filter(Boolean),
  };
}

export function archiveMilestoneHistory(repoRoot, milestone, tasksDoc = null) {
  const historyPath = getHistoryPath(repoRoot);
  if (!fs.existsSync(historyPath)) {
    return { milestone, archivedCount: 0, archivePath: null };
  }

  const doc = tasksDoc || loadTasksDoc(repoRoot);
  const milestoneTaskIds = new Set(doc.tasks.filter((t) => t.milestone === milestone).map((t) => t.id));

  const raw = normalizeNewlines(fs.readFileSync(historyPath, 'utf8'));
  const { header, entries } = parseHistoryEntries(raw);

  const toArchive = [];
  const toKeep = [];

  for (const entry of entries) {
    const matchesMilestoneLine = new RegExp(`^\\s*-\\s*\\*\\*Milestone:\\*\\*\\s*${escapeRegex(milestone)}\\s*$`, 'im').test(entry);
    const headingLine = entry.split('\n').find((l) => /^###\s+/.test(l)) || '';
    const matchesTaskId = Array.from(milestoneTaskIds).some((id) =>
      new RegExp(`^###\\s+\\S+\\s+\\|\\s+${escapeRegex(id)}(?:\\s+—|\\s*$)`).test(headingLine),
    );
    if (matchesMilestoneLine || matchesTaskId) {
      toArchive.push(entry.trim());
    } else {
      toKeep.push(entry.trim());
    }
  }

  if (toArchive.length === 0) {
    return { milestone, archivedCount: 0, archivePath: null };
  }

  const safeMilestone = String(milestone).replace(/[^a-zA-Z0-9._-]/g, '_');
  const archiveDir = path.join(repoRoot, 'docs', 'archive');
  ensureDir(archiveDir);
  const archivePath = path.join(archiveDir, `${safeMilestone}-HISTORY.md`);

  let existingArchive = fs.existsSync(archivePath)
    ? normalizeNewlines(fs.readFileSync(archivePath, 'utf8')).trimEnd() + '\n\n'
    : `# Archived History — Milestone ${milestone}\n\n`;
  existingArchive += toArchive.join('\n\n') + '\n';
  atomicWriteFile(archivePath, existingArchive);

  const relArchive = toPosixPath(path.relative(repoRoot, archivePath));
  const summaryNote = `> Archived milestone \`${milestone}\` (${toArchive.length} entries) -> [${relArchive}](${relArchive})`;
  const newHistory = [header.trimEnd(), summaryNote, ...toKeep].filter(Boolean).join('\n\n') + '\n';
  atomicWriteFile(historyPath, newHistory);

  return { milestone, archivedCount: toArchive.length, archivePath: relArchive };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createTaskRecord({
  id,
  title,
  tier = 'T2',
  status = 'todo',
  milestone = 'M1',
  dependsOn = [],
  allowedFiles = [],
  outOfBounds = [],
  acceptanceTests = [],
  invariants = [],
  acceptanceCriteria = [],
  checkCmds = [],
  coMerge = [],
  diffBudget = null,
  highRiskApprovedBy = null,
}) {
  if (!id) throw new Error('Task ID is required.');
  if (!title) throw new Error('Task title is required.');
  if (!VALID_TIERS.includes(tier)) {
    throw new Error(`Invalid tier "${tier}". Must be one of: ${VALID_TIERS.join(', ')}`);
  }
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`Invalid status "${status}". Must be one of: ${VALID_STATUSES.join(', ')}`);
  }
  const now = formatUtcTimestamp();
  const record = {
    id,
    title,
    tier,
    status,
    milestone,
    depends_on: dependsOn,
    allowed_files: allowedFiles.map(toPosixPath),
    out_of_bounds: outOfBounds.map(toPosixPath),
    acceptance_tests: acceptanceTests.map(toPosixPath),
    invariants,
    acceptance_criteria: acceptanceCriteria,
    notes: [],
    created_at: now,
    updated_at: now,
  };
  if (Array.isArray(checkCmds) && checkCmds.length > 0) {
    record.check_cmds = checkCmds.map((c) => String(c).trim()).filter(Boolean);
  }
  if (Array.isArray(coMerge) && coMerge.length > 0) {
    record.co_merge = coMerge.map((c) => String(c).trim()).filter(Boolean);
  }
  if (diffBudget !== null && diffBudget !== undefined) {
    const parsedBudget = Number(diffBudget);
    if (!Number.isFinite(parsedBudget) || parsedBudget <= 0 || !Number.isInteger(parsedBudget)) {
      throw new Error(`Invalid diff_budget "${diffBudget}". Expected a positive integer.`);
    }
    record.diff_budget = parsedBudget;
  }
  if (highRiskApprovedBy) {
    record.high_risk_approved_by = highRiskApprovedBy;
  }
  return record;
}
