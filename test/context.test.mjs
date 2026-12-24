import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankFiles, pathsMentioned, readContext, tokenize } from '../src/context.mjs';

const FILES = ['src/parser.js', 'src/render.js', 'test/parser.test.js', 'README.md', '.github/workflows/ci.yml', 'secrets/key.txt'];

test('tokenize keeps meaningful words and drops stopwords', () => {
  const t = tokenize('The parser crashes when input is empty');
  assert.ok(t.includes('parser') && t.includes('crashes') && t.includes('empty'));
  assert.ok(!t.includes('the'));
});

test('files named in the issue rank first', () => {
  const ranked = rankFiles(FILES, { title: 'bug', body: 'see src/render.js line 10' }, ['.github/', 'secrets/']);
  assert.equal(ranked[0], 'src/render.js');
});

test('forbidden and non-matching files are excluded', () => {
  const ranked = rankFiles(FILES, { title: 'parser crash', body: '' }, ['.github/', 'secrets/']);
  assert.ok(ranked.includes('src/parser.js'));
  assert.ok(!ranked.some((f) => f.startsWith('.github/') || f.startsWith('secrets/')));
});

test('pathsMentioned matches suffixes of tracked paths', () => {
  assert.deepEqual(pathsMentioned('check parser.js', ['src/parser.js']), ['src/parser.js']);
});

test('readContext respects the byte budget and skips binary files', async () => {
  const store = { 'd/a.js': 'x'.repeat(100), 'd/b.js': 'y'.repeat(100), 'd/bin': 'a\u0000b' };
  const readFile = async (p) => { if (!(p in store)) throw new Error('nope'); return store[p]; };
  const out = await readContext('d', ['a.js', 'b.js', 'bin'], async (p) => readFile(p), 150);
  assert.equal(out.files, 1);
  assert.match(out.text, /FILE: a\.js/);
});
