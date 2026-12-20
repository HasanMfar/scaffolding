import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function toPosixPath(p) {
  if (!p) return '';
  let normalized = String(p).replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Windows AV/indexer can briefly lock destination; fall back safely
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
      fs.writeFileSync(filePath, content, 'utf8');
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    } else {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }
}

export function readJson(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

export function writeJson(filePath, data) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizeNewlines(text) {
  return String(text).replace(/\r\n/g, '\n');
}

export function globToRegExp(rawPattern, { caseInsensitive = process.platform === 'win32' } = {}) {
  const pattern = toPosixPath(rawPattern);
  let regexStr = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // ** matches across path segments
        if (pattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += '\\' + ch;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, caseInsensitive ? 'i' : '');
}

export function matchesGlob(filePath, pattern) {
  const normFile = toPosixPath(filePath);
  const normPat = toPosixPath(pattern);
  if (!normPat) return false;
  if (globToRegExp(normPat).test(normFile)) return true;
  // Also allow directory prefix match if pattern has no glob chars and matches a directory prefix
  if (!/[*?]/.test(normPat) && (normFile === normPat || normFile.startsWith(normPat + '/'))) {
    return true;
  }
  return false;
}

export function matchesAnyGlob(filePath, patterns = []) {
  return patterns.some((pat) => matchesGlob(filePath, pat));
}

function isGlob(p) {
  return /[*?]/.test(p);
}

function staticPrefix(pattern) {
  const parts = toPosixPath(pattern).split('/');
  const prefix = [];
  for (const seg of parts) {
    if (isGlob(seg)) break;
    prefix.push(seg);
  }
  return prefix.join('/');
}

/**
 * Conservative overlap detector between two path/glob rules.
 * Returns true if there could exist a file matched by both patternA and patternB.
 */
export function patternsOverlap(rawA, rawB) {
  const a = toPosixPath(rawA);
  const b = toPosixPath(rawB);
  if (!a || !b) return false;

  const cmpA = process.platform === 'win32' ? a.toLowerCase() : a;
  const cmpB = process.platform === 'win32' ? b.toLowerCase() : b;
  if (cmpA === cmpB) return true;

  // Direct match either direction
  if (matchesGlob(a, b) || matchesGlob(b, a)) return true;

  // If neither is a glob, check directory containment
  if (!isGlob(a) && !isGlob(b)) {
    return cmpA.startsWith(cmpB + '/') || cmpB.startsWith(cmpA + '/');
  }

  // If either starts with a wildcard at root (e.g. **/*.mjs), check extension compatibility
  const prefA = process.platform === 'win32' ? staticPrefix(a).toLowerCase() : staticPrefix(a);
  const prefB = process.platform === 'win32' ? staticPrefix(b).toLowerCase() : staticPrefix(b);

  const prefixCompatible =
    prefA === '' ||
    prefB === '' ||
    prefA === prefB ||
    prefA.startsWith(prefB + '/') ||
    prefB.startsWith(prefA + '/');

  if (!prefixCompatible) return false;

  // If both have explicit non-wildcard file extensions at the end, and they differ, they cannot overlap
  const extMatchA = /\.([a-zA-Z0-9]+)$/.exec(a);
  const extMatchB = /\.([a-zA-Z0-9]+)$/.exec(b);
  if (extMatchA && extMatchB && extMatchA[1].toLowerCase() !== extMatchB[1].toLowerCase()) {
    return false;
  }

  // If one has a static path (no glob) and the other is a glob, matchesGlob above already checked it
  // except when the static path is a directory containing files matched by the glob (e.g., `src/auth` vs `src/auth/*.mjs`)
  if (!isGlob(a) && isGlob(b)) {
    return prefB === '' || prefB === cmpA || prefB.startsWith(cmpA + '/') || cmpA.startsWith(prefB + '/');
  }
  if (isGlob(a) && !isGlob(b)) {
    return prefA === '' || prefA === cmpB || prefA.startsWith(cmpB + '/') || cmpB.startsWith(prefA + '/');
  }

  return true;
}

export function copyRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    ensureDir(dst);
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const srcChild = path.join(src, entry.name);
      const dstChild = path.join(dst, entry.name);
      copyRecursive(srcChild, dstChild);
    }
  } else {
    ensureDir(path.dirname(dst));
    fs.copyFileSync(src, dst);
  }
}

export function parseArgs(argv, { booleanFlags = new Set() } = {}) {
  const positional = [];
  const flags = {};
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eqIdx = body.indexOf('=');
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx);
        const val = body.slice(eqIdx + 1);
        addFlag(flags, key, val);
        i += 1;
      } else {
        const key = body;
        if (booleanFlags.has(key)) {
          addFlag(flags, key, true);
          i += 1;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            addFlag(flags, key, next);
            i += 2;
          } else {
            addFlag(flags, key, true);
            i += 1;
          }
        }
      }
    } else if (token.startsWith('-') && token.length === 2) {
      const key = token.slice(1);
      if (booleanFlags.has(key)) {
        addFlag(flags, key, true);
        i += 1;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          addFlag(flags, key, next);
          i += 2;
        } else {
          addFlag(flags, key, true);
          i += 1;
        }
      }
    } else {
      positional.push(token);
      i += 1;
    }
  }
  return { positional, flags };
}

function addFlag(flags, key, val) {
  if (!(key in flags)) {
    flags[key] = val;
  } else if (Array.isArray(flags[key])) {
    flags[key].push(val);
  } else {
    flags[key] = [flags[key], val];
  }
}

export function asList(val) {
  if (val === undefined || val === null || val === false) return [];
  const raw = Array.isArray(val) ? val : [val];
  return raw
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function formatUtcTimestamp(date = new Date()) {
  return date.toISOString();
}

export function formatFileTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}
