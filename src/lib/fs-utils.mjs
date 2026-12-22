import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

const TRANSIENT_WIN_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function withFileLock(lockPath, fn, { timeoutMs = 5000, staleLockMs = 15000 } = {}) {
  ensureDir(path.dirname(lockPath));
  const start = Date.now();
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: formatUtcTimestamp() }));
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      if (err && (err.code === 'EEXIST' || TRANSIENT_WIN_FS_CODES.has(err.code))) {
        if (err.code === 'EEXIST') {
          try {
            const stat = fs.statSync(lockPath);
            if (Date.now() - stat.mtimeMs > staleLockMs) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {
            // lock released concurrently
            continue;
          }
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(`Timed out waiting for lock at ${lockPath}.`);
        }
        sleepSync(20);
      } else {
        throw err;
      }
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore cleanup error
    }
  }
}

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
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && TRANSIENT_WIN_FS_CODES.has(err.code)) {
        sleepSync(15);
        continue;
      }
      break;
    }
  }

  // Windows AV/indexer can briefly lock destination; fall back safely
  if (lastErr && TRANSIENT_WIN_FS_CODES.has(lastErr.code)) {
    try {
      fs.writeFileSync(filePath, content, 'utf8');
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    return;
  }

  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // ignore
  }
  throw lastErr;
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

function buildPatternNfa(pattern) {
  const states = [];
  const addState = () => {
    const id = states.length;
    states.push({ eps: [], trans: [] });
    return id;
  };

  const start = addState();
  let cur = start;
  const accept = new Set();

  if (!isGlob(pattern)) {
    for (const ch of pattern) {
      const next = addState();
      states[cur].trans.push({ kind: 'lit', ch, next });
      cur = next;
    }
    accept.add(cur);
    // Match directory prefix semantics identical to matchesGlob(): pattern + '/...'
    const afterSlash = addState();
    const inside = addState();
    states[cur].trans.push({ kind: 'lit', ch: '/', next: afterSlash });
    states[afterSlash].trans.push({ kind: 'any', next: inside });
    states[inside].trans.push({ kind: 'any', next: inside });
    accept.add(inside);
    return { states, start, accept };
  }

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          // (?:.*/)? matches zero directories or any prefix ending in '/'
          const loop = addState();
          const next = addState();
          states[cur].eps.push(next, loop);
          states[loop].trans.push({ kind: 'any', next: loop });
          states[loop].trans.push({ kind: 'lit', ch: '/', next });
          cur = next;
          i += 3;
        } else {
          states[cur].trans.push({ kind: 'any', next: cur });
          i += 2;
        }
      } else {
        states[cur].trans.push({ kind: 'nonSlash', next: cur });
        i += 1;
      }
    } else if (ch === '?') {
      const next = addState();
      states[cur].trans.push({ kind: 'nonSlash', next });
      cur = next;
      i += 1;
    } else {
      const next = addState();
      states[cur].trans.push({ kind: 'lit', ch, next });
      cur = next;
      i += 1;
    }
  }
  accept.add(cur);
  return { states, start, accept };
}

function epsilonClosure(nfa, startState) {
  const visited = new Set([startState]);
  const stack = [startState];
  while (stack.length > 0) {
    const s = stack.pop();
    for (const next of nfa.states[s].eps) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return Array.from(visited);
}

function transitionsCompatible(tA, tB) {
  if (tA.kind === 'lit' && tB.kind === 'lit') return tA.ch === tB.ch;
  if (tA.kind === 'lit' && tB.kind === 'nonSlash') return tA.ch !== '/';
  if (tB.kind === 'lit' && tA.kind === 'nonSlash') return tB.ch !== '/';
  return true;
}

/**
 * Exact overlap detector between two path/glob rules via product-NFA intersection.
 * Returns true if and only if there exists a path matched by both patternA and patternB.
 */
export function patternsOverlap(rawA, rawB, { caseInsensitive = process.platform === 'win32' } = {}) {
  const a = toPosixPath(rawA);
  const b = toPosixPath(rawB);
  if (!a || !b) return false;

  const cmpA = caseInsensitive ? a.toLowerCase() : a;
  const cmpB = caseInsensitive ? b.toLowerCase() : b;
  if (cmpA === cmpB) return true;

  const nfaA = buildPatternNfa(cmpA);
  const nfaB = buildPatternNfa(cmpB);

  const epsA = nfaA.states.map((_, idx) => epsilonClosure(nfaA, idx));
  const epsB = nfaB.states.map((_, idx) => epsilonClosure(nfaB, idx));

  const visited = new Set();
  const queue = [];

  const enqueueClosure = (sA, sB) => {
    for (const ca of epsA[sA]) {
      for (const cb of epsB[sB]) {
        const key = `${ca}:${cb}`;
        if (!visited.has(key)) {
          visited.add(key);
          queue.push([ca, cb]);
        }
      }
    }
  };

  enqueueClosure(nfaA.start, nfaB.start);

  while (queue.length > 0) {
    const [sA, sB] = queue.shift();
    if (nfaA.accept.has(sA) && nfaB.accept.has(sB)) {
      return true;
    }
    const transA = nfaA.states[sA].trans;
    const transB = nfaB.states[sB].trans;
    for (const tA of transA) {
      for (const tB of transB) {
        if (transitionsCompatible(tA, tB)) {
          enqueueClosure(tA.next, tB.next);
        }
      }
    }
  }

  return false;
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

export function getModelFamily(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (!m || m === 'unknown') return 'unknown';
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) return 'anthropic';
  if (m.includes('gemini')) return 'google';
  if (m.includes('gpt') || m.includes('o1') || m.includes('o3') || m.includes('o4') || m.includes('codex')) return 'openai';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('qwen')) return 'qwen';
  if (m.includes('llama')) return 'meta';
  return m.split(/[-_/: ]/)[0];
}
