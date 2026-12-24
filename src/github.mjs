// Minimal GitHub REST client. `fetchImpl` is injectable so tests never hit the network.
export class GitHub {
  constructor({ token, fetchImpl = globalThis.fetch, apiBase = 'https://api.github.com' }) {
    if (!token) throw new Error('GITHUB_TOKEN is required');
    this.token = token;
    this.fetch = fetchImpl;
    this.apiBase = apiBase;
  }

  async request(method, path, body) {
    const res = await this.fetch(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub ${method} ${path} failed: ${res.status} ${text.slice(0, 200)}`);
    }
    return res.status === 204 ? null : res.json();
  }

  // Open issues only: the issues endpoint also returns pull requests.
  async openIssues(owner, repo, limit) {
    const items = await this.request('GET', `/repos/${owner}/${repo}/issues?state=open&per_page=${Math.min(limit * 3, 100)}`);
    return items.filter((i) => !i.pull_request).slice(0, limit);
  }

  async comment(owner, repo, issueNumber, body) {
    return this.request('POST', `/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { body });
  }

  async addLabels(owner, repo, issueNumber, labels) {
    return this.request('POST', `/repos/${owner}/${repo}/issues/${issueNumber}/labels`, { labels });
  }

  async defaultBranch(owner, repo) {
    return (await this.request('GET', `/repos/${owner}/${repo}`)).default_branch;
  }

  // Count steward-authored PRs opened since midnight UTC.
  async botPrsToday(owner, repo, now = new Date()) {
    const prs = await this.request('GET', `/repos/${owner}/${repo}/pulls?state=all&per_page=100`);
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return prs.filter((p) => p.head.ref.startsWith('steward/') && Date.parse(p.created_at) >= start).length;
  }

  async createDraftPr(owner, repo, { title, head, base, body }) {
    return this.request('POST', `/repos/${owner}/${repo}/pulls`, { title, head, base, body, draft: true });
  }
}
