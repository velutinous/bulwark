// Renders a security-scan report for humans (job summary, PR comment or console).
export function renderScanReport({ findings, filesScanned, suppressed, rulesCount }) {
  const order = ['critical', 'high', 'medium', 'low'];
  const counts = findings.reduce((a, f) => ({ ...a, [f.severity]: (a[f.severity] ?? 0) + 1 }), {});
  const lines = [
    '# repo-steward security scan',
    '',
    `Scanned ${filesScanned} files with ${rulesCount} rules.`,
    `Findings: ${findings.length}${suppressed ? ` (${suppressed} suppressed by baseline)` : ''} — ${order.map((s) => `${counts[s] ?? 0} ${s}`).join(', ')}.`,
  ];
  if (findings.length === 0) {
    lines.push('', 'No findings. ✅');
    return lines.join('\n') + '\n';
  }
  lines.push('', '| Severity | Rule | Location | Evidence |', '| --- | --- | --- | --- |');
  for (const f of findings) {
    const ev = f.snippet.replace(/\|/g, '\\|').slice(0, 120);
    lines.push(`| ${f.severity} | \`${f.ruleId}\`${f.cwe ? ` (${f.cwe})` : ''} | \`${f.file}:${f.line}\` | \`${ev}\` |`);
  }
  lines.push('', 'Each finding is anchored to the line that proves it. Suppress an accepted finding by adding its fingerprint to `.steward-scanignore`, or add `steward-ignore` to the line.');
  return lines.join('\n') + '\n';
}

// Renders a run summary for the GitHub Actions job summary page.
export function renderSummary({ startedAt, dryRun, results, modelCalls, maxModelCalls }) {
  const counts = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
  const lines = [
    '# repo-steward run',
    '',
    `- Started: ${startedAt}`,
    `- Mode: ${dryRun ? 'dry-run (nothing posted or pushed)' : 'live'}`,
    `- Model calls: ${modelCalls} / ${maxModelCalls}`,
    `- Outcomes: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`,
    '',
    '| Repo | Issue | Status | Attempts | Detail |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of results) {
    const detail = (r.detail ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 160);
    lines.push(`| ${r.repo} | #${r.number} | ${r.status} | ${r.attempts ?? '-'} | ${detail} |`);
  }
  return lines.join('\n') + '\n';
}

export function renderPrBody({ issue, rationale, review, attempts, testOutput, files, reproduction }) {
  return [
    `Closes #${issue.number}`,
    '',
    '**Steward proposal** (automated). A maintainer must review and merge.',
    '',
    `**Why:** ${rationale || 'see diff'}`,
    '',
    reproduction
      ? `**Reproduced first:** the new test "${reproduction.name}" in \`${reproduction.file}\` failed before the fix and passes after it.`
      : '**Reproduced first:** no (one-shot mode).',
    `**Files:** ${files.map((f) => `\`${f}\``).join(', ')}`,
    `**Attempts:** ${attempts}`,
    `**Independent review:** ${review.verdict}. ${review.notes}`,
    '',
    '<details><summary>Test output (tail)</summary>',
    '',
    '```',
    testOutput.slice(-2000),
    '```',
    '',
    '</details>',
  ].join('\n');
}
