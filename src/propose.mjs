import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDiffPaths, checkProposal } from './policy.mjs';

const run = promisify(execFile);

// Applies a diff to a checkout and runs the test command. On failure the
// working tree is restored. On success the change is left applied.
export async function applyAndTest({ repoDir, diff, testCommand, exec = run, timeoutMs = 5 * 60 * 1000 }) {
  const patchFile = join(repoDir, '.bulwark-proposal.diff');
  await writeFile(patchFile, diff);
  try {
    try {
      await exec('git', ['apply', '--check', patchFile], { cwd: repoDir });
    } catch (err) {
      return { ok: false, stage: 'apply', output: String(err.stderr ?? err.message).slice(0, 4000) };
    }
    await exec('git', ['apply', patchFile], { cwd: repoDir });
  } finally {
    await rm(patchFile, { force: true });
  }

  const [cmd, ...args] = testCommand.split(' ');
  try {
    // A target's `node --test` must not think it is a child of another test run.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const { stdout, stderr } = await exec(cmd, args, { cwd: repoDir, timeout: timeoutMs, env });
    return { ok: true, stage: 'test', output: `${stdout}${stderr}`.slice(-4000) };
  } catch (err) {
    await restore(repoDir, exec);
    return { ok: false, stage: 'test', output: `${err.stdout ?? ''}${err.stderr ?? ''}`.slice(-4000) };
  }
}

// Discards every change in the checkout, including files the patch created.
export async function restore(repoDir, exec = run) {
  await exec('git', ['checkout', '--', '.'], { cwd: repoDir });
  await exec('git', ['clean', '-fd', '--', '.'], { cwd: repoDir });
}

// Single-proposal gate used by the manual `propose` command.
export async function verifyProposal({ repoDir, diff, testCommand, forbiddenPaths, botPrsToday, maxPrsPerDay, branch, defaultBranch, exec = run }) {
  const paths = parseDiffPaths(diff);
  const reasons = checkProposal({ paths, forbiddenPaths, botPrsToday, maxPrsPerDay, branch, defaultBranch });
  if (reasons.length) return { ok: false, reasons, output: '' };

  const result = await applyAndTest({ repoDir, diff, testCommand, exec });
  if (result.ok) return { ok: true, reasons: [], output: result.output };
  const reason = result.stage === 'apply' ? 'patch does not apply cleanly' : 'tests failed; patch reverted';
  return { ok: false, reasons: [reason], output: result.output };
}
