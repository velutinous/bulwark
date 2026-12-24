import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/mcp.mjs';

const run = promisify(execFile);
const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.js';\n";
const GOOD = 'diff --git a/src/add.js b/src/add.js\n--- a/src/add.js\n+++ b/src/add.js\n@@ -1 +1 @@\n-export const add = (a, b) => a - b;\n+export const add = (a, b) => a + b;\n';
const BAD = GOOD.replace('a + b', 'a * b');

async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-test-'));
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'test'));
  await writeFile(join(dir, 'src', 'add.js'), 'export const add = (a, b) => a - b;\n');
  await writeFile(join(dir, 'test', 'add.test.mjs'), `${HEAD}test('adds zero', () => assert.equal(add(4, 0), 4));\ntest('adds two numbers', () => assert.equal(add(2, 3), 5));\n`);
  await run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await run('git', ['add', '-A'], { cwd: dir });
  await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

const call = async (handle, name, args, id = 1) => {
  const res = await handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  return { res, data: JSON.parse(res.result.content[0].text) };
};

test('initialize, tools/list, ping, notifications and unknown methods', async () => {
  const handle = createServer({ repoDir: '/unused', testCommand: 'node --test' });
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'bulwark');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['check_patch', 'verify_reproduction', 'scan_repo', 'scan_website', 'rank_files', 'triage_issue']);
  assert.deepEqual((await handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handle({ jsonrpc: '2.0', id: 4, method: 'nope' })).error.code, -32601);
  assert.equal((await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
});

test('check_patch: green for a real fix, tests_failed for a wrong one, checkout restored both times', async () => {
  const dir = await makeRepo();
  const handle = createServer({ repoDir: dir, testCommand: 'node --test' });
  assert.equal((await call(handle, 'check_patch', { diff: GOOD })).data.verdict, 'green');
  assert.equal((await call(handle, 'check_patch', { diff: BAD })).data.verdict, 'tests_failed');
  assert.equal(await readFile(join(dir, 'src', 'add.js'), 'utf8'), 'export const add = (a, b) => a - b;\n');
  const { stdout } = await run('git', ['status', '--porcelain'], { cwd: dir });
  assert.equal(stdout, '');
  await rm(dir, { recursive: true, force: true });
});

test('check_patch refuses forbidden paths and a dirty checkout, without touching it', async () => {
  const dir = await makeRepo();
  const handle = createServer({ repoDir: dir, testCommand: 'node --test' });
  const forbidden = 'diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml\n--- a\n+++ b\n';
  assert.equal((await call(handle, 'check_patch', { diff: forbidden })).data.reason, 'touches forbidden paths');
  await writeFile(join(dir, 'notes.txt'), 'my unsaved work');
  const dirty = (await call(handle, 'check_patch', { diff: GOOD })).data;
  assert.equal(dirty.verdict, 'refused');
  assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'my unsaved work');
  await rm(dir, { recursive: true, force: true });
});

test('verify_reproduction: true for the failing test, false for the passing one', async () => {
  const dir = await makeRepo();
  const handle = createServer({ repoDir: dir, testCommand: 'node --test' });
  assert.equal((await call(handle, 'verify_reproduction', { test_file: 'test/add.test.mjs', test_name: 'adds two numbers' })).data.reproduced, true);
  const no = (await call(handle, 'verify_reproduction', { test_file: 'test/add.test.mjs', test_name: 'adds zero' })).data;
  assert.equal(no.reproduced, false);
  assert.match(no.reason, /not among the failures/);
  await rm(dir, { recursive: true, force: true });
});

test('rank_files and triage_issue answer from the checkout', async () => {
  const dir = await makeRepo();
  const handle = createServer({ repoDir: dir, testCommand: 'node --test' });
  assert.equal((await call(handle, 'rank_files', { title: 'bug in src/add.js' })).data.files[0], 'src/add.js');
  assert.equal((await call(handle, 'triage_issue', { title: 'App crashes on start' })).data.category, 'bug');
  await rm(dir, { recursive: true, force: true });
});

test('scan_website scans a live site through an injected fetch, masking secrets', async () => {
  const T = (...p) => p.join('');
  const page = `<html><head><script src="https://x.test/app.js"></script>`
    + `<script>const k="${T('AKIA', 'IOSFODNN7EXAMPLE')}";</script></head></html>`;
  const app = `${T('eval', '(location.hash)')};`;
  const fetchImpl = async (url) => {
    if (url === 'https://x.test/app.js') return { ok: true, status: 200, text: async () => app };
    if (url === 'https://x.test/') return { ok: true, status: 200, text: async () => page };
    return { ok: false, status: 404 };
  };
  const handle = createServer({ repoDir: '/unused', testCommand: 'node --test', fetchImpl });
  const { data } = await call(handle, 'scan_website', { url: 'x.test' });
  assert.equal(data.url, 'https://x.test/');
  assert.ok(data.findings.some((f) => f.rule === 'secret/aws-access-key' && /inline script/.test(f.resource)));
  assert.ok(data.findings.some((f) => f.rule === 'js/eval-with-non-literal' && f.resource === 'https://x.test/app.js'));
  assert.ok(!JSON.stringify(data).includes(T('AKIA', 'IOSFODNN7EXAMPLE')));

  const bad = await call(handle, 'scan_website', { url: 'nope' }, 2);
  assert.equal(bad.res.result.isError, true);
});

test('speaks newline-delimited JSON-RPC over real stdio', async () => {
  const server = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [server, '--repo-dir', tmpdir()], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  child.stdin.write('this is not json\n');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.equal(lines[1].error.code, -32700);
  assert.equal(lines[2].result.tools.length, 6);
});
