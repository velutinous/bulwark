// Pure guardrails. Nothing in here touches the network or the filesystem,
// so the rules are easy to test and hard to bypass by accident.

// Extracts the paths a unified diff touches (both sides of each rename).
export function parseDiffPaths(diff) {
  const paths = new Set();
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) {
      paths.add(m[1]);
      paths.add(m[2]);
    }
  }
  return [...paths];
}

export function forbiddenHits(paths, forbiddenPaths) {
  return paths.filter((p) =>
    forbiddenPaths.some((prefix) => p === prefix.replace(/\/$/, '') || p.startsWith(prefix) || p.includes(`/${prefix}`))
  );
}

export function withinDailyBudget(botPrsToday, maxPrsPerDay) {
  return botPrsToday < maxPrsPerDay;
}

// The bulwark never writes to the default branch. Every change goes on a
// bulwark/* branch as a draft PR that a human has to merge.
export function isSafeBranch(branch, defaultBranch) {
  return branch !== defaultBranch && /^bulwark\/[a-z0-9][a-z0-9._-]*$/.test(branch);
}

// Kill switch: either the config file or the environment can pause everything.
export function isPaused(config, env = {}) {
  return config.paused === true || env.BULWARK_PAUSE === '1';
}

// Thrown when a per-run cost cap is reached. The run stops cleanly.
export class BudgetExceeded extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetExceeded';
  }
}

export function budgeted(fn, max, onCall = () => {}) {
  let calls = 0;
  return async (args) => {
    if (calls >= max) throw new BudgetExceeded(`model call budget of ${max} reached`);
    calls += 1;
    onCall(calls);
    return fn(args);
  };
}

// Returns the list of reasons a proposal must be refused (empty = allowed).
export function checkProposal({ paths, forbiddenPaths, botPrsToday, maxPrsPerDay, branch, defaultBranch }) {
  const reasons = [];
  if (paths.length === 0) reasons.push('diff touches no files');
  const hits = forbiddenHits(paths, forbiddenPaths);
  if (hits.length) reasons.push(`touches forbidden paths: ${hits.join(', ')}`);
  if (!withinDailyBudget(botPrsToday, maxPrsPerDay)) reasons.push(`daily PR budget of ${maxPrsPerDay} reached`);
  if (!isSafeBranch(branch, defaultBranch)) reasons.push(`branch "${branch}" is not a bulwark/* branch`);
  return reasons;
}
