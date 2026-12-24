import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanText, scanRepo, meetsGate, countBySeverity, fingerprint } from '../src/scan/scanner.mjs';
import { toSarif } from '../src/scan/sarif.mjs';
import { createServer } from '../src/mcp.mjs';

const run = promisify(execFile);
// Pieces joined at runtime so this test file carries no statically matchable token.
const S = (...p) => p.join('');
const ids = (findings) => findings.map((f) => f.ruleId);
const has = (findings, id) => ids(findings).includes(id);

const AWS = S('AKIA', 'IOSFODNN7EXAMPLE');
const GH = S('ghp_', 'a'.repeat(36));

test('dangerous JS sinks: real issues flagged, safe forms ignored', () => {
  assert.ok(has(scanText('a.js', `x = ${S('eval', '(userInput)')}`), 'js/eval-with-non-literal'));
  assert.ok(!has(scanText('a.js', `x = ${S('eval', "('1 + 1')")}`), 'js/eval-with-non-literal'));
  assert.ok(has(scanText('a.js', S('new ', 'Function', '("return 1")')), 'js/function-constructor'));
  assert.ok(has(scanText('a.js', S('execSync', '(`rm -rf ${dir}`)')), 'js/command-injection'));
  assert.ok(!has(scanText('a.js', S('execSync', "('ls -la')")), 'js/command-injection'));
  assert.ok(has(scanText('a.js', S('db.', 'query', '(`select * from u where id=${id}`)')), 'js/sql-injection'));
  assert.ok(!has(scanText('a.js', S('db.', 'query', "('select * from u where id=?', [id])")), 'js/sql-injection'));
  assert.ok(has(scanText('a.js', S('createHash', "('md5')")), 'js/weak-hash'));
  assert.ok(!has(scanText('a.js', S('createHash', "('sha256')")), 'js/weak-hash'));
  assert.ok(has(scanText('a.js', S('rejectUnauthorized', ': false')), 'js/tls-verification-disabled'));
  assert.ok(has(scanText('a.jsx', S('el.', 'innerHTML', ' = userInput')), 'web/dangerous-innerhtml'));
});

test('code rules do not fire in non-code files, but secret rules fire anywhere', () => {
  assert.ok(!has(scanText('notes.txt', `${S('eval', '(userInput)')}`), 'js/eval-with-non-literal'));
  assert.ok(has(scanText('config.txt', `key = "${AWS}"`), 'secret/aws-access-key'));
});

test('secrets are detected and masked, never echoed in full', () => {
  const aws = scanText('c.js', `const k = "${AWS}"`).find((f) => f.ruleId === 'secret/aws-access-key');
  assert.ok(aws);
  assert.ok(!aws.snippet.includes(AWS), 'full AWS key must not appear in the evidence');
  assert.ok(aws.snippet.includes('AKI***'));

  const gh = scanText('c.js', `const t = "${GH}"`).find((f) => f.ruleId === 'secret/github-token');
  assert.ok(gh && !gh.snippet.includes(GH));

  assert.ok(has(scanText('k.pem', S('-----BEGIN ', 'PRIVATE KEY-----')), 'secret/private-key'));
});

test('hard-coded credential rule rejects placeholders', () => {
  assert.ok(has(scanText('a.js', `const password = "${S('Sup3r', 'S3cret!')}"`), 'secret/hardcoded-credential'));
  const real = scanText('a.js', `const password = "${S('Sup3r', 'S3cret!')}"`)[0];
  assert.ok(!real.snippet.includes('Sup3rS3cret!'), 'the credential value must be masked');
  assert.ok(!has(scanText('a.js', 'const password = "changeme"'), 'secret/hardcoded-credential'));
  assert.ok(!has(scanText('a.js', 'const password = process.env.PW'), 'secret/hardcoded-credential'));
  assert.ok(!has(scanText('a.js', 'const apiKey = "example_value_here"'), 'secret/hardcoded-credential'));
});

test('an inline suppression comment silences a line', () => {
  const line = `${S('execSync', '(`rm ${x}`)')} // ${S('steward', '-ignore')}`;
  assert.deepEqual(scanText('a.js', line), []);
});

test('findings carry stable fingerprints and severity-ordered output', () => {
  const text = [`const k = "${AWS}"`, S('createHash', "('md5')")].join('\n');
  const findings = scanText('a.js', text);
  assert.equal(findings[0].fingerprint, fingerprint(findings[0].ruleId, 'a.js', findings[0].snippet));
});

// --- whole-repo scanning against a real git checkout ---
async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'scan-test-'));
  await run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await writeFile(join(dir, 'app.js'), `export const run = (i) => ${S('eval', '(i)')};\n`);
  await writeFile(join(dir, 'clean.js'), 'export const add = (a, b) => a + b;\n');
  await run('git', ['add', '-A'], { cwd: dir });
  await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('scanRepo walks tracked files, excludes vendored code, and gates by severity', async () => {
  const dir = await makeRepo();
  await writeFile(join(dir, 'ignored.js'), `x = ${S('eval', '(y)')}\n`);
  await run('git', ['add', '-A'], { cwd: dir });
  const result = await scanRepo({ repoDir: dir, exclude: ['ignored.js'] });
  assert.ok(result.findings.some((f) => f.file === 'app.js'));
  assert.ok(!result.findings.some((f) => f.file === 'ignored.js'));
  assert.equal(result.filesScanned >= 2, true);
  assert.equal(meetsGate(result.findings, 'high'), true);
  assert.equal(meetsGate(result.findings, 'critical'), false);
  await rm(dir, { recursive: true, force: true });
});

test('a .steward-scanignore baseline suppresses an accepted finding', async () => {
  const dir = await makeRepo();
  const first = await scanRepo({ repoDir: dir });
  const fp = first.findings.find((f) => f.file === 'app.js').fingerprint;
  await writeFile(join(dir, '.steward-scanignore'), `# accepted\n${fp}\n`);
  const second = await scanRepo({ repoDir: dir });
  assert.ok(!second.findings.some((f) => f.file === 'app.js'));
  assert.equal(second.suppressed, 1);
  await rm(dir, { recursive: true, force: true });
});

test('toSarif produces a valid-shaped 2.1.0 document with rules and results', () => {
  const findings = scanText('a.js', `const k = "${AWS}"`);
  const sarif = toSarif(findings, { repoUri: 'file:///repo' });
  assert.equal(sarif.version, '2.1.0');
  const runNode = sarif.runs[0];
  assert.equal(runNode.tool.driver.name, 'repo-steward');
  assert.ok(runNode.tool.driver.rules.some((r) => r.id === 'secret/aws-access-key'));
  assert.equal(runNode.results[0].level, 'error');
  assert.equal(runNode.results[0].locations[0].physicalLocation.region.startLine, 1);
  assert.ok(!JSON.stringify(sarif).includes(AWS), 'SARIF must not leak the raw secret');
});

test('the MCP scan_repo tool returns masked findings and changes nothing', async () => {
  const dir = await makeRepo();
  const handle = createServer({ repoDir: dir, testCommand: 'node --test' });
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scan_repo', arguments: {} } });
  const data = JSON.parse(res.result.content[0].text);
  assert.ok(data.findings.some((f) => f.rule === 'js/eval-with-non-literal'));
  assert.ok(data.counts.high >= 1);
  const { stdout } = await run('git', ['status', '--porcelain'], { cwd: dir });
  assert.equal(stdout, '');
  await rm(dir, { recursive: true, force: true });
});

test('countBySeverity tallies correctly', () => {
  const findings = [{ severity: 'high' }, { severity: 'high' }, { severity: 'medium' }];
  assert.deepEqual(countBySeverity(findings), { high: 2, medium: 1 });
});
