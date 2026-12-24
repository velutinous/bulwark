// The scan engine: walk tracked files, apply rules line by line, mask secrets,
// honour inline suppressions and a baseline, and return evidence-bearing findings.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { RULES, severityRank } from './rules.mjs';

const run = promisify(execFile);

const DEFAULT_EXCLUDE = [
  'node_modules/', 'dist/', 'build/', 'out/', 'vendor/', 'coverage/', '.next/', '.git/',
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
];
const EXCLUDE_EXT = new Set(['.min.js', '.map', '.lock', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.svg', '.woff', '.woff2', '.pdf', '.zip', '.gz']);
const MAX_FILE_BYTES = 1024 * 1024;
const SUPPRESS = /\b(bulwark-ignore|nosec)\b/;

const isExcluded = (path, extra) =>
  [...DEFAULT_EXCLUDE, ...extra].some((p) => (p.endsWith('/') ? path.startsWith(p) || path.includes(`/${p}`) : path === p || path.endsWith(`/${p}`)))
  || EXCLUDE_EXT.has(extname(path))
  || /\.min\.(js|css)$/.test(path);

function mask(token) {
  const t = String(token);
  if (t.length <= 8) return '***';
  return `${t.slice(0, 3)}***${t.slice(-2)}`;
}

export function fingerprint(ruleId, file, snippet) {
  return createHash('sha256').update(`${ruleId}\u0000${file}\u0000${snippet}`).digest('hex').slice(0, 16);
}

// Applies every applicable rule to one file's text. Returns findings (secrets masked).
export function scanText(file, text) {
  const ext = extname(file);
  const lines = text.split('\n');
  const findings = [];
  const seen = new Set();

  for (const rule of RULES) {
    if (rule.langs && !rule.langs.includes(ext)) continue;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (SUPPRESS.test(line)) continue;
      for (const pattern of rule.patterns) {
        pattern.lastIndex = 0;
        let m;
        while ((m = pattern.exec(line)) !== null) {
          const value = rule.captureGroup ? m[rule.captureGroup] : m[0];
          if (m.index === pattern.lastIndex) pattern.lastIndex++; // guard against zero-width loops
          if (rule.reject && rule.reject(value)) continue;
          let snippet = line.trim();
          if (rule.secret) {
            const token = rule.captureGroup ? m[rule.captureGroup] : m[0];
            snippet = line.replaceAll(token, mask(token)).trim();
          }
          snippet = snippet.slice(0, 200);
          const key = `${rule.id}:${i + 1}:${m.index}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push({
            ruleId: rule.id,
            severity: rule.severity,
            cwe: rule.cwe,
            title: rule.title,
            description: rule.description,
            file,
            line: i + 1,
            column: m.index + 1,
            snippet,
            fingerprint: fingerprint(rule.id, file, snippet),
          });
        }
      }
    }
  }
  return findings;
}

async function trackedFiles(repoDir, exec) {
  const { stdout } = await exec('git', ['ls-files'], { cwd: repoDir });
  return stdout.split('\n').filter(Boolean);
}

async function loadBaseline(repoDir) {
  try {
    const text = await readFile(join(repoDir, '.bulwark-scanignore'), 'utf8');
    return new Set(text.split('\n').map((l) => l.split('#')[0].trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

// Scans a checkout. Returns { findings, filesScanned, suppressed, rulesCount }.
export async function scanRepo({ repoDir, exclude = [], exec = run } = {}) {
  const files = await trackedFiles(repoDir, exec);
  const baseline = await loadBaseline(repoDir);
  const findings = [];
  let filesScanned = 0;
  let suppressed = 0;

  for (const file of files) {
    if (isExcluded(file, exclude)) continue;
    let text;
    try {
      text = await readFile(join(repoDir, file), 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\u0000') || text.length > MAX_FILE_BYTES) continue;
    filesScanned++;
    for (const f of scanText(file, text)) {
      if (baseline.has(f.fingerprint)) { suppressed++; continue; }
      findings.push(f);
    }
  }

  findings.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
  return { findings, filesScanned, suppressed, rulesCount: RULES.length };
}

export function countBySeverity(findings) {
  return findings.reduce((acc, f) => ({ ...acc, [f.severity]: (acc[f.severity] ?? 0) + 1 }), {});
}

// True when findings at or above `threshold` severity exist (for CI gating).
export function meetsGate(findings, threshold) {
  const max = severityRank(threshold);
  return findings.some((f) => severityRank(f.severity) <= max);
}
