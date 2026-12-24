// Scan a public GitHub repository entirely from the browser. GitHub's REST API
// and raw.githubusercontent.com both send CORS headers, so no backend or proxy
// is needed. The fetch implementation is injected, so this is testable in Node.
import { scanText } from './scanner.browser.js';

const EXCLUDE_DIR = ['node_modules/', 'dist/', 'build/', 'out/', 'vendor/', 'coverage/', '.git/', '.next/'];
const EXCLUDE_EXT = new Set(['.map', '.lock', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.svg', '.webp', '.woff', '.woff2', '.ttf', '.eot', '.pdf', '.zip', '.gz', '.tar', '.mp4', '.mp3', '.wasm', '.bin']);

export const LIMITS = { maxFiles: 300, maxFileBytes: 200000, concurrency: 8 };

// Accepts "owner/repo", a full github.com URL, optionally with /tree/<branch>.
export function parseRepo(input) {
  const s = String(input || '').trim().replace(/\.git$/, '');
  let m = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)(?:\/tree\/([^/\s]+))?/i);
  if (!m) m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([^/\s]+))?$/);
  if (!m) throw new Error('Enter a repo as owner/name or a github.com URL');
  const owner = m[1], repo = m[2], branch = m[3] || null;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Invalid repository name');
  return { owner, repo, branch };
}

export function isScannable(path, size) {
  if (EXCLUDE_DIR.some((d) => path.startsWith(d) || path.includes(`/${d}`))) return false;
  if (/\.min\.(js|css)$/.test(path)) return false;
  const dot = path.lastIndexOf('.');
  const ext = dot < 0 ? '' : path.slice(dot);
  if (EXCLUDE_EXT.has(ext)) return false;
  if (typeof size === 'number' && size > LIMITS.maxFileBytes) return false;
  return true;
}

async function json(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { accept: 'application/vnd.github+json' } });
  if (res.status === 404) throw new Error('Repository or branch not found.');
  if (res.status === 403) throw new Error('GitHub rate limit reached (60 requests/hour for anonymous use). Try again later.');
  if (!res.ok) throw new Error(`GitHub API error ${res.status}.`);
  return res.json();
}

// Runs `task` over `items` with bounded concurrency.
async function pool(items, concurrency, task) {
  const queue = items.slice();
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await task(queue.shift());
  });
  await Promise.all(workers);
}

const SEV = ['critical', 'high', 'medium', 'low'];

// Scans a repo. onProgress({ done, total }) is called as files complete.
export async function scanGitHubRepo({ owner, repo, branch, fetchImpl = globalThis.fetch, onProgress = () => {}, limits = LIMITS }) {
  let ref = branch;
  if (!ref) ref = (await json(fetchImpl, `https://api.github.com/repos/${owner}/${repo}`)).default_branch;

  const tree = await json(fetchImpl, `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  const blobs = (tree.tree || []).filter((n) => n.type === 'blob' && isScannable(n.path, n.size));
  const truncated = Boolean(tree.truncated) || blobs.length > limits.maxFiles;
  const files = blobs.slice(0, limits.maxFiles);

  const findings = [];
  let done = 0;
  await pool(files, limits.concurrency, async (node) => {
    const url = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${node.path.split('/').map(encodeURIComponent).join('/')}`;
    try {
      const res = await fetchImpl(url);
      if (res.ok) {
        const text = await res.text();
        if (!text.includes('\u0000') && text.length <= limits.maxFileBytes) {
          for (const f of scanText(node.path, text)) findings.push({ ...f, file: node.path });
        }
      }
    } catch { /* skip unreadable file */ }
    done += 1;
    onProgress({ done, total: files.length });
  });

  findings.sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity) || a.file.localeCompare(b.file) || a.line - b.line);
  return { findings, filesScanned: files.length, filesTotal: blobs.length, truncated, ref };
}
