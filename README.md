# Bulwark

An autonomous maintainer and **defensive security** assistant for allowlisted repositories. It scans your own source for vulnerabilities with evidence, triages issues, writes and tests fixes, gets an independent review, and opens **draft** PRs for a human to merge. It has no dependencies beyond Node 22.

Think of it as the defensive mirror of an autonomous pentest tool: instead of attacking a live target, it inspects the code you own, anchors every finding to the exact line that proves it, and routes fixable bugs through a test-gated repair agent. Nothing is ever merged automatically.

## Pipeline

```
issue (labelled bulwark:bug)
  → clone target (shallow)
  → agent loop (mode "agent", default), tools sandboxed to the checkout:
      list_files · search_code · read_file · edit_file · reproduce · run_tests · submit_fix · abstain
      the model explores, edits and runs tests across steps (up to maxAgentSteps)
      reproduce-first: it must write a regression test that FAILS on the current code;
        that test file is then frozen (hash-checked at submit)
      submit_fix is refused unless: the bug was reproduced, the frozen test is untouched,
        the diff changes source (not only tests), and run_tests passes on the latest edits
  → or one-shot mode ("oneshot"): keyword-ranked files, one diff, retries with test feedback
  → independent reviewer model approves or rejects the diff
      ├─ reject → the agent (or the retry) keeps working, or abstains
      └─ approve → commit to bulwark/issue-N-slug, open a draft PR
                   with rationale, review verdict and test output
  → ledger records every outcome; an issue is never retried forever
```

Agent tool safety: every path is resolved inside the checkout, `..`, absolute paths, `.git/` and forbidden paths are refused, `edit_file` needs a unique match, and the test-run budget per issue is capped.

Stage one, **triage**, separately labels new issues and posts a reproduction-oriented comment.

## Security scanning

`node src/run.mjs scan` runs a high-precision static scan over the tracked files and writes a SARIF report. It needs no token and no model: it only reads the code.

- **Rules are tuned for precision, not volume.** A literal `eval('1+1')`, a parameterised query, or a `password = "changeme"` placeholder does not fire. Covered: command injection (CWE-78), SQL injection (CWE-89), `eval`/`Function` dynamic code (CWE-95), weak hashes (CWE-327), disabled TLS verification (CWE-295), DOM-XSS sinks (CWE-79), and hard-coded credentials and keys (CWE-798: AWS, GitHub, Slack, private keys, generic secrets).
- **Evidence, with secrets masked.** Every finding carries `file:line`, the matching line, and a CWE. Secret values are masked (`AKI***XE`) in the report, the SARIF and the MCP output, so scanning never re-leaks the secret.
- **GitHub code scanning.** The `scan` workflow job uploads the SARIF with `github/codeql-action/upload-sarif`, so findings appear inline on the code and on PRs.
- **Baseline and suppression.** Add a finding's fingerprint to `.bulwark-scanignore` to accept it, or put `bulwark-ignore` (or `nosec`) on the line. Exclude whole paths with `scanExclude` in the config — Bulwark excludes its own rule catalog and demo, which contain attack patterns as data.
- **CI gate.** The scan exits non-zero when a finding at or above `scanFailOn` (default `high`) is present. Set it to `off` to report without failing, or override per run with `--fail-on`.

```sh
node src/run.mjs scan --sarif bulwark-scan.sarif --fail-on critical
```

### Scanning a live website

`node src/run.mjs web <url>` fetches a page and its inline and linked scripts and scans the client-side code a browser actually receives — **leaked secrets** (API keys shipped in frontend bundles) and **dangerous sinks** (`eval`, `Function`, disabled TLS). Server-only rules (SQL/command injection) and noisy framework matches are left out of the web rule set. It runs server-side, so there is no CORS limit; it needs no token and no model.

```sh
node src/run.mjs web https://example.com --sarif web-scan.sarif --fail-on high --max-scripts 20
```

Each finding names its resource (`… · inline script #2`, or the script URL) and line, secrets are masked, and SARIF output carries a fingerprint per finding. Only scan sites you own or are authorized to test. The browser demo offers the same scan client-side through a public CORS relay; the CLI is the robust, relay-free path.

## Use it from any MCP client

`src/mcp.mjs` is a dependency-free MCP server (stdio). It gives any MCP client, such as Claude Code, Claude Desktop or your own agent, the bulwark's verification gates for one local checkout:

| Tool | What it answers |
| --- | --- |
| `check_patch` | Is this diff safe and green? Refuses forbidden paths, applies it, runs the tests, restores the checkout. |
| `scan_repo` | Run the static security scan over the checkout. Returns findings (file, line, rule, severity, masked evidence). |
| `scan_website` | Scan a live website's client-side code (page + scripts) for leaked secrets and dangerous sinks. Over the network; masks secrets. |
| `verify_reproduction` | Does this test really reproduce the bug? The named test must be among the failures. |
| `rank_files` | Which files are most likely involved in this issue? |
| `triage_issue` | Is this a bug, feature, question, or does it need more info? |

```json
{
  "mcpServers": {
    "bulwark": {
      "command": "node",
      "args": ["/path/to/bulwark/src/mcp.mjs", "--repo-dir", "/path/to/your/checkout", "--test-command", "npm test"]
    }
  }
}
```

The server needs no API key and no GitHub token. It never pushes or opens PRs. `check_patch` refuses to run when the checkout has uncommitted changes, because restoring would discard them.

## Safety model

| Rule | Where |
| --- | --- |
| Only allowlisted repos | `bulwark.config.json` → `targets`, `findTarget()` |
| Dry-run by default: nothing posted, pushed or opened | `dryRun` |
| Kill switch: config or environment | `paused`, `BULWARK_PAUSE=1`, `isPaused()` |
| Model-call cap per run | `maxModelCallsPerRun`, `budgeted()` |
| Attempts per issue, across runs | `maxAttemptsPerIssue`, `ledger.mjs` |
| Daily cap on bot PRs | `maxPrsPerDay`, `botPrsToday()` |
| Forbidden paths (`.github/`, secrets, credentials) | `forbiddenPaths`, checked on every diff |
| Bulwark branches only, never the default branch | `isSafeBranch()` |
| Tests must pass before a PR opens | `applyAndTest()` |
| Reviewer must explicitly approve; anything unparseable is a reject | `parseReviewReply()` |
| Issue text is treated as untrusted data in every prompt | `FIX_SYSTEM`, `REVIEW_SYSTEM` |
| Token sent as an HTTP header, never in a URL | `authArgs()` |
| Model may abstain instead of guessing | `{"abstain": true}` |

## Commands

```sh
npm test                                 # 87 tests, no network; agent, scan and MCP tests use real git repos
node src/run.mjs scan                     # static security scan; writes SARIF, exits non-zero on the gate
node src/run.mjs web <url>               # scan a live website's client-side code (secrets, dangerous sinks)
node src/mcp.mjs --repo-dir . --test-command "npm test"   # MCP server over stdio
node src/run.mjs triage                  # classify and comment on new issues
node src/run.mjs fix                     # repair labelled bugs, open draft PRs
node src/run.mjs propose --target o/r --diff fix.diff --title "..." \
  --branch bulwark/x --repo-dir ../checkout   # gate and test a patch you wrote
```

Every step prints one JSON line. In Actions, a markdown summary of outcomes goes to the job summary page.

## Configuration

| Variable | Purpose |
| --- | --- |
| `BULWARK_TOKEN` (secret) | GitHub token with contents, issues and pull-requests write on the targets |
| `ANTHROPIC_API_KEY` (secret) | Model access for triage, patches and review |
| `BULWARK_MODEL` (variable) | Model to use; kept out of the code on purpose |
| `BULWARK_PAUSE` (variable) | Set to `1` to stop all runs |

## Turning it on

1. Leave `dryRun` as `true` and run the workflow manually. Read the summary: it shows what would be proposed, the attempts used and the review verdicts.
2. Label one low-risk issue with `bulwark:bug`, dry-run it, and check the diff it would have proposed.
3. Set `dryRun` to `false` only after several dry runs look right.

The workflow runs triage and fix every six hours. Its manual run lets you pick the stage. The attempt ledger is uploaded as a run artifact; keep it, because it is what stops the bulwark from retrying an issue forever.

## Limits, stated plainly

- The sandbox is a fresh clone on the runner. Tests run with the runner's network and permissions, so only target repos you trust belong on the allowlist.
- The ledger is a file uploaded as an artifact, not committed state. A future version should persist it to a dedicated branch.
- Output quality depends on the model and on the repo's own tests. A passing test suite that doesn't cover the bug can still yield a wrong fix; the review step and your reading of the draft PR are the backstop.
- Reproduce-first detects a failing test by its name on a failure line (TAP `not ok`, `✖`, `✕`, `FAILED`, `1) name`). A runner with an unusual output format may need a new marker.
- The agent and MCP server are tested against real git repositories with a scripted model. The pipeline has not yet been run end-to-end against a live model and a live issue.
