import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFixReply, parseReviewReply, attemptFix } from '../src/fix.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = mkdtempSync(join(tmpdir(), 'fix-test-'));

const DIFF = 'diff --git a/src/app.js b/src/app.js\n--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-a\n+b\n';
const ISSUE = { number: 7, title: 'Crash on start', body: 'It crashes.' };
const FORBIDDEN = ['.github/', 'secrets/'];

test('parseFixReply handles abstain, patch, invalid and malformed replies', () => {
  assert.equal(parseFixReply('{"abstain": true, "reason": "no repro"}').kind, 'abstain');
  const patch = parseFixReply(JSON.stringify({ abstain: false, rationale: 'r', diff: DIFF }));
  assert.equal(patch.kind, 'patch');
  assert.equal(parseFixReply('{"abstain": false, "diff": "not a diff"}').kind, 'invalid');
  assert.equal(parseFixReply('no json').kind, 'invalid');
  assert.equal(parseFixReply('{broken').kind, 'invalid');
});

test('parseReviewReply rejects anything that is not an explicit approve', () => {
  assert.equal(parseReviewReply('{"verdict":"approve","notes":"ok"}').verdict, 'approve');
  assert.equal(parseReviewReply('{"verdict":"yes"}').verdict, 'reject');
  assert.equal(parseReviewReply('garbage').verdict, 'reject');
});

test('abstain stops the loop immediately', async () => {
  let calls = 0;
  const result = await attemptFix({
    issue: ISSUE, repoDir: REPO, testCommand: 'node --test', forbiddenPaths: FORBIDDEN, context: '',
    model: async () => { calls++; return '{"abstain": true, "reason": "unclear"}'; },
    reviewer: async () => '{"verdict":"approve"}', maxAttempts: 3, exec: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(result.status, 'abstained');
  assert.equal(calls, 1);
});

test('a failing test feeds its output into the next attempt, then succeeds', async () => {
  // REPO is a real temp directory so the patch file can be written.
  const prompts = [];
  let testRuns = 0;
  const exec = async (cmd) => {
    if (cmd === 'node') {
      testRuns++;
      if (testRuns === 1) throw Object.assign(new Error('x'), { stdout: '', stderr: 'AssertionError: expected b' });
    }
    return { stdout: 'all good', stderr: '' };
  };
  const result = await attemptFix({
    issue: ISSUE, repoDir: REPO, testCommand: 'node --test', forbiddenPaths: FORBIDDEN, context: 'CTX',
    model: async ({ user }) => { prompts.push(user); return JSON.stringify({ abstain: false, rationale: 'fix', diff: DIFF }); },
    reviewer: async () => '{"verdict":"approve","notes":"looks right"}', maxAttempts: 3, exec,
  });
  assert.equal(result.status, 'proposed');
  assert.equal(result.attempts, 2);
  assert.match(prompts[1], /AssertionError: expected b/);
});

test('a reviewer rejection is not proposed and triggers a retry', async () => {
  let reviews = 0;
  const result = await attemptFix({
    issue: ISSUE, repoDir: REPO, testCommand: 'node --test', forbiddenPaths: FORBIDDEN, context: '',
    model: async () => JSON.stringify({ abstain: false, rationale: 'r', diff: DIFF }),
    reviewer: async () => { reviews++; return JSON.stringify({ verdict: reviews === 1 ? 'reject' : 'approve', notes: 'n' }); },
    maxAttempts: 3, exec: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(result.status, 'proposed');
  assert.equal(result.attempts, 2);
});

test('patches touching forbidden paths are refused without running tests', async () => {
  let ran = false;
  const forbiddenDiff = 'diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml\n--- a\n+++ b\n';
  const result = await attemptFix({
    issue: ISSUE, repoDir: REPO, testCommand: 'node --test', forbiddenPaths: FORBIDDEN, context: '',
    model: async () => JSON.stringify({ abstain: false, rationale: 'r', diff: forbiddenDiff }),
    reviewer: async () => '{"verdict":"approve"}', maxAttempts: 2,
    exec: async () => { ran = true; return { stdout: '', stderr: '' }; },
  });
  assert.equal(result.status, 'exhausted');
  assert.equal(ran, false);
});

test('gives up after maxAttempts', async () => {
  const result = await attemptFix({
    issue: ISSUE, repoDir: REPO, testCommand: 'node --test', forbiddenPaths: FORBIDDEN, context: '',
    model: async () => 'nonsense',
    reviewer: async () => '{"verdict":"approve"}', maxAttempts: 2, exec: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(result.status, 'exhausted');
  assert.equal(result.attempts, 2);
});
