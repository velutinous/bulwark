// Scan a live website's client-side code: the page HTML, its inline <script>
// blocks, and its linked scripts. Browsers can't fetch arbitrary cross-origin
// pages, so the demo passes a fetch that goes through a public CORS relay; the
// fetch implementation is injected, so this is testable in Node with a mock.
import { scanText } from './scanner.browser.js';

// Only rules that can realistically appear in shipped client code. Server-side
// rules (SQL/command injection) can't, and innerHTML is too noisy in framework
// bundles, so they are left out — a leaked key or eval() is the real signal.
export const WEB_RULES = [
  'secret/aws-access-key', 'secret/private-key', 'secret/github-token', 'secret/slack-token',
  'secret/hardcoded-credential', 'js/eval-with-non-literal', 'js/function-constructor', 'js/tls-verification-disabled',
];

export const WEB_LIMITS = { maxScripts: 15, maxBytes: 600000, concurrency: 6 };

export function normalizeUrl(input) {
  let s = String(input || '').trim();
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

const SEV = ['critical', 'high', 'medium', 'low'];
const scanResource = (display, nameForExt, text) =>
  scanText(nameForExt, text, { ruleIds: WEB_RULES }).map((f) => ({ ...f, file: display }));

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
  const html = (await res.text()).slice(0, limits.maxBytes);

  const { inline, external } = extractScripts(html, href);
  const scripts = external.slice(0, limits.maxScripts);
  const total = 1 + inline.length + scripts.length;
  let done = 0;
  const findings = [];
  const tick = () => onProgress({ done: ++done, total });

  findings.push(...scanResource(`${href} · page HTML`, 'page.html', html));
  tick();
  inline.forEach((code, i) => { findings.push(...scanResource(`${href} · inline script #${i + 1}`, `inline-${i + 1}.js`, code)); tick(); });

  await pool(scripts, limits.concurrency, async (src) => {
    try {
      const r = await fetchImpl(src);
      if (r && r.ok) {
        const text = (await r.text()).slice(0, limits.maxBytes);
        findings.push(...scanResource(src, 'script.js', text));
      }
    } catch { /* skip unreadable script */ }
    tick();
  });

  findings.sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
  return { findings, url: href, scriptsFound: external.length, scriptsScanned: scripts.length, inlineScripts: inline.length, truncated: external.length > scripts.length };
}
