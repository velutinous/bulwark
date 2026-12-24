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
