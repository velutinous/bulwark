import { readFile } from 'node:fs/promises';

// Loads and validates bulwark.config.json. Throws on anything that could
// make the bulwark act outside its declared scope.
export async function loadConfig(path) {
  const config = JSON.parse(await readFile(path, 'utf8'));

  if (typeof config.dryRun !== 'boolean') throw new Error('config.dryRun must be a boolean');
  for (const key of ['maxIssuesPerRun', 'maxPrsPerDay']) {
    if (!Number.isInteger(config[key]) || config[key] < 0) {
      throw new Error(`config.${key} must be a non-negative integer`);
    }
  }
  if (!Array.isArray(config.forbiddenPaths)) throw new Error('config.forbiddenPaths must be an array');
  if (!Array.isArray(config.targets) || config.targets.length === 0) {
    throw new Error('config.targets must be a non-empty array');
  }
  for (const t of config.targets) {
    if (!t.owner || !t.repo || !t.testCommand) {
      throw new Error('each target needs owner, repo and testCommand');
    }
  }
  if (config.scanExclude !== undefined && !Array.isArray(config.scanExclude)) {
    throw new Error('config.scanExclude must be an array');
  }
  if (config.scanFailOn !== undefined && !['critical', 'high', 'medium', 'low', 'off'].includes(config.scanFailOn)) {
    throw new Error('config.scanFailOn must be one of critical, high, medium, low, off');
  }
  return config;
}

export function findTarget(config, fullName) {
  const target = config.targets.find((t) => `${t.owner}/${t.repo}`.toLowerCase() === fullName.toLowerCase());
  if (!target) throw new Error(`${fullName} is not an allowlisted target`);
  return target;
}
