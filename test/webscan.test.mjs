import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl, extractScripts, scanWebsite, WEB_RULES } from '../src/scan/webscan.mjs';

const S = (...p) => p.join(''); // keep tokens non-literal in this file

test('normalizeUrl adds a scheme and rejects non-http URLs', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('http://example.com/a'), 'http://example.com/a');
  assert.throws(() => normalizeUrl(''), /Enter a website/);
  assert.throws(() => normalizeUrl('javascript:alert(1)'), /http/);
  assert.throws(() => normalizeUrl('ftp://x'), /http/);
});

test('extractScripts separates inline bodies from resolved external URLs', () => {
  const html = `
    <script src="/app.js"></script>
    <script src="https://cdn.example.net/lib.js"></script>
    <script>const token = 1;</script>`;
  const { inline, external } = extractScripts(html, 'https://site.test/page');
  assert.deepEqual(inline, ['const token = 1;']);
  assert.ok(external.includes('https://site.test/app.js'));
  assert.ok(external.includes('https://cdn.example.net/lib.js'));
});

test('WEB_RULES excludes noisy/server-only rules', () => {
  assert.ok(!WEB_RULES.includes('web/dangerous-innerhtml'));
  assert.ok(!WEB_RULES.includes('js/command-injection'));
  assert.ok(WEB_RULES.includes('secret/aws-access-key'));
});

function fakeSite({ page, scripts }) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url in scripts) return { ok: true, status: 200, text: async () => scripts[url] };
    if (url === page.url) return { ok: true, status: 200, text: async () => page.html };
    return { ok: false, status: 404 };
  };
  return { fetchImpl, calls };
}

test('scanWebsite scans the page, inline scripts, and linked scripts with masked, fingerprinted findings', async () => {
  const page = {
    url: 'https://shop.test/',
    html: `<html><head>
      <script src="https://shop.test/bundle.js"></script>
      <script>const cfg = { key: "${S('AKIA', 'IOSFODNN7EXAMPLE')}" };</script>
      </head><body>ok</body></html>`,
  };
  const scripts = { 'https://shop.test/bundle.js': `const t = "${S('ghp_', 'a'.repeat(36))}"; ${S('eval', '(window.name)')};` };
  const { fetchImpl } = fakeSite({ page, scripts });
  const result = await scanWebsite({ url: 'shop.test', fetchImpl });

  assert.equal(result.url, 'https://shop.test/');
  assert.equal(result.inlineScripts, 1);
  assert.ok(result.findings.some((f) => f.ruleId === 'secret/aws-access-key' && /inline script/.test(f.file)));
  assert.ok(result.findings.some((f) => f.ruleId === 'secret/github-token' && f.file === 'https://shop.test/bundle.js'));
  assert.ok(result.findings.some((f) => f.ruleId === 'js/eval-with-non-literal'));
  assert.ok(!result.findings.some((f) => f.ruleId === 'web/dangerous-innerhtml'));
  // every finding carries a fingerprint (for SARIF) and secrets never leak
  assert.ok(result.findings.every((f) => typeof f.fingerprint === 'string' && f.fingerprint.length === 16));
  assert.ok(!JSON.stringify(result.findings).includes(S('AKIA', 'IOSFODNN7EXAMPLE')));
  assert.ok(!JSON.stringify(result.findings).includes(S('ghp_', 'a'.repeat(36))));
});

test('a secret inside an inline script is reported once, not also under the page', async () => {
  const token = S('AKIA', 'IOSFODNN7EXAMPLE');
  const page = { url: 'https://once.test/', html: `<html><body><script>const k="${token}";</script></body></html>` };
  const { fetchImpl } = fakeSite({ page, scripts: {} });
  const result = await scanWebsite({ url: 'once.test', fetchImpl });
  const awsHits = result.findings.filter((f) => f.ruleId === 'secret/aws-access-key');
  assert.equal(awsHits.length, 1);
  assert.match(awsHits[0].file, /inline script/);
});

test('scanWebsite surfaces an unreachable page clearly', async () => {
  const fetchImpl = async () => ({ ok: false, status: 503 });
  await assert.rejects(() => scanWebsite({ url: 'down.test', fetchImpl }), /status 503/);
});

test('scanWebsite caps the number of linked scripts', async () => {
  const srcs = Array.from({ length: 30 }, (_, i) => `https://many.test/s${i}.js`);
  const page = { url: 'https://many.test/', html: srcs.map((s) => `<script src="${s}"></script>`).join('') };
  const scripts = Object.fromEntries(srcs.map((s) => [s, 'const x = 1;']));
  const { fetchImpl, calls } = fakeSite({ page, scripts });
  const result = await scanWebsite({ url: 'many.test', fetchImpl, limits: { maxScripts: 5, maxFileBytes: 1e6, concurrency: 3 } });
  assert.equal(result.scriptsFound, 30);
  assert.equal(result.scriptsScanned, 5);
  assert.equal(result.truncated, true);
  assert.equal(calls.filter((u) => u.endsWith('.js')).length, 5);
});
