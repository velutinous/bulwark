#!/usr/bin/env node
// Usage:
//   node src/run.mjs triage [--config bulwark.config.json]
//   node src/run.mjs fix    [--config bulwark.config.json]
//   node src/run.mjs propose --target owner/repo --diff file.diff --title "..." --branch bulwark/x --repo-dir dir
//   node src/run.mjs web <url> [--sarif file] [--fail-on sev] [--max-scripts n]
// Every step prints one JSON line so the Actions log is an audit trail.
import { readFile, appendFile, rm } from 'node:fs/promises';
const readFileFs = readFile;
import { join } from 'node:path';
import { loadConfig, findTarget } from './config.mjs';
import { GitHub } from './github.mjs';
import { callModel, callModelWithTools } from './llm.mjs';
import { Workspace } from './agent/workspace.mjs';
import { runAgentFix } from './agent/loop.mjs';
import { heuristicCategory, buildTriagePrompt, parseTriageReply, renderComment } from './triage.mjs';
import { verifyProposal } from './propose.mjs';
import { attemptFix } from './fix.mjs';
import { rankFiles, readContext } from './context.mjs';
import { Ledger } from './ledger.mjs';
import { cloneTarget, listTrackedFiles, branchName, commitAndPush } from './git.mjs';
import { renderSummary, renderPrBody, renderScanReport, renderWebReport } from './report.mjs';
import { isPaused, budgeted, BudgetExceeded, withinDailyBudget } from './policy.mjs';
import { scanRepo, meetsGate } from './scan/scanner.mjs';
import { scanWebsite, WEB_LIMITS } from './scan/webscan.mjs';
import { toSarif } from './scan/sarif.mjs';
import { writeFile } from 'node:fs/promises';

const log = (event, data = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const key = a.replace(/^--/, '');
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) { flags[key] = true; } else { flags[key] = next; i++; }
    } else {
      positionals.push(a);
    }
  }
  return { command, flags, positionals };
}

function modelFn(env) {
  return ({ system, user }) => callModel({ apiKey: env.ANTHROPIC_API_KEY, model: env.BULWARK_MODEL, system, user, maxTokens: 4000 });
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
        triage = parseTriageReply(await modelFn(env)(buildTriagePrompt(issue)));
      }
      const body = renderComment(triage);
      if (config.dryRun) {
        log('triage.dry_run', { repo: `${owner}/${repo}`, issue: issue.number, heuristic, triage });
        continue;
      }
      await gh.comment(owner, repo, issue.number, body);
      await gh.addLabels(owner, repo, issue.number, ['bulwark:triaged', `bulwark:${triage.category}`]);
      log('triage.posted', { repo: `${owner}/${repo}`, issue: issue.number, category: triage.category });
    }
  }
}

function labelNames(issue) {
  return (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
}

async function fix(config, gh, env, ledger) {
  const startedAt = new Date().toISOString();
  const results = [];
  let modelCalls = 0;
  const modelCap = config.maxModelCallsPerRun;
  const callModelBudgeted = budgeted(modelFn(env), modelCap, (n) => (modelCalls = n));
  const agentModelBudgeted = budgeted(
    ({ system, messages, tools }) => callModelWithTools({ apiKey: env.ANTHROPIC_API_KEY, model: env.BULWARK_MODEL, system, messages, tools }),
    modelCap,
    (n) => (modelCalls = n),
  );
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  let prsOpened = 0;

  const finish = async () => {
    const summary = renderSummary({ startedAt, dryRun: config.dryRun, results, modelCalls, maxModelCalls: modelCap });
    log('run.summary', { outcomes: results.length, modelCalls });
    if (summaryPath) await appendFile(summaryPath, summary);
  };

  if (isPaused(config, env)) {
    log('run.paused', { reason: 'config.paused or BULWARK_PAUSE is set' });
    results.push({ repo: 'all', number: '-', status: 'paused', detail: 'kill switch is on' });
    return finish();
  }

  const pendingPrsBase = {};
  for (const target of config.targets) {
    const repoName = `${target.owner}/${target.repo}`;
    pendingPrsBase[repoName] = await gh.botPrsToday(target.owner, target.repo);
  }

  try {
    for (const target of config.targets) {
      const { owner, repo, testCommand } = target;
      const repoName = `${owner}/${repo}`;
      const defaultBranch = await gh.defaultBranch(owner, repo);
      const candidates = (await gh.openIssues(owner, repo, config.maxIssuesPerRun * 3)).filter((issue) => {
        const labels = labelNames(issue);
        const wanted = config.fixCategories.some((c) => labels.includes(`bulwark:${c}`));
        return wanted && !labels.includes('bulwark:proposed') && !ledger.isProposed(repoName, issue.number)
          && ledger.attemptsFor(repoName, issue.number) < config.maxAttemptsPerIssue;
      }).slice(0, config.maxIssuesPerRun);

      for (const issue of candidates) {
        const dir = join(config.workDir, `${repo}-${issue.number}`);
        try {
          await rm(dir, { recursive: true, force: true });
          await cloneTarget({ owner, repo, dir, token: env.GITHUB_TOKEN });
          const onEvent = (e) => log('fix.step', { repo: repoName, issue: issue.number, ...e });
          const outcome = config.mode === 'agent'
            ? await runAgentFix({
              issue,
              workspace: new Workspace({ repoDir: dir, forbiddenPaths: config.forbiddenPaths, testCommand }),
              model: agentModelBudgeted,
              reviewer: callModelBudgeted,
              maxSteps: config.maxAgentSteps,
              onEvent,
            })
            : await attemptFix({
              issue,
              repoDir: dir,
              testCommand,
              forbiddenPaths: config.forbiddenPaths,
              context: (await readContext(dir, rankFiles(await listTrackedFiles(dir), issue, config.forbiddenPaths), (p) => readFileFs(p, 'utf8'))).text,
              model: callModelBudgeted,
              reviewer: callModelBudgeted,
              maxAttempts: config.maxAttempts,
              onEvent,
            });

          if (outcome.status !== 'proposed') {
            results.push({ repo: repoName, number: issue.number, status: outcome.status, attempts: outcome.attempts, detail: outcome.reason ?? outcome.history.at(-1)?.reason ?? '' });
            if (!config.dryRun) await ledger.record({ repo: repoName, number: issue.number, status: outcome.status, attempts: outcome.attempts });
            continue;
          }

          const budgetLeft = withinDailyBudget(pendingPrsBase[repoName] + prsOpened, config.maxPrsPerDay);
          if (config.dryRun) {
            results.push({ repo: repoName, number: issue.number, status: 'would_propose', attempts: outcome.attempts, detail: `${outcome.files.join(', ')} · review ${outcome.review.verdict}` });
            continue;
          }
          if (!budgetLeft) {
            results.push({ repo: repoName, number: issue.number, status: 'budget', attempts: outcome.attempts, detail: 'daily PR budget reached' });
            continue;
          }

          const branch = branchName(issue.number, issue.title);
          await commitAndPush({
            dir,
            branch,
            message: `Fix #${issue.number}: ${issue.title}\n\n${outcome.rationale}`,
            token: env.GITHUB_TOKEN,
            authorName: config.authorName,
            authorEmail: config.authorEmail,
          });
          const pr = await gh.createDraftPr(owner, repo, {
            title: `Fix #${issue.number}: ${issue.title}`.slice(0, 200),
            head: branch,
            base: defaultBranch,
            body: renderPrBody({ issue, rationale: outcome.rationale, review: outcome.review, attempts: outcome.attempts, testOutput: outcome.testOutput, files: outcome.files, reproduction: outcome.reproduction }),
          });
          await gh.comment(owner, repo, issue.number, `Bulwark opened a draft PR for review: ${pr.html_url}`);
          await gh.addLabels(owner, repo, issue.number, ['bulwark:proposed']);
          prsOpened += 1;
          await ledger.record({ repo: repoName, number: issue.number, status: 'proposed', attempts: outcome.attempts, pr: pr.html_url });
          results.push({ repo: repoName, number: issue.number, status: 'pr_opened', attempts: outcome.attempts, detail: pr.html_url });
          log('fix.pr_opened', { repo: repoName, issue: issue.number, url: pr.html_url });
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  } catch (err) {
    if (err instanceof BudgetExceeded) {
      log('run.budget_stop', { message: err.message });
      results.push({ repo: 'run', number: '-', status: 'budget_stop', detail: err.message });
    } else {
      throw err;
    }
  }
  await finish();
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
    body: '**Bulwark proposal** (automated). Tests passed locally before this PR was opened. A maintainer must review and merge.',
  });
  log('propose.opened', { target: flags.target, url: pr.html_url });
}

// Static security scan of a local checkout. No GitHub token or model needed.
async function scan(config, flags, env) {
  const repoDir = flags['repo-dir'] ?? process.cwd();
  const result = await scanRepo({ repoDir, exclude: config.scanExclude ?? [] });
  for (const f of result.findings) {
    log('scan.finding', { rule: f.ruleId, severity: f.severity, file: f.file, line: f.line });
  }
  const report = renderScanReport(result);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, report);
  const sarifPath = flags.sarif ?? 'bulwark-scan.sarif';
  await writeFile(sarifPath, JSON.stringify(toSarif(result.findings), null, 2));
  log('scan.done', { files: result.filesScanned, findings: result.findings.length, suppressed: result.suppressed, sarif: sarifPath });

  const gate = flags['fail-on'] ?? config.scanFailOn ?? 'high';
  if (gate !== 'off' && meetsGate(result.findings, gate)) {
    log('scan.gate_failed', { threshold: gate });
    process.exitCode = 2;
  }
}

// Static security scan of a live website's client-side code. No token or model.
async function web(flags, positionals, env) {
  const url = flags.url ?? positionals[0];
  if (!url) throw new Error('usage: web <url> [--sarif file] [--fail-on sev] [--max-scripts n]');
  const limits = { ...WEB_LIMITS, ...(flags['max-scripts'] ? { maxScripts: Number(flags['max-scripts']) } : {}) };
  const fetchImpl = (u) => fetch(u, { redirect: 'follow', headers: { 'user-agent': 'bulwark-scanner' } });

  const result = await scanWebsite({ url, fetchImpl, limits, onProgress: ({ done, total }) => log('web.progress', { done, total }) });
  for (const f of result.findings) log('web.finding', { rule: f.ruleId, severity: f.severity, resource: f.file, line: f.line });

  const report = renderWebReport(result);
  process.stdout.write(`\n${report}\n`);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, report);
  if (flags.sarif) await writeFile(flags.sarif, JSON.stringify(toSarif(result.findings), null, 2));
  log('web.done', { url: result.url, inline: result.inlineScripts, scripts: result.scriptsScanned, findings: result.findings.length, sarif: flags.sarif ?? null });

  const gate = flags['fail-on'] ?? 'high';
  if (gate !== 'off' && meetsGate(result.findings, gate)) {
    log('web.gate_failed', { threshold: gate });
    process.exitCode = 2;
  }
}

async function main() {
  const { command, flags, positionals } = parseArgs(process.argv.slice(2));
  if (command === 'web') return web(flags, positionals, process.env); // needs no repo config
  const config = await loadConfig(flags.config ?? 'bulwark.config.json');
  const gh = () => new GitHub({ token: process.env.GITHUB_TOKEN });
  if (command === 'scan') return scan(config, flags, process.env);
  if (command === 'triage') {
    if (isPaused(config, process.env)) return log('run.paused', {});
    return triage(config, gh(), process.env);
  }
  if (command === 'fix') {
    const ledger = await new Ledger(config.ledgerPath).load();
    return fix(config, gh(), process.env, ledger);
  }
  if (command === 'propose') return propose(config, gh(), flags);
  throw new Error(`unknown command: ${command ?? '(none)'}`);
}

main().catch((err) => {
  log('error', { message: err.message });
  process.exitCode = 1;
});
