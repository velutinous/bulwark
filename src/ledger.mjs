// Append-only JSON-lines record of every attempt, so the steward remembers
// what it already tried and stops retrying an issue forever.
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export class Ledger {
  constructor(path) {
    this.path = path;
    this.entries = [];
  }

  async load() {
    try {
      const text = await readFile(this.path, 'utf8');
      this.entries = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.entries = [];
    }
    return this;
  }

  key(repo, number) {
    return `${repo.toLowerCase()}#${number}`;
  }

  attemptsFor(repo, number) {
    return this.entries.filter((e) => e.key === this.key(repo, number)).length;
  }

  isProposed(repo, number) {
    return this.entries.some((e) => e.key === this.key(repo, number) && e.status === 'proposed');
  }

  async record(entry) {
    const full = { at: new Date().toISOString(), key: this.key(entry.repo, entry.number), ...entry };
    this.entries.push(full);
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(full)}\n`);
    return full;
  }
}
