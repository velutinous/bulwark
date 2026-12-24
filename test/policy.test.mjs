import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDiffPaths, forbiddenHits, checkProposal, isSafeBranch } from '../src/policy.mjs';

const FORBIDDEN = ['.github/', '.env', 'secrets/', 'credentials'];

test('parseDiffPaths reads both sides of a rename', () => {
  const diff = 'diff --git a/src/old.js b/src/new.js\n--- a/src/old.js\n+++ b/src/new.js\n';
  assert.deepEqual(parseDiffPaths(diff).sort(), ['src/new.js', 'src/old.js']);
});

test('forbiddenHits catches workflow files and secrets', () => {
  assert.deepEqual(forbiddenHits(['.github/workflows/ci.yml'], FORBIDDEN), ['.github/workflows/ci.yml']);
  assert.deepEqual(forbiddenHits(['config/secrets/key.txt'], FORBIDDEN), ['config/secrets/key.txt']);
  assert.deepEqual(forbiddenHits(['src/app.js'], FORBIDDEN), []);
});

test('isSafeBranch refuses the default branch and non-bulwark names', () => {
  assert.equal(isSafeBranch('main', 'main'), false);
  assert.equal(isSafeBranch('feature/x', 'main'), false);
  assert.equal(isSafeBranch('bulwark/fix-typo', 'main'), true);
  assert.equal(isSafeBranch('bulwark/../main', 'main'), false);
});

test('checkProposal collects every refusal reason', () => {
  const reasons = checkProposal({
    paths: ['.github/workflows/x.yml'],
    forbiddenPaths: FORBIDDEN,
    botPrsToday: 2,
    maxPrsPerDay: 2,
    branch: 'main',
    defaultBranch: 'main',
  });
  assert.equal(reasons.length, 3);
});

test('checkProposal allows a clean, in-budget, bulwark branch', () => {
  const reasons = checkProposal({
    paths: ['src/app.js'],
    forbiddenPaths: FORBIDDEN,
    botPrsToday: 0,
    maxPrsPerDay: 2,
    branch: 'bulwark/fix-typo',
    defaultBranch: 'main',
  });
  assert.deepEqual(reasons, []);
});
