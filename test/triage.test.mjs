import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heuristicCategory, parseTriageReply, renderComment } from '../src/triage.mjs';

test('heuristic spots bug reports', () => {
  assert.equal(heuristicCategory({ title: 'App crashes on start', body: '' }), 'bug');
});

test('heuristic spots feature requests and questions', () => {
  assert.equal(heuristicCategory({ title: 'Please add dark mode', body: '' }), 'feature');
  assert.equal(heuristicCategory({ title: 'How do I configure X?', body: '' }), 'question');
});

test('parseTriageReply accepts a clean JSON reply', () => {
  const reply = 'Here you go: {"category":"bug","summary":"Crash on start","reproduction_steps":["run it"],"missing_info":[]}';
  const parsed = parseTriageReply(reply);
  assert.equal(parsed.category, 'bug');
  assert.deepEqual(parsed.reproduction_steps, ['run it']);
});

test('parseTriageReply degrades safely on malformed or hostile replies', () => {
  assert.equal(parseTriageReply('no json here').category, 'needs-info');
  assert.equal(parseTriageReply('{"category":"delete everything"}').category, 'needs-info');
  assert.deepEqual(parseTriageReply('{"category":"bug","reproduction_steps":"not an array"}').reproduction_steps, []);
});

test('renderComment produces a labelled comment', () => {
  const body = renderComment({ category: 'bug', summary: 'Crash', reproduction_steps: ['a'], missing_info: ['Which OS?'] });
  assert.match(body, /Category: `bug`/);
  assert.match(body, /1\. a/);
  assert.match(body, /- Which OS\?/);
});
