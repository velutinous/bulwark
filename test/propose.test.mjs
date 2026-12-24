import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyProposal } from '../src/propose.mjs';

const DIFF = 'diff --git a/src/app.js b/src/app.js\n--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-a\n+b\n';
const base = {
  repoDir: '/unused',
  diff: DIFF,
  testCommand: 'node --test',
  forbiddenPaths: ['.github/'],
  botPrsToday: 0,
  maxPrsPerDay: 2,
  branch: 'steward/test',
  defaultBranch: 'main',
};

test('refuses before touching the repo when policy fails', async () => {
  let called = false;
  const exec = async () => { called = true; return { stdout: '', stderr: '' }; };
  const result = await verifyProposal({ ...base, branch: 'main', exec });
  assert.equal(result.ok, false);
  assert.equal(called, false);
});

test('applies the patch and reports success when tests pass', async () => {
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { stdout: 'ok', stderr: '' }; };
  const dir = await mkdtemp(join(tmpdir(), 'steward-test-'));
  const result = await verifyProposal({ ...base, repoDir: dir, exec });
  assert.equal(result.ok, true);
  assert.ok(calls.some((c) => c.startsWith('git apply --check')));
  assert.ok(calls.some((c) => c === 'node --test'));
});

test('reverts the working tree when tests fail', async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'node') throw Object.assign(new Error('fail'), { stdout: '', stderr: 'not ok' });
    return { stdout: '', stderr: '' };
  };
  const dir = await mkdtemp(join(tmpdir(), 'steward-test-'));
  const result = await verifyProposal({ ...base, repoDir: dir, exec });
  assert.equal(result.ok, false);
  assert.ok(calls.includes('git checkout -- .'));
});
