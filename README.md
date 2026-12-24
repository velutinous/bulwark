# repo-steward

An autonomous maintainer assistant for allowlisted repositories. It triages issues, writes and tests fixes, gets an independent review, and opens **draft** PRs for a human to merge. It has no dependencies beyond Node 22.

## Pipeline

```
issue (labelled steward:bug)
  → clone target (shallow)
  → agent loop (mode "agent", default), tools sandboxed to the checkout:
      list_files · search_code · read_file · edit_file · run_tests · submit_fix · abstain
      the model explores, edits and runs tests across steps (up to maxAgentSteps)
      submit_fix is refused until run_tests passes on the latest edits
  → or one-shot mode ("oneshot"): keyword-ranked files, one diff, retries with test feedback
  → independent reviewer model approves or rejects the diff
      ├─ reject → the agent (or the retry) keeps working, or abstains
      └─ approve → commit to steward/issue-N-slug, open a draft PR
                   with rationale, review verdict and test output
  → ledger records every outcome; an issue is never retried forever
```

Agent tool safety: every path is resolved inside the checkout, `..`, absolute paths, `.git/` and forbidden paths are refused, `edit_file` needs a unique match, and the test-run budget per issue is capped.

Stage one, **triage**, separately labels new issues and posts a reproduction-oriented comment.

## Safety model

| Rule | Where |
| --- | --- |
| Only allowlisted repos | `steward.config.json` → `targets`, `findTarget()` |
| Dry-run by default: nothing posted, pushed or opened | `dryRun` |
| Kill switch: config or environment | `paused`, `STEWARD_PAUSE=1`, `isPaused()` |
| Model-call cap per run | `maxModelCallsPerRun`, `budgeted()` |
| Attempts per issue, across runs | `maxAttemptsPerIssue`, `ledger.mjs` |
| Daily cap on bot PRs | `maxPrsPerDay`, `botPrsToday()` |
| Forbidden paths (`.github/`, secrets, credentials) | `forbiddenPaths`, checked on every diff |
| Steward branches only, never the default branch | `isSafeBranch()` |
| Tests must pass before a PR opens | `applyAndTest()` |
| Reviewer must explicitly approve; anything unparseable is a reject | `parseReviewReply()` |
| Issue text is treated as untrusted data in every prompt | `FIX_SYSTEM`, `REVIEW_SYSTEM` |
| Token sent as an HTTP header, never in a URL | `authArgs()` |
| Model may abstain instead of guessing | `{"abstain": true}` |

## Commands

```sh
npm test                                 # 33 unit tests, no network
node src/run.mjs triage                  # classify and comment on new issues
node src/run.mjs fix                     # repair labelled bugs, open draft PRs
node src/run.mjs propose --target o/r --diff fix.diff --title "..." \
  --branch steward/x --repo-dir ../checkout   # gate and test a patch you wrote
```

Every step prints one JSON line. In Actions, a markdown summary of outcomes goes to the job summary page.

## Configuration

| Variable | Purpose |
| --- | --- |
| `STEWARD_TOKEN` (secret) | GitHub token with contents, issues and pull-requests write on the targets |
| `ANTHROPIC_API_KEY` (secret) | Model access for triage, patches and review |
| `STEWARD_MODEL` (variable) | Model to use; kept out of the code on purpose |
| `STEWARD_PAUSE` (variable) | Set to `1` to stop all runs |

## Turning it on

1. Leave `dryRun` as `true` and run the workflow manually. Read the summary: it shows what would be proposed, the attempts used and the review verdicts.
2. Label one low-risk issue with `steward:bug`, dry-run it, and check the diff it would have proposed.
3. Set `dryRun` to `false` only after several dry runs look right.

The workflow runs triage and fix every six hours. Its manual run lets you pick the stage. The attempt ledger is uploaded as a run artifact; keep it, because it is what stops the steward from retrying an issue forever.

## Limits, stated plainly

- The sandbox is a fresh clone on the runner. Tests run with the runner's network and permissions, so only target repos you trust belong on the allowlist.
- The ledger is a file uploaded as an artifact, not committed state. A future version should persist it to a dedicated branch.
- Output quality depends on the model and on the repo's own tests. A passing test suite that doesn't cover the bug can still yield a wrong fix; the review step and your reading of the draft PR are the backstop.
- This was built and unit-tested with mocked model and Git calls. It has not yet been run end-to-end against a live model and a live issue.
