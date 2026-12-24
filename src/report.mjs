// Renders a security-scan report for humans (job summary, PR comment or console).
export function renderScanReport({ findings, filesScanned, suppressed, rulesCount }) {
  const order = ['critical', 'high', 'medium', 'low'];
  const counts = findings.reduce((a, f) => ({ ...a, [f.severity]: (a[f.severity] ?? 0) + 1 }), {});
  const lines = [
    '# bulwark security scan',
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
  lines.push('', 'Each finding is anchored to the line that proves it. Suppress an accepted finding by adding its fingerprint to `.bulwark-scanignore`, or add `bulwark-ignore` to the line.');
  return lines.join('\n') + '\n';
}

// Renders a website-scan report for humans (console or job summary).
export function renderWebReport({ findings, url, inlineScripts, scriptsScanned, scriptsFound, truncated }) {
  const order = ['critical', 'high', 'medium', 'low'];
  const counts = findings.reduce((a, f) => ({ ...a, [f.severity]: (a[f.severity] ?? 0) + 1 }), {});
  const lines = [
    '# bulwark website scan',
    '',
    `Target: ${url}`,
    `Scanned the page, ${inlineScripts} inline script${inlineScripts === 1 ? '' : 's'} and ${scriptsScanned} linked script${scriptsScanned === 1 ? '' : 's'}${truncated ? ` (of ${scriptsFound} found)` : ''}.`,
    `Findings: ${findings.length} — ${order.map((s) => `${counts[s] ?? 0} ${s}`).join(', ')}.`,
  ];
  if (findings.length === 0) {
    lines.push('', 'No findings in the client-side code. ✅');
    return lines.join('\n') + '\n';
  }
  lines.push('', '| Severity | Rule | Resource | Evidence |', '| --- | --- | --- | --- |');
  for (const f of findings) {
    const ev = f.snippet.replace(/\|/g, '\\|').slice(0, 120);
    lines.push(`| ${f.severity} | \`${f.ruleId}\`${f.cwe ? ` (${f.cwe})` : ''} | \`${f.file.replace(/\|/g, '\\|')}:${f.line}\` | \`${ev}\` |`);
  }
  lines.push('', 'This scans only the client-side code a browser receives (leaked secrets, dangerous sinks). Only scan sites you own or are authorized to test.');
  return lines.join('\n') + '\n';
}

// Renders a run summary for the GitHub Actions job summary page.
export function renderSummary({ startedAt, dryRun, results, modelCalls, maxModelCalls }) {
  const counts = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
  const lines = [
    '# bulwark run',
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
    '**Bulwark proposal** (automated). A maintainer must review and merge.',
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
