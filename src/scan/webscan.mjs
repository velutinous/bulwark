// Server-side website scan: fetch a page and its scripts (no CORS limit, unlike
// the browser demo) and scan them for leaked secrets and dangerous client-side
// sinks. The fetch implementation is injected, so this is testable in Node.
import { scanText } from './scanner.mjs';
import { severityRank } from './rules.mjs';

// Only rules that can realistically appear in shipped client code. Server-side
// rules (SQL/command injection) can't, and innerHTML is too noisy in framework
// bundles, so they are left out — a leaked key or eval() is the real signal.
export const WEB_RULES = [
  'secret/aws-access-key', 'secret/private-key', 'secret/github-token', 'secret/slack-token',
  'secret/hardcoded-credential', 'js/eval-with-non-literal', 'js/function-constructor', 'js/tls-verification-disabled',
];

export const WEB_LIMITS = { maxScripts: 20, maxFileBytes: 2 * 1024 * 1024, concurrency: 6 };

export function normalizeUrl(input) {
  let s = String(input ?? '').trim();
  if (!s) throw new Error('Enter a website URL');
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) throw new Error('Only http(s) URLs are supported');
    s = `https://${s}`;
  }
  let u;
  try { u = new URL(s); } catch { throw new Error('That is not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) URLs are supported');
  return u.href;
}

// Pulls inline script bodies and (absolute) external script URLs from HTML.
export function extractScripts(html, baseUrl) {
  const external = new Set();
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    try { external.add(new URL(m[1], baseUrl).href); } catch { /* skip bad URL */ }
  }
  const inline = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\bsrc\s*=/i.test(m[1]) && m[2].trim()) inline.push(m[2]);
  }
  return { inline, external: [...external] };
}

// Keeps <script> tags but drops their bodies, so a secret inside an inline
// script is reported once (under that script), not twice (also under the page).
const stripScriptBodies = (html) => html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, '$1$3');

const scanResource = (display, ext, text) => scanText(display, text, { ruleIds: WEB_RULES, ext });

async function pool(items, concurrency, task) {
  const q = items.slice();
  await Promise.all(Array.from({ length: Math.min(concurrency, q.length) }, async () => {
    while (q.length) await task(q.shift());
  }));
}

// Fetches a page and its scripts and scans them. onProgress({ done, total }).
export async function scanWebsite({ url, fetchImpl = globalThis.fetch, onProgress = () => {}, limits = WEB_LIMITS }) {
  const href = normalizeUrl(url);
  const res = await fetchImpl(href);
  if (!res || !res.ok) throw new Error(`Could not fetch the page (status ${res ? res.status : 'no response'}).`);
  const html = (await res.text()).slice(0, limits.maxFileBytes);

  const { inline, external } = extractScripts(html, href);
  const scripts = external.slice(0, limits.maxScripts);
  const total = 1 + inline.length + scripts.length;
  let done = 0;
  const findings = [];
  const tick = () => onProgress({ done: ++done, total });

  findings.push(...scanResource(`${href} · page`, '.html', stripScriptBodies(html)));
  tick();
  inline.forEach((code, i) => { findings.push(...scanResource(`${href} · inline script #${i + 1}`, '.js', code)); tick(); });

  await pool(scripts, limits.concurrency, async (src) => {
    try {
      const r = await fetchImpl(src);
      if (r && r.ok) {
        const text = (await r.text()).slice(0, limits.maxFileBytes);
        findings.push(...scanResource(src, '.js', text));
      }
    } catch { /* skip unreadable script */ }
    tick();
  });

  findings.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
  return { findings, url: href, scriptsFound: external.length, scriptsScanned: scripts.length, inlineScripts: inline.length, truncated: external.length > scripts.length };
}
