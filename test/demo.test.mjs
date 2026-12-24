import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanText as real } from '../src/scan/scanner.mjs';
import { scanText as browser, countBySeverity } from '../demo/scanner.browser.js';

// Pieces joined at runtime so this file carries no statically matchable token.
const S = (...p) => p.join('');
const sample = [
  `export const run = (i) => ${S('eval', '(i)')};`,
  S('execSync', '(`rm -rf ${dir}`)'),
  S('db.', 'query', '(`select * from u where id=${id}`)'),
  S('createHash', "('md5')"),
  `const key = "${S('AKIA', 'IOSFODNN7EXAMPLE')}";`,
  `const password = "${S('Sup3r', 'S3cret!')}";`,
  'export const safe = (a, b) => a + b;',
].join('\n');

// The demo must produce the same findings as the shipped scanner, so the
// browser page never understates or overstates what CI would report.
test('demo scanner matches src/scan on rule, severity, line and column', () => {
  // Compare as sets: src/scan returns rule order (scanRepo sorts the aggregate),
  // the demo sorts for display. Same findings is what matters.
  const key = (f) => `${f.ruleId}:${f.line}:${f.column}`;
  const strip = (f) => ({ ruleId: f.ruleId, severity: f.severity, cwe: f.cwe, line: f.line, column: f.column, snippet: f.snippet });
  const a = real('a.js', sample).map(strip).sort((x, y) => key(x).localeCompare(key(y)));
  const b = browser('a.js', sample).map(strip).sort((x, y) => key(x).localeCompare(key(y)));
  assert.deepEqual(b, a);
  assert.ok(a.length >= 6);
});

test('demo scanner masks secrets in its evidence too', () => {
  const findings = browser('a.js', sample);
  assert.ok(!JSON.stringify(findings).includes(S('AKIA', 'IOSFODNN7EXAMPLE')));
  assert.ok(!JSON.stringify(findings).includes('Sup3rS3cret!'));
});

test('demo countBySeverity agrees and a clean file yields nothing', () => {
  assert.deepEqual(browser('a.js', 'export const add = (a, b) => a + b;\n'), []);
  const counts = countBySeverity(browser('a.js', sample));
  assert.ok(counts.critical >= 1 && counts.high >= 1);
});
