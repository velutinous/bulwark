// Chooses which files a model should see for an issue. Pure ranking plus a
// budgeted reader, so the selection can be unit-tested without a checkout.

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'what', 'have', 'does', 'not', 'are', 'was',
  'but', 'can', 'there', 'their', 'would', 'should', 'could', 'into', 'about', 'after', 'before', 'issue',
]);

export function tokenize(text) {
  const words = (text ?? '').toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? [];
  return [...new Set(words.filter((w) => !STOPWORDS.has(w)))].slice(0, 60);
}

// Paths explicitly named in the issue (e.g. `src/parser.js`) always rank first.
export function pathsMentioned(text, files) {
  const named = new Set((text ?? '').match(/[\w./-]+\.[a-z]{1,5}/gi) ?? []);
  return files.filter((f) => named.has(f) || [...named].some((n) => f.endsWith(`/${n}`)));
}

export function rankFiles(files, issue, forbiddenPaths, { maxBytesHint = 200000 } = {}) {
  const text = `${issue.title ?? ''}\n${issue.body ?? ''}`;
  const tokens = tokenize(text);
  const mentioned = new Set(pathsMentioned(text, files));
  const eligible = files.filter((f) => !forbiddenPaths.some((p) => f === p.replace(/\/$/, '') || f.startsWith(p) || f.includes(`/${p}`)));
  const scored = eligible.map((f) => {
    const lower = f.toLowerCase();
    let score = mentioned.has(f) ? 100 : 0;
    for (const t of tokens) if (lower.includes(t)) score += 3;
    if (/\.(md|txt|lock|svg|png|jpg|gif|ico|woff2?)$/i.test(f)) score -= 5;
    if (/test/.test(lower)) score += 1;
    return { f, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.f.localeCompare(b.f))
    .map((s) => s.f)
    .slice(0, 40);
}

// Reads ranked files into one prompt block, stopping at the byte budget.
export async function readContext(repoDir, paths, readFile, maxBytes = 60000) {
  const parts = [];
  let used = 0;
  for (const p of paths) {
    let text;
    try {
      text = await readFile(`${repoDir}/${p}`, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\u0000')) continue;
    if (used + text.length > maxBytes) break;
    used += text.length;
    parts.push(`=== FILE: ${p} ===\n${text}`);
  }
  return { text: parts.join('\n\n'), files: parts.length, bytes: used };
}
