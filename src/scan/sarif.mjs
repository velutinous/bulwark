// Renders findings as SARIF 2.1.0 so GitHub code scanning (and other SARIF
// consumers) can display them inline on the code and on pull requests.
import { RULES } from './rules.mjs';

const LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note' };

export function toSarif(findings, { repoUri } = {}) {
  const used = [...new Set(findings.map((f) => f.ruleId))];
  const rules = RULES.filter((r) => used.includes(r.id)).map((r) => ({
    id: r.id,
    name: r.id.replace(/[^A-Za-z0-9]/g, ''),
    shortDescription: { text: r.title },
    fullDescription: { text: r.description },
    defaultConfiguration: { level: LEVEL[r.severity] ?? 'warning' },
    properties: { tags: ['security', r.cwe].filter(Boolean), 'security-severity': securityScore(r.severity) },
    ...(r.cwe ? { relationships: [{ target: { id: r.cwe, toolComponent: { name: 'CWE' } } }] } : {}),
  }));

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'repo-steward',
          informationUri: 'https://github.com/velutinous/repo-steward',
          version: '0.4.0',
          rules,
        },
      },
      ...(repoUri ? { originalUriBaseIds: { SRCROOT: { uri: repoUri } } } : {}),
      results: findings.map((f) => ({
        ruleId: f.ruleId,
        level: LEVEL[f.severity] ?? 'warning',
        message: { text: `${f.title}. ${f.description}` },
        partialFingerprints: { stewardFingerprint: f.fingerprint },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: f.file, uriBaseId: 'SRCROOT' },
            region: { startLine: f.line, startColumn: f.column, snippet: { text: f.snippet } },
          },
        }],
      })),
    }],
  };
}

// GitHub orders code-scanning alerts by this 0–10 score.
function securityScore(severity) {
  return { critical: '9.5', high: '8.0', medium: '5.0', low: '3.0' }[severity] ?? '5.0';
}
