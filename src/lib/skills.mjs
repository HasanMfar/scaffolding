import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, copyRecursive, ensureDir, formatUtcTimestamp, toPosixPath } from './fs-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getBundledSkillDir() {
  return path.resolve(__dirname, '..', '..', 'skills', 'scaffolding');
}

export function getDefaultGlobalSkillTargets(homeDir = os.homedir()) {
  return [
    path.join(homeDir, '.agents', 'skills', 'scaffolding'),
    path.join(homeDir, '.gemini', 'config', 'skills', 'scaffolding'),
  ];
}

export function sanitizeSlug(name) {
  const slug = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) {
    throw new Error('Skill name/slug must contain at least one alphanumeric character.');
  }
  return slug;
}

export function promoteRepoSkill(
  repoRoot,
  {
    name,
    title = null,
    description = null,
    mistake = '',
    rootCause = '',
    rule = '',
    steps = [],
    verification = '',
  },
) {
  const slug = sanitizeSlug(name);
  const skillTitle = title || slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const desc =
    description ||
    `Prevent recurring mistake: ${mistake || skillTitle}. Follow this repository playbook before editing affected files.`;

  const stepList = Array.isArray(steps) && steps.length > 0
    ? steps
    : [
        'Inspect the existing contract and tests before editing.',
        'Apply the minimal fix strictly inside task `allowed_files`.',
        'Run `harness verify <task-id>` to confirm deterministic checks pass.',
      ];

  const content = [
    '---',
    `name: ${slug}`,
    `description: ${desc}`,
    '---',
    '',
    `# ${skillTitle}`,
    '',
    `> Promoted to repo playbook on ${formatUtcTimestamp().slice(0, 10)} via \`harness promote-skill\`.`,
    '',
    '## Recurring Mistake / Trigger',
    mistake || 'Describe the recurring agent mistake or failure pattern here.',
    '',
    '## Root Cause',
    rootCause || 'Document why agents repeatedly hit this error in this repository.',
    '',
    '## Prevention Rule',
    rule || 'State the hard invariant or rule every agent must obey.',
    '',
    '## Step-by-Step Playbook',
    ...stepList.map((s, idx) => `${idx + 1}. ${s}`),
    '',
    '## Verification',
    verification || 'Run `harness check-fast` and `harness verify <task-id>` before handing off to Tier 3.',
    '',
  ].join('\n');

  const skillPath = path.join(repoRoot, '.agents', 'skills', slug, 'SKILL.md');
  atomicWriteFile(skillPath, content);
  return {
    slug,
    absPath: skillPath,
    relPath: toPosixPath(path.relative(repoRoot, skillPath)),
  };
}

export function installGlobalSkill({
  sourceDir = getBundledSkillDir(),
  targets = getDefaultGlobalSkillTargets(),
  dryRun = false,
} = {}) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Bundled skill directory not found at ${sourceDir}`);
  }

  const resolvedSource = path.resolve(sourceDir);
  const installed = [];
  for (const target of targets) {
    const resolvedTarget = path.resolve(target);
    const rel = path.relative(resolvedSource, resolvedTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error(`Install target "${resolvedTarget}" cannot be the same as or inside source "${resolvedSource}".`);
    }
    if (!dryRun) {
      ensureDir(resolvedTarget);
      copyRecursive(resolvedSource, resolvedTarget);
    }
    installed.push(resolvedTarget);
  }

  return {
    sourceDir: resolvedSource,
    targets: installed,
    dryRun,
  };
}
