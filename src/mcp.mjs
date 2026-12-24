#!/usr/bin/env node
// MCP server (stdio, JSON-RPC 2.0, no dependencies). It exposes the bulwark's
// verification gates for one local checkout, so any MCP client can ask:
// "is this patch safe and green?" and "does this test really reproduce the bug?".
// It never pushes, never opens PRs, and always restores the checkout.
//
//   node src/mcp.mjs --repo-dir /path/to/checkout --test-command "node --test"
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseDiffPaths, forbiddenHits } from './policy.mjs';
import { applyAndTest, restore } from './propose.mjs';
import { heuristicCategory } from './triage.mjs';
import { rankFiles } from './context.mjs';
import { Workspace, ToolError } from './agent/workspace.mjs';
import { scanRepo, countBySeverity } from './scan/scanner.mjs';
import { scanWebsite, WEB_LIMITS } from './scan/webscan.mjs';

const run = promisify(execFile);
const DEFAULT_FORBIDDEN = ['.github/', '.env', 'secrets/', 'credentials'];
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'check_patch',
    description: 'Gate a unified diff: refuse forbidden paths, apply it to the checkout, run the test command, then restore the checkout. Returns whether the patch is safe and green.',
    inputSchema: { type: 'object', properties: { diff: { type: 'string', description: 'git-style unified diff' } }, required: ['diff'] },
  },
  {
    name: 'verify_reproduction',
    description: 'Check that an existing test file really reproduces a bug: the named test must fail on the current code. Does not change any files.',
    inputSchema: {
      type: 'object',
      properties: { test_file: { type: 'string' }, test_name: { type: 'string' } },
      required: ['test_file', 'test_name'],
    },
  },
  {
    name: 'scan_repo',
    description: 'Run the static security scan over the checkout and return findings (file, line, rule, severity, evidence). Secrets are masked. Read-only; changes nothing.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'scan_website',
    description: "Fetch a live website's page and scripts and scan the client-side code for leaked secrets and dangerous sinks (eval, Function, disabled TLS). Secrets are masked. Reads over the network; changes nothing. Only scan sites you are authorized to test.",
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'website URL (http/https)' }, max_scripts: { type: 'number', description: 'cap on linked scripts to fetch' } },
      required: ['url'],
    },
  },
  {
    name: 'rank_files',
    description: 'Given an issue title and body, return the tracked files most likely to be involved.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'] },
  },
  {
    name: 'triage_issue',
    description: 'Classify an issue as bug, feature, question or needs-info with a fast heuristic.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'] },
  },
];

const text = (value, isError = false) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

export function createServer({ repoDir, testCommand, forbiddenPaths = DEFAULT_FORBIDDEN, exec = run, fetchImpl = globalThis.fetch }) {
  let busy = Promise.resolve(); // checkout-mutating tools run one at a time

  const handlers = {
    async check_patch({ diff }) {
      if (typeof diff !== 'string' || !diff.includes('diff --git')) return text('diff must be a git-style unified diff', true);
      const paths = parseDiffPaths(diff);
      const hits = forbiddenHits(paths, forbiddenPaths);
      if (hits.length) return text({ verdict: 'refused', reason: 'touches forbidden paths', paths: hits });
      // Restoring uses git checkout and git clean, so never run on uncommitted work.
      const { stdout: dirty } = await exec('git', ['status', '--porcelain'], { cwd: repoDir });
      if (dirty.trim()) return text({ verdict: 'refused', reason: 'the checkout has uncommitted changes; commit or stash them first' });
      const result = await applyAndTest({ repoDir, diff, testCommand, exec });
      if (result.ok) await restore(repoDir, exec);
      return text({
        verdict: result.ok ? 'green' : result.stage === 'apply' ? 'does_not_apply' : 'tests_failed',
        files: paths,
        output: result.output.slice(-2000),
        checkout: 'restored',
      });
    },

    async verify_reproduction({ test_file, test_name }) {
      const ws = new Workspace({ repoDir, forbiddenPaths, testCommand, exec });
      try {
        await ws.reproduce({ test_file, test_name });
        return text({ reproduced: true, test_file: ws.reproduction.file, test_name, output: ws.lastTestOutput.slice(-1500) });
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        return text({ reproduced: false, reason: err.message, output: ws.lastTestOutput.slice(-1500) });
      }
    },

    async scan_repo() {
      const result = await scanRepo({ repoDir, forbiddenPaths, exec });
      return text({
        files_scanned: result.filesScanned,
        counts: countBySeverity(result.findings),
        findings: result.findings.map((f) => ({ rule: f.ruleId, severity: f.severity, cwe: f.cwe, file: f.file, line: f.line, evidence: f.snippet, fingerprint: f.fingerprint })),
      });
    },

    async scan_website({ url, max_scripts }) {
      try {
        const limits = max_scripts ? { ...WEB_LIMITS, maxScripts: Number(max_scripts) } : WEB_LIMITS;
        const result = await scanWebsite({ url, fetchImpl, limits });
        return text({
          url: result.url,
          inline_scripts: result.inlineScripts,
          scripts_scanned: result.scriptsScanned,
          scripts_found: result.scriptsFound,
          truncated: result.truncated,
          counts: countBySeverity(result.findings),
          findings: result.findings.map((f) => ({ rule: f.ruleId, severity: f.severity, cwe: f.cwe, resource: f.file, line: f.line, evidence: f.snippet, fingerprint: f.fingerprint })),
        });
      } catch (err) {
        return text({ error: err.message }, true);
      }
    },

    async rank_files({ title, body }) {
      const { stdout } = await exec('git', ['ls-files'], { cwd: repoDir });
      const files = stdout.split('\n').filter(Boolean);
      return text({ files: rankFiles(files, { title, body }, forbiddenPaths).slice(0, 15) });
    },

    async triage_issue({ title, body }) {
      return text({ category: heuristicCategory({ title, body }) });
    },
  };

  // Handles one JSON-RPC message. Returns a response object, or null for notifications.
  return async function handle(msg) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'invalid request');
    if (msg.id === undefined) return null; // notification

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'bulwark', version: '0.3.0' },
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const handler = handlers[msg.params?.name];
        if (!handler) return fail(-32602, `unknown tool: ${msg.params?.name}`);
        const job = busy.then(() => handler(msg.params.arguments ?? {}));
        busy = job.catch(() => {});
        try {
          return reply(await job);
        } catch (err) {
          return reply(text(`tool failed: ${err.message}`, true));
        }
      }
      default:
        return fail(-32601, `method not found: ${msg.method}`);
    }
  };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) flags[argv[i].replace(/^--/, '')] = argv[i + 1];
  return flags;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const repoDir = flags['repo-dir'] ?? process.cwd();
  const testCommand = flags['test-command'] ?? 'node --test';
  const handle = createServer({ repoDir, testCommand });
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      continue;
    }
    const response = await handle(msg);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
