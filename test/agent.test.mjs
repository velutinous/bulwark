import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace, ToolError } from '../src/agent/workspace.mjs';
import { runAgentFix } from '../src/agent/loop.mjs';

const run = promisify(execFile);
const FORBIDDEN = ['.github/', '.env', 'secrets/', 'credentials'];

// A real git repo with one buggy function and a test that catches it.
async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-test-'));
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'test'));
  await mkdir(join(dir, '.github'));
  await writeFile(join(dir, 'src', 'add.js'), 'export const add = (a, b) => a - b;\n');
  await writeFile(join(dir, 'test', 'add.test.mjs'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.js';\ntest('adds', () => assert.equal(add(2, 3), 5));\n");
  await writeFile(join(dir, '.github', 'ci.yml'), 'name: ci\n');
  await run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await run('git', ['add', '-A'], { cwd: dir });
  await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const reply = (...blocks) => ({ content: blocks });
const scripted = (responses) => {
  const seen = [];
  let i = 0;
  const model = async ({ messages }) => {
    seen.push(messages.at(-1));
    if (i >= responses.length) throw new Error('script exhausted');
    return responses[i++];
  };
  return { model, seen };
};
const approve = async () => JSON.stringify({ verdict: 'approve', notes: 'fixes the subtraction' });
const ISSUE = { number: 5, title: 'add returns wrong result', body: 'add(2,3) gives -1' };

test('workspace refuses paths that escape, touch .git, or hit policy', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  await assert.rejects(ws.readFile({ path: '../etc/passwd' }), ToolError);
  await assert.rejects(ws.readFile({ path: '/etc/passwd' }), ToolError);
  await assert.rejects(ws.readFile({ path: '.git/config' }), ToolError);
  await assert.rejects(ws.readFile({ path: '.github/ci.yml' }), ToolError);
  await assert.rejects(ws.editFile({ path: '.github/ci.yml', old_string: 'ci', new_string: 'x' }), ToolError);
  await rm(dir, { recursive: true, force: true });
});

test('edit_file needs a unique match and refuses to overwrite on create', async () => {
  const dir = await makeRepo();
  await writeFile(join(dir, 'src', 'dup.js'), 'x\nx\n');
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  await assert.rejects(ws.editFile({ path: 'src/dup.js', old_string: 'x', new_string: 'y' }), /appears 2 times/);
  await assert.rejects(ws.editFile({ path: 'src/add.js', old_string: '', new_string: 'z' }), /already exists/);
  await assert.rejects(ws.editFile({ path: 'src/add.js', old_string: 'nope', new_string: 'z' }), /not found/);
  await rm(dir, { recursive: true, force: true });
});

test('read_file numbers lines and honours a range', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  assert.equal(await ws.readFile({ path: 'src/add.js', start_line: 1, end_line: 1 }), '1: export const add = (a, b) => a - b;');
  await rm(dir, { recursive: true, force: true });
});

test('search_code finds matches and reports no matches cleanly', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  assert.match(await ws.searchCode({ query: 'add =' }), /src\/add\.js:1:/);
  assert.equal(await ws.searchCode({ query: 'zzz-not-there' }), 'no matches');
  await rm(dir, { recursive: true, force: true });
});

test('the agent fixes the bug end-to-end: search, read, edit, test, submit', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  const { model, seen } = scripted([
    reply(toolUse('1', 'search_code', { query: 'export const add' })),
    reply(toolUse('2', 'read_file', { path: 'src/add.js' })),
    reply(toolUse('3', 'edit_file', { path: 'src/add.js', old_string: 'a - b', new_string: 'a + b' })),
    reply(toolUse('4', 'run_tests', {})),
    reply(toolUse('5', 'submit_fix', { rationale: 'subtraction should be addition' })),
  ]);
  const result = await runAgentFix({ issue: ISSUE, workspace: ws, model, reviewer: approve, maxSteps: 10 });
  assert.equal(result.status, 'proposed');
  assert.match(result.diff, /\+export const add = \(a, b\) => a \+ b;/);
  assert.deepEqual(result.files, ['src/add.js']);
  assert.equal(result.attempts, 5);
  // Tool results must be fed back to the model with matching ids.
  const lastResults = seen[4].content;
  assert.equal(lastResults[0].tool_use_id, '4');
  assert.match(lastResults[0].content, /tests PASSED/);
  await rm(dir, { recursive: true, force: true });
});

test('submit is refused until tests pass on the latest edits', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  const { model, seen } = scripted([
    reply(toolUse('1', 'edit_file', { path: 'src/add.js', old_string: 'a - b', new_string: 'a + b' })),
    reply(toolUse('2', 'submit_fix', { rationale: 'untested' })),
    reply(toolUse('3', 'abstain', { reason: 'giving up' })),
  ]);
  const result = await runAgentFix({ issue: ISSUE, workspace: ws, model, reviewer: approve, maxSteps: 5 });
  assert.equal(result.status, 'abstained');
  const refusal = seen[2].content[0];
  assert.equal(refusal.is_error, true);
  assert.match(refusal.content, /run_tests must pass/);
  await rm(dir, { recursive: true, force: true });
});

test('a reviewer rejection keeps the loop going, and the agent can still abstain', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  const { model } = scripted([
    reply(toolUse('1', 'edit_file', { path: 'src/add.js', old_string: 'a - b', new_string: 'a + b' })),
    reply(toolUse('2', 'run_tests', {})),
    reply(toolUse('3', 'submit_fix', { rationale: 'r' })),
    reply(toolUse('4', 'abstain', { reason: 'reviewer disagrees' })),
  ]);
  const result = await runAgentFix({
    issue: ISSUE, workspace: ws, model, maxSteps: 6,
    reviewer: async () => JSON.stringify({ verdict: 'reject', notes: 'too broad' }),
  });
  assert.equal(result.status, 'abstained');
  await rm(dir, { recursive: true, force: true });
});

test('a reply with no tool call is nudged, and the loop stops at maxSteps', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  const { model, seen } = scripted([
    { content: [{ type: 'text', text: 'thinking...' }] },
    { content: [{ type: 'text', text: 'still thinking' }] },
  ]);
  const result = await runAgentFix({ issue: ISSUE, workspace: ws, model, reviewer: approve, maxSteps: 2 });
  assert.equal(result.status, 'exhausted');
  assert.match(seen[1].content, /must call a tool/);
  await rm(dir, { recursive: true, force: true });
});

test('a bad tool call returns an error result instead of crashing the run', async () => {
  const dir = await makeRepo();
  const ws = new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
  const { model, seen } = scripted([
    reply(toolUse('1', 'read_file', { path: '../../secret' })),
    reply(toolUse('2', 'abstain', { reason: 'cannot read' })),
  ]);
  await runAgentFix({ issue: ISSUE, workspace: ws, model, reviewer: approve, maxSteps: 3 });
  const err = seen[1].content[0];
  assert.equal(err.is_error, true);
  assert.match(err.content, /escapes the repository/);
  await rm(dir, { recursive: true, force: true });
});
