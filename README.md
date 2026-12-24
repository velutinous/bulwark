# repo-steward

A small, dependency-free agent that works through issues in allowlisted repositories.

- **Triage:** classifies each open issue with a heuristic, then asks a model for a summary, reproduction steps and questions for the reporter. Results are posted as a comment and labelled.
- **Propose:** takes a diff, checks it against guardrails, applies it to a local checkout, runs the target's tests, and only then opens a **draft** PR on a `steward/*` branch. Failing patches are reverted.

It never merges, never pushes to the default branch, and never touches forbidden paths (workflows, secrets, credentials).

## Safety model

| Rule | Where it lives |
| --- | --- |
| Only allowlisted repos | `steward.config.json` → `targets`, `findTarget()` |
| `dryRun` on by default | `steward.config.json` → `dryRun` |
| Daily cap on bot PRs | `maxPrsPerDay`, `botPrsToday()` |
| Forbidden paths (`.github/`, secrets) | `forbiddenPaths`, `forbiddenHits()` |
| Steward branches only, never default | `isSafeBranch()` |
| Tests must pass before a PR opens | `verifyProposal()` |
| Model output parsed defensively | `parseTriageReply()` |

## Usage

```sh
npm test                       # unit tests, no network
node src/run.mjs triage        # dry-run by default: logs what it would do
node src/run.mjs propose --target owner/repo --diff fix.diff \
  --title "Fix typo" --branch steward/fix-typo --repo-dir ../target-checkout
```

Environment variables:

- `GITHUB_TOKEN`: token with issues and pull-requests write access to the targets.
- `ANTHROPIC_API_KEY`: needed only when `dryRun` is `false` for model-written triage.
- `STEWARD_MODEL`: the model to use for triage. Set it as a repository variable, not in code.

## Turning it on

1. Keep `dryRun` as `true` and run the workflow manually. Read the JSON log.
2. Set `dryRun` to `false` only after the output looks right for a few issues.

The scheduled workflow is `.github/workflows/steward.yml`. It runs every six hours.

## Status

This is a pilot. Triage and the propose gate are covered by unit tests. The end-to-end path (a model writing a diff, then `propose` opening a PR) has not yet been run against a live repository.
