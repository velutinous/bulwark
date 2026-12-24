// Git operations for a fresh, per-issue checkout. The token is passed as an
// HTTP header through `git -c`, so it never appears in a remote URL or in logs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function authArgs(token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

export async function cloneTarget({ owner, repo, dir, token, exec = run }) {
  await exec('git', [...authArgs(token), 'clone', '--depth', '50', `https://github.com/${owner}/${repo}.git`, dir]);
  return dir;
}

export async function listTrackedFiles(dir, exec = run) {
  const { stdout } = await exec('git', ['ls-files'], { cwd: dir });
  return stdout.split('\n').filter(Boolean);
}

export function branchName(number, title) {
  const slug = (title ?? 'fix').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'fix';
  return `steward/issue-${number}-${slug}`;
}

export async function commitAndPush({ dir, branch, message, token, authorName, authorEmail, exec = run }) {
  await exec('git', ['checkout', '-b', branch], { cwd: dir });
  await exec('git', ['add', '-A'], { cwd: dir });
  await exec('git', ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', message], { cwd: dir });
  await exec('git', [...authArgs(token), 'push', '-u', 'origin', branch], { cwd: dir });
  const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}
