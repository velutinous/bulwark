// The agent's only window onto a repository. Every path is checked here, so the
// model cannot read or write outside the checkout, touch .git, or reach forbidden paths.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, access } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { forbiddenHits, parseDiffPaths } from '../policy.mjs';

const run = promisify(execFile);

export const LIMITS = {
  readBytes: 40000,
  searchLines: 80,
  listEntries: 400,
  fileBytes: 200000,
  outputChars: 4000,
  testTimeoutMs: 5 * 60 * 1000,
};

export const TOOL_DEFS = [
  {
    name: 'list_files',
    description: 'List tracked files. Optionally keep only paths containing a substring.',
    input_schema: { type: 'object', properties: { contains: { type: 'string' } } },
  },
  {
    name: 'search_code',
    description: 'Search tracked files for a fixed string. Returns file:line matches (capped).',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'read_file',
    description: 'Read a file, optionally only lines start_line..end_line (1-based, inclusive). Lines are numbered.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
      required: ['path'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace exactly one occurrence of old_string with new_string. Fails if old_string is missing or appears more than once. An empty old_string creates a new file.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'reproduce',
    description: 'Lock in a regression test that reproduces the bug. The test file must already exist and the test must FAIL now, with its name in the test output. Call this before editing source code. The test file cannot change after this.',
    input_schema: {
      type: 'object',
      properties: { test_file: { type: 'string' }, test_name: { type: 'string' } },
      required: ['test_file', 'test_name'],
    },
  },
  {
    name: 'run_tests',
    description: 'Run the repository test command on the current edits and return pass/fail with the output tail.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'submit_fix',
    description: 'Submit the current edits for independent review. Only valid after run_tests has passed on the latest edits.',
    input_schema: { type: 'object', properties: { rationale: { type: 'string' } }, required: ['rationale'] },
  },
  {
    name: 'abstain',
    description: 'Stop safely when the issue lacks detail or the fix is not clear enough to make with confidence.',
    input_schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
];

export class ToolError extends Error {}

// How common runners mark a failing test on the line that names it
// (TAP "not ok", node/vitest "✖", jest "✕", pytest "FAILED", mocha "1) name").
const FAILURE_MARK = /(^|\s)(not ok|✖|✗|✕|×|FAIL(ED)?|failed|\d+\))(\s|:|$)/;

export class Workspace {
  constructor({ repoDir, forbiddenPaths, testCommand, exec = run }) {
    this.repoDir = repoDir;
    this.forbiddenPaths = forbiddenPaths;
    this.testCommand = testCommand;
    this.exec = exec;
    this.testsPassedOnCurrentEdits = false;
    this.lastTestOutput = '';
    this.testRuns = 0;
    this.edits = 0;
    this.reproduction = null; // { file, name, hash } once the bug is locked in by a failing test
  }

  static isTestPath(p) {
    return /(^|\/)(test|tests|__tests__)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p);
  }

  static hash(text) {
    return createHash('sha256').update(text).digest('hex');
  }

  // Runs the suite and requires the named test to fail. Then freezes that test file.
  async reproduce({ test_file, test_name }) {
    if (this.reproduction) throw new ToolError('the bug is already reproduced');
    const { rel, full } = this.safePath(test_file);
    if (!Workspace.isTestPath(rel)) throw new ToolError(`${rel} is not a test file (use test/ or *.test.*)`);
    if (!test_name) throw new ToolError('test_name is required');
    const content = await readFile(full, 'utf8').catch(() => { throw new ToolError(`${rel} does not exist; create it first`); });
    if (!content.includes(test_name)) throw new ToolError(`test_name "${test_name}" does not appear in ${rel}`);

    const result = await this.runTests();
    if (result.ok) throw new ToolError('the suite passes, so this test does not capture the bug yet');
    const failed = result.output.split('\n').some((line) => line.includes(test_name) && FAILURE_MARK.test(line));
    if (!failed) {
      throw new ToolError(`the suite fails, but "${test_name}" is not among the failures; the bug is not reproduced by this test`);
    }
    this.reproduction = { file: rel, name: test_name, hash: Workspace.hash(content) };
    return `bug reproduced: "${test_name}" fails in ${rel}. Now fix the source and run the tests.`;
  }

  // Returns a reason string if the submission must be refused, or null if it may proceed.
  async submitBlocker(diffPaths) {
    if (!this.reproduction) return 'call reproduce with a failing regression test before submitting';
    const { file, hash } = this.reproduction;
    const content = await readFile(resolve(this.repoDir, file), 'utf8').catch(() => null);
    if (content === null || Workspace.hash(content) !== hash) return `the reproduction test ${file} was changed or removed after reproduce`;
    if (!diffPaths.some((p) => !Workspace.isTestPath(p))) return 'the diff changes only tests; the fix must change source code';
    if (!this.testsPassedOnCurrentEdits) return 'run_tests must pass on your latest edits before submit_fix';
    return null;
  }

  // Returns a normalised repo-relative path or throws ToolError.
  safePath(input) {
    if (typeof input !== 'string' || input.trim() === '') throw new ToolError('path is required');
    const p = input.trim().replace(/^\.\//, '');
    if (isAbsolute(p) || p.split(/[\\/]/).includes('..')) throw new ToolError(`path escapes the repository: ${input}`);
    if (p === '.git' || p.startsWith('.git/')) throw new ToolError('the .git directory is off limits');
    if (forbiddenHits([p], this.forbiddenPaths).length) throw new ToolError(`path is forbidden by policy: ${input}`);
    const full = resolve(this.repoDir, p);
    if (relative(this.repoDir, full).startsWith('..')) throw new ToolError(`path escapes the repository: ${input}`);
    return { rel: p, full };
  }

  async listFiles({ contains } = {}) {
    const { stdout } = await this.exec('git', ['ls-files'], { cwd: this.repoDir });
    let files = stdout.split('\n').filter(Boolean);
    if (contains) files = files.filter((f) => f.includes(contains));
    const shown = files.slice(0, LIMITS.listEntries);
    return shown.join('\n') + (files.length > shown.length ? `\n... ${files.length - shown.length} more` : '');
  }

  async searchCode({ query }) {
    if (!query) throw new ToolError('query is required');
    try {
      const { stdout } = await this.exec('git', ['grep', '-n', '-F', '-I', '--', query], { cwd: this.repoDir, maxBuffer: 8 * 1024 * 1024 });
      const lines = stdout.split('\n').filter(Boolean);
      const shown = lines.slice(0, LIMITS.searchLines);
      return shown.join('\n') + (lines.length > shown.length ? `\n... ${lines.length - shown.length} more matches` : '');
    } catch (err) {
      if (err.code === 1) return 'no matches';
      throw err;
    }
  }

  async readFile({ path, start_line, end_line }) {
    const { rel, full } = this.safePath(path);
    const text = await readFile(full, 'utf8').catch(() => { throw new ToolError(`cannot read ${rel}`); });
    if (text.includes('\u0000')) throw new ToolError(`${rel} is binary`);
    const lines = text.split('\n');
    const from = Math.max(1, start_line ?? 1);
    const to = Math.min(lines.length, end_line ?? lines.length);
    const numbered = lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n');
    if (numbered.length > LIMITS.readBytes) {
      throw new ToolError(`${rel} section is ${numbered.length} bytes; read a smaller line range`);
    }
    return numbered;
  }

  async editFile({ path, old_string, new_string }) {
    const { rel, full } = this.safePath(path);
    if (typeof old_string !== 'string' || typeof new_string !== 'string') throw new ToolError('old_string and new_string must be strings');
    if (new_string.length > LIMITS.fileBytes) throw new ToolError('new_string is too large');

    if (old_string === '') {
      if (await access(full).then(() => true, () => false)) throw new ToolError(`${rel} already exists; give old_string to edit it`);
      await writeFile(full, new_string);
    } else {
      const text = await readFile(full, 'utf8').catch(() => { throw new ToolError(`cannot read ${rel}`); });
      const count = text.split(old_string).length - 1;
      if (count === 0) throw new ToolError(`old_string not found in ${rel}`);
      if (count > 1) throw new ToolError(`old_string appears ${count} times in ${rel}; include more context so it is unique`);
      await writeFile(full, text.replace(old_string, () => new_string));
    }
    this.edits += 1;
    this.testsPassedOnCurrentEdits = false;
    return `edited ${rel}`;
  }

  async runTests() {
    const [cmd, ...args] = this.testCommand.split(' ');
    let ok;
    let output;
    try {
      // A target's `node --test` must not think it is a child of another test run.
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const { stdout, stderr } = await this.exec(cmd, args, { cwd: this.repoDir, timeout: LIMITS.testTimeoutMs, env });
      ok = true;
      output = `${stdout}${stderr}`;
    } catch (err) {
      ok = false;
      output = `${err.stdout ?? ''}${err.stderr ?? err.message ?? ''}`;
    }
    this.testRuns += 1;
    this.testsPassedOnCurrentEdits = ok;
    this.lastTestOutput = output.slice(-LIMITS.outputChars);
    return { ok, output, text: `tests ${ok ? 'PASSED' : 'FAILED'}\n${this.lastTestOutput}` };
  }

  // Full diff of everything the agent changed, including new files.
  async diff() {
    await this.exec('git', ['add', '-A'], { cwd: this.repoDir });
    const { stdout } = await this.exec('git', ['diff', '--cached', '--no-color'], { cwd: this.repoDir, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  }

  // Undo all agent changes, including new untracked files.
  async reset() {
    await this.exec('git', ['reset', '-q'], { cwd: this.repoDir });
    await this.exec('git', ['checkout', '--', '.'], { cwd: this.repoDir });
    await this.exec('git', ['clean', '-fdq', '--', '.'], { cwd: this.repoDir });
    this.testsPassedOnCurrentEdits = false;
  }

  // Dispatches a model tool call (other than submit_fix and abstain, which the loop handles).
  async execute(name, input) {
    switch (name) {
      case 'list_files': return this.listFiles(input);
      case 'search_code': return this.searchCode(input);
      case 'read_file': return this.readFile(input);
      case 'edit_file': return this.editFile(input);
      case 'run_tests': {
        if (this.testRuns >= 8) throw new ToolError('test-run budget for this issue is spent');
        return (await this.runTests()).text;
      }
      case 'reproduce': {
        if (this.testRuns >= 8) throw new ToolError('test-run budget for this issue is spent');
        return this.reproduce(input);
      }
      default: throw new ToolError(`unknown tool: ${name}`);
    }
  }

  diffPaths(diff) {
    return parseDiffPaths(diff);
  }
}
