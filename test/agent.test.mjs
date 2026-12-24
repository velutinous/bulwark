import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace, ToolError } from '../src/agent/workspace.mjs';
import { runAgentFix } from '../src/agent/loop.mjs';

const run = promisify(execFile);
const FORBIDDEN = ['.github/', '.env', 'secrets/', 'credentials'];
const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.js';\n";
const NAME = 'regression: add(2,3) is 5';
const REGRESS = `${HEAD}test('${NAME}', () => assert.equal(add(2, 3), 5));\n`;

// A real git repo with one buggy function. The existing test does not catch the bug.
async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'agent-test-'));
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'test'));
  await mkdir(join(dir, '.github'));
  await writeFile(join(dir, 'src', 'add.js'), 'export const add = (a, b) => a - b;\n');
  await writeFile(join(dir, 'test', 'add.test.mjs'), `${HEAD}test('adds zero', () => assert.equal(add(4, 0), 4));\n`);
  await writeFile(join(dir, '.github', 'ci.yml'), 'name: ci\n');
  await run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  await run('git', ['add', '-A'], { cwd: dir });
  await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

const newWs = (dir) => new Workspace({ repoDir: dir, forbiddenPaths: FORBIDDEN, testCommand: 'node --test' });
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

const writeRegress = reply(toolUse('r1', 'edit_file', { path: 'test/regress.test.mjs', old_string: '', new_string: REGRESS }));
const reproduce = reply(toolUse('r2', 'reproduce', { test_file: 'test/regress.test.mjs', test_name: NAME }));
const fixSource = reply(toolUse('f1', 'edit_file', { path: 'src/add.js', old_string: 'a - b', new_string: 'a + b' }));
const runTests = reply(toolUse('t1', 'run_tests', {}));
const submitFix = reply(toolUse('s1', 'submit_fix', { rationale: 'subtraction should be addition' }));
const abstain = reply(toolUse('a1', 'abstain', { reason: 'stopping' }));

test('workspace refuses paths that escape, touch .git, or hit policy', async () => {
  const dir = await makeRepo();
  const ws = newWs(dir);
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
  const ws = newWs(dir);
  await assert.rejects(ws.editFile({ path: 'src/dup.js', old_string: 'x', new_string: 'y' }), /appears 2 times/);
  await assert.rejects(ws.editFile({ path: 'src/add.js', old_string: '', new_string: 'z' }), /already exists/);
  await assert.rejects(ws.editFile({ path: 'src/add.js', old_string: 'nope', new_string: 'z' }), /not found/);
  await rm(dir, { recursive: true, force: true });
});

test('read_file numbers lines and honours a range', async () => {
  const dir = await makeRepo();
  assert.equal(await newWs(dir).readFile({ path: 'src/add.js', start_line: 1, end_line: 1 }), '1: export const add = (a, b) => a - b;');
  await rm(dir, { recursive: true, force: true });
});

test('search_code finds matches and reports no matches cleanly', async () => {
  const dir = await makeRepo();
  const ws = newWs(dir);
  assert.match(await ws.searchCode({ query: 'add =' }), /src\/add\.js:1:/);
  assert.equal(await ws.searchCode({ query: 'zzz-not-there' }), 'no matches');
  await rm(dir, { recursive: true, force: true });
});

test('reproduce refuses a test that passes, a non-test path, and a test that is not the failure', async () => {
  const dir = await makeRepo();
  const ws = newWs(dir);
  await ws.editFile({ path: 'test/pass.test.mjs', old_string: '', new_string: `${HEAD}test('passes anyway', () => assert.equal(add(1, 0), 1));\n` });
  await assert.rejects(ws.reproduce({ test_file: 'test/pass.test.mjs', test_name: 'passes anyway' }), /does not capture the bug/);
  await assert.rejects(ws.reproduce({ test_file: 'src/add.js', test_name: 'add' }), /not a test file/);
  // Another test fails, but the named one passes: that is not a reproduction.
  await ws.editFile({ path: 'test/regress.test.mjs', old_string: '', new_string: REGRESS });
  await assert.rejects(ws.reproduce({ test_file: 'test/pass.test.mjs', test_name: 'passes anyway' }), /not among the failures/);
  assert.equal(ws.reproduction, null);
  await rm(dir, { recursive: true, force: true });
});

test('the agent reproduces the bug, fixes it and submits: red to green', async () => {
  const dir = await makeRepo();
  const ws = newWs(dir);
  const { model, seen } = scripted([
    reply(toolUse('1', 'search_code', { query: 'export const add' })),
    writeRegress, reproduce, fixSource, runTests, submitFix,
  ]);
  const result = await runAgentFix({ issue: ISSUE, workspace: ws, model, reviewer: approve, maxSteps: 10 });
  assert.equal(result.status, 'proposed');
  assert.match(result.diff, /\+export const add = \(a, b\) => a \+ b;/);
  assert.deepEqual(result.files.sort(), ['src/add.js', 'test/regress.test.mjs']);
  assert.equal(result.reproduction.name, NAME);
  // Tool results are fed back with matching ids: the reproduce call reported red, run_tests green.
  assert.match(seen[3].content[0].content, /bug reproduced/);
  assert.equal(seen[5].content[0].tool_use_id, 't1');
  assert.match(seen[5].content[0].content, /tests PASSED/);
  await rm(dir, { recursive: true, force: true });
});

test('submit is refused without a reproduction', async () => {
  const dir = await makeRepo();
  const { model, seen } = scripted([fixSource, runTests, submitFix, abstain]);
  const result = await runAgentFix({ issue: ISSUE, workspace: newWs(dir), model, reviewer: approve, maxSteps: 6 });
  assert.equal(result.status, 'abstained');
  assert.equal(seen[3].content[0].is_error, true);
  assert.match(seen[3].content[0].content, /call reproduce/);
  await rm(dir, { recursive: true, force: true });
});

test('submit is refused when the frozen regression test was changed', async () => {
  const dir = await makeRepo();
  const weaken = reply(toolUse('w1', 'edit_file', { path: 'test/regress.test.mjs', old_string: 'add(2, 3), 5', new_string: 'add(2, 3), -1' }));
  const { model, seen } = scripted([writeRegress, reproduce, weaken, runTests, submitFix, abstain]);
  const result = await runAgentFix({ issue: ISSUE, workspace: newWs(dir), model, reviewer: approve, maxSteps: 8 });
  assert.equal(result.status, 'abstained');
  assert.match(seen[5].content[0].content, /changed or removed after reproduce/);
  await rm(dir, { recursive: true, force: true });
});

test('submit is refused when the diff changes only tests, or tests are not green', async () => {
  const dir = await makeRepo();
  const { model, seen } = scripted([writeRegress, reproduce, submitFix, fixSource, submitFix, abstain]);
  const result = await runAgentFix({ issue: ISSUE, workspace: newWs(dir), model, reviewer: approve, maxSteps: 8 });
  assert.equal(result.status, 'abstained');
  assert.match(seen[3].content[0].content, /changes only tests/);
  assert.match(seen[5].content[0].content, /run_tests must pass/);
  await rm(dir, { recursive: true, force: true });
});

test('a reviewer rejection keeps the loop going, and the agent can still abstain', async () => {
  const dir = await makeRepo();
  const { model, seen } = scripted([writeRegress, reproduce, fixSource, runTests, submitFix, abstain]);
  const result = await runAgentFix({
    issue: ISSUE, workspace: newWs(dir), model, maxSteps: 8,
    reviewer: async () => JSON.stringify({ verdict: 'reject', notes: 'too broad' }),
  });
  assert.equal(result.status, 'abstained');
  assert.match(seen[5].content[0].content, /Rejected by independent review: too broad/);
  await rm(dir, { recursive: true, force: true });
});

test('a reply with no tool call is nudged, and the loop stops at maxSteps', async () => {
  const dir = await makeRepo();
  const { model, seen } = scripted([
    { content: [{ type: 'text', text: 'thinking...' }] },
    { content: [{ type: 'text', text: 'still thinking' }] },
  ]);
  const result = await runAgentFix({ issue: ISSUE, workspace: newWs(dir), model, reviewer: approve, maxSteps: 2 });
  assert.equal(result.status, 'exhausted');
  assert.match(seen[1].content, /must call a tool/);
  await rm(dir, { recursive: true, force: true });
});

test('a bad tool call returns an error result instead of crashing the run', async () => {
  const dir = await makeRepo();
  const { model, seen } = scripted([reply(toolUse('1', 'read_file', { path: '../../secret' })), abstain]);
  await runAgentFix({ issue: ISSUE, workspace: newWs(dir), model, reviewer: approve, maxSteps: 3 });
  assert.equal(seen[1].content[0].is_error, true);
  assert.match(seen[1].content[0].content, /escapes the repository/);
  await rm(dir, { recursive: true, force: true });
});
