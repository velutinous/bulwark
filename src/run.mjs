#!/usr/bin/env node
// Usage:
//   node src/run.mjs triage [--config steward.config.json]
//   node src/run.mjs propose --target owner/repo --diff path/to/file.diff --title "..." --branch steward/slug --repo-dir path
// Every step prints one JSON line so the GitHub Action log is easy to audit.
import { readFile } from 'node:fs/promises';
import { loadConfig, findTarget } from './config.mjs';
import { GitHub } from './github.mjs';
import { callModel } from './llm.mjs';
import { heuristicCategory, buildTriagePrompt, parseTriageReply, renderComment } from './triage.mjs';
import { verifyProposal } from './propose.mjs';

const log = (event, data = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
  return { command, flags };
}

async function triage(config, gh, env) {
  const useModel = !config.dryRun && Boolean(env.ANTHROPIC_API_KEY);
  for (const target of config.targets) {
    const { owner, repo } = target;
    const issues = await gh.openIssues(owner, repo, config.maxIssuesPerRun);
    for (const issue of issues) {
      const heuristic = heuristicCategory(issue);
      let triage = { category: heuristic, summary: '', reproduction_steps: [], missing_info: [] };
      if (useModel) {
        const prompt = buildTriagePrompt(issue);
        const reply = await callModel({ apiKey: env.ANTHROPIC_API_KEY, model: env.STEWARD_MODEL, ...prompt });
        triage = parseTriageReply(reply);
      }
      const body = renderComment(triage);
      if (config.dryRun) {
        log('triage.dry_run', { repo: `${owner}/${repo}`, issue: issue.number, heuristic, triage });
        continue;
      }
      await gh.comment(owner, repo, issue.number, body);
      await gh.addLabels(owner, repo, issue.number, ['steward:triaged', `steward:${triage.category}`]);
      log('triage.posted', { repo: `${owner}/${repo}`, issue: issue.number, category: triage.category });
    }
  }
}

async function propose(config, gh, flags) {
  const target = findTarget(config, flags.target ?? '');
  const diff = await readFile(flags.diff, 'utf8');
  const defaultBranch = await gh.defaultBranch(target.owner, target.repo);
  const botPrsToday = await gh.botPrsToday(target.owner, target.repo);

  const result = await verifyProposal({
    repoDir: flags['repo-dir'],
    diff,
    testCommand: target.testCommand,
    forbiddenPaths: config.forbiddenPaths,
    botPrsToday,
    maxPrsPerDay: config.maxPrsPerDay,
    branch: flags.branch,
    defaultBranch,
  });
  if (!result.ok) {
    log('propose.refused', { reasons: result.reasons, output: result.output.slice(-1000) });
    process.exitCode = 1;
    return;
  }
  if (config.dryRun) {
    log('propose.dry_run', { target: flags.target, branch: flags.branch, tests: 'passed' });
    return;
  }
  const pr = await gh.createDraftPr(target.owner, target.repo, {
    title: flags.title,
    head: flags.branch,
    base: defaultBranch,
    body: '**Steward proposal** (automated). Tests passed locally before this PR was opened. A maintainer must review and merge.',
  });
  log('propose.opened', { target: flags.target, url: pr.html_url });
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const config = await loadConfig(flags.config ?? 'steward.config.json');
  const gh = new GitHub({ token: process.env.GITHUB_TOKEN });
  if (command === 'triage') return triage(config, gh, process.env);
  if (command === 'propose') return propose(config, gh, flags);
  throw new Error(`unknown command: ${command ?? '(none)'}`);
}

main().catch((err) => {
  log('error', { message: err.message });
  process.exitCode = 1;
});
