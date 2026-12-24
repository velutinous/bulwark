import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRepo, isScannable, scanGitHubRepo, LIMITS } from '../demo/github-scan.js';

const S = (...p) => p.join(''); // keep tokens non-literal

test('parseRepo accepts owner/repo, URLs, and /tree/<branch>', () => {
  assert.deepEqual(parseRepo('velutinous/bulwark'), { owner: 'velutinous', repo: 'bulwark', branch: null });
  assert.deepEqual(parseRepo('https://github.com/velutinous/bulwark'), { owner: 'velutinous', repo: 'bulwark', branch: null });
  assert.deepEqual(parseRepo('github.com/velutinous/bulwark.git'), { owner: 'velutinous', repo: 'bulwark', branch: null });
  assert.deepEqual(parseRepo('https://github.com/a/b/tree/dev'), { owner: 'a', repo: 'b', branch: 'dev' });
  assert.throws(() => parseRepo('not a repo'), /owner\/name/);
  assert.throws(() => parseRepo(''), /owner\/name/);
});

test('isScannable excludes vendored dirs, binaries, and oversize files', () => {
  assert.equal(isScannable('src/app.js', 100), true);
  assert.equal(isScannable('node_modules/x/index.js', 100), false);
  assert.equal(isScannable('dist/bundle.min.js', 100), false);
  assert.equal(isScannable('logo.png', 100), false);
  assert.equal(isScannable('big.js', LIMITS.maxFileBytes + 1), false);
});

// A fake GitHub: a repo with a default branch, a tree, and raw file bodies.
function fakeGitHub({ defaultBranch = 'main', files, truncated = false }) {
  const calls = { api: 0, raw: 0 };
  const fetchImpl = async (url) => {
    if (url.endsWith(`/repos/o/r`)) { calls.api++; return { ok: true, status: 200, json: async () => ({ default_branch: defaultBranch }) }; }
    if (url.includes('/git/trees/')) {
      calls.api++;
      return { ok: true, status: 200, json: async () => ({ truncated, tree: Object.entries(files).map(([path, body]) => ({ type: 'blob', path, size: body.length })) }) };
    }
    const m = url.match(/raw\.githubusercontent\.com\/o\/r\/[^/]+\/(.+)$/);
    if (m) {
      calls.raw++;
      const path = decodeURIComponent(m[1]);
      return path in files ? { ok: true, status: 200, text: async () => files[path] } : { ok: false, status: 404 };
    }
    throw new Error('unexpected url ' + url);
  };
  return { fetchImpl, calls };
}

test('scanGitHubRepo resolves the default branch, scans files, and aggregates findings', async () => {
  const files = {
    'src/app.js': `export const r = (i) => ${S('eval', '(i)')};`,
    'src/clean.js': 'export const add = (a, b) => a + b;',
    'config.yml': `key: "${S('AKIA', 'IOSFODNN7EXAMPLE')}"`,
    'node_modules/dep/index.js': `${S('eval', '(x)')}`,
  };
  const { fetchImpl, calls } = fakeGitHub({ files });
  const progress = [];
  const result = await scanGitHubRepo({ owner: 'o', repo: 'r', fetchImpl, onProgress: (p) => progress.push(p) });

  assert.equal(result.ref, 'main');
  assert.equal(result.filesScanned, 3, 'node_modules file excluded');
  assert.ok(result.findings.some((f) => f.file === 'src/app.js' && f.ruleId === 'js/eval-with-non-literal'));
  assert.ok(result.findings.some((f) => f.file === 'config.yml' && f.ruleId === 'secret/aws-access-key'));
  assert.ok(!result.findings.some((f) => f.file.startsWith('node_modules/')));
  // secret stays masked even when scanning a remote repo
  assert.ok(!JSON.stringify(result.findings).includes(S('AKIA', 'IOSFODNN7EXAMPLE')));
  assert.equal(calls.api, 2);               // repo + tree
  assert.equal(progress.at(-1).done, 3);
});

test('scanGitHubRepo skips the default-branch lookup when a branch is given', async () => {
  const { fetchImpl, calls } = fakeGitHub({ files: { 'a.js': 'const x = 1;' } });
  const result = await scanGitHubRepo({ owner: 'o', repo: 'r', branch: 'dev', fetchImpl });
  assert.equal(result.ref, 'dev');
  assert.equal(calls.api, 1);               // tree only
});

test('scanGitHubRepo caps the file count and reports truncation', async () => {
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.js`, 'const x = 1;']));
  const { fetchImpl } = fakeGitHub({ files });
  const result = await scanGitHubRepo({ owner: 'o', repo: 'r', fetchImpl, limits: { maxFiles: 3, maxFileBytes: 200000, concurrency: 2 } });
  assert.equal(result.filesScanned, 3);
  assert.equal(result.filesTotal, 5);
  assert.equal(result.truncated, true);
});

test('scanGitHubRepo surfaces 404 and rate-limit errors clearly', async () => {
  const notFound = async () => ({ ok: false, status: 404 });
  await assert.rejects(() => scanGitHubRepo({ owner: 'o', repo: 'r', fetchImpl: notFound }), /not found/);
  const limited = async () => ({ ok: false, status: 403 });
  await assert.rejects(() => scanGitHubRepo({ owner: 'o', repo: 'r', fetchImpl: limited }), /rate limit/);
});
