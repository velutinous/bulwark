import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile as readFileFs, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/ledger.mjs';
import { renderSummary, renderPrBody } from '../src/report.mjs';
import { branchName, authArgs } from '../src/git.mjs';
import { isPaused, budgeted, BudgetExceeded } from '../src/policy.mjs';

test('ledger persists attempts and remembers proposals across loads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
  const path = join(dir, 'state', 'ledger.jsonl');
  const a = await new Ledger(path).load();
  await a.record({ repo: 'o/r', number: 3, status: 'exhausted', attempts: 3 });
  await a.record({ repo: 'O/R', number: 4, status: 'proposed', attempts: 1 });
  const b = await new Ledger(path).load();
  assert.equal(b.attemptsFor('o/r', 3), 1);
  assert.equal(b.isProposed('o/r', 4), true);
  assert.equal(b.isProposed('o/r', 3), false);
  await rm(dir, { recursive: true, force: true });
});

test('ledger starts empty when no file exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
  const l = await new Ledger(join(dir, 'missing.jsonl')).load();
  assert.equal(l.entries.length, 0);
  await rm(dir, { recursive: true, force: true });
});

test('kill switch from config or environment', () => {
  assert.equal(isPaused({ paused: true }, {}), true);
  assert.equal(isPaused({ paused: false }, { STEWARD_PAUSE: '1' }), true);
  assert.equal(isPaused({ paused: false }, {}), false);
});

test('budgeted wrapper stops at the cap', async () => {
  const call = budgeted(async () => 'ok', 2);
  await call({});
  await call({});
  await assert.rejects(() => call({}), BudgetExceeded);
});

test('branch names are safe and steward-prefixed', () => {
  assert.equal(branchName(12, 'Crash on start!!'), 'steward/issue-12-crash-on-start');
  assert.equal(branchName(1, '!!!'), 'steward/issue-1-fix');
});

test('the token travels as a header, never in a URL', () => {
  const args = authArgs('ghp_secret');
  assert.ok(args.join(' ').includes('extraheader'));
  assert.ok(!args.join(' ').includes('x-access-token:ghp_secret@'));
});

test('summary table escapes pipes and renders counts', () => {
  const md = renderSummary({
    startedAt: 'now', dryRun: true, modelCalls: 3, maxModelCalls: 40,
    results: [{ repo: 'o/r', number: 1, status: 'would_propose', attempts: 2, detail: 'a|b' }],
  });
  assert.match(md, /would_propose 1/);
  assert.match(md, /a\\\|b/);
});

test('PR body links the issue and includes the review verdict', () => {
  const body = renderPrBody({
    issue: { number: 9 }, rationale: 'fix it', review: { verdict: 'approve', notes: 'ok' },
    attempts: 2, testOutput: 'pass', files: ['src/a.js'],
  });
  assert.match(body, /Closes #9/);
  assert.match(body, /Independent review:\*\* approve/);
});
