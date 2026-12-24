import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDiffPaths, checkProposal } from './policy.mjs';

const run = promisify(execFile);

// Applies a diff to a local checkout, runs the target's tests, and reverts
// everything if anything fails. Returns { ok, reasons, output }.
export async function verifyProposal({ repoDir, diff, testCommand, forbiddenPaths, botPrsToday, maxPrsPerDay, branch, defaultBranch, exec = run }) {
  const paths = parseDiffPaths(diff);
  const reasons = checkProposal({ paths, forbiddenPaths, botPrsToday, maxPrsPerDay, branch, defaultBranch });
  if (reasons.length) return { ok: false, reasons, output: '' };

  const patchFile = join(repoDir, '.steward-proposal.diff');
  await writeFile(patchFile, diff);
  try {
    await exec('git', ['apply', '--check', patchFile], { cwd: repoDir });
    await exec('git', ['apply', patchFile], { cwd: repoDir });

    const [cmd, ...args] = testCommand.split(' ');
    try {
      const { stdout, stderr } = await exec(cmd, args, { cwd: repoDir, timeout: 5 * 60 * 1000 });
      return { ok: true, reasons: [], output: `${stdout}${stderr}`.slice(-4000) };
    } catch (err) {
      await exec('git', ['checkout', '--', '.'], { cwd: repoDir });
      return { ok: false, reasons: ['tests failed; patch reverted'], output: `${err.stdout ?? ''}${err.stderr ?? ''}`.slice(-4000) };
    }
  } catch (err) {
    return { ok: false, reasons: ['patch does not apply cleanly'], output: String(err.stderr ?? err.message).slice(0, 2000) };
  } finally {
    await rm(patchFile, { force: true });
  }
}
