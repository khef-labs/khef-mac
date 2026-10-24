const MAX_SUMMARY_CHARS = 60_000;

/** Reject incomplete session summaries before they replace the current snapshot. */
export function validateSessionSummaryOutput(content: string, options: { allowLarge?: boolean } = {}): void {
  const text = content.trim();
  if (!options.allowLarge && text.length > MAX_SUMMARY_CHARS) {
    throw new Error(`Session summary is ${text.length} characters; maximum is ${MAX_SUMMARY_CHARS}. Condense the summary before saving it.`);
  }

  const firstLine = text.split('\n', 1)[0];
  const issues: string[] = [];
  if (!/^Session coverage: (?:unknown|\d{4}-\d{2}-\d{2}T[^\s]+Z – \d{4}-\d{2}-\d{2}T[^\s]+Z)$/.test(firstLine)) {
    issues.push(firstLine.startsWith('Session coverage:')
      ? 'invalid coverage line at the start (expected "Session coverage: unknown" or two UTC timestamps separated by " – ")'
      : 'missing the required "Session coverage:" coverage line at the start');
  }

  const requiredHeadings = [
    'Nickname / Date',
    'Primary Request & Intent',
    'Current State / Handoff',
    'Next Steps',
    'Files Modified',
  ];
  for (const heading of requiredHeadings) {
    if (!text.split('\n').some((line) => line.trim() === `### ${heading}`)) {
      issues.push(`missing "${heading}" section`);
    }
  }

  const sectionBody = (heading: string): string => {
    const marker = `### ${heading}\n`;
    const start = text.indexOf(marker);
    if (start < 0) return '';
    const following = text.slice(start + marker.length);
    const next = following.search(/^### /m);
    return following.slice(0, next < 0 ? undefined : next).trim();
  };
  for (const heading of ['Current State / Handoff', 'Next Steps', 'Files Modified']) {
    const hasHeading = text.split('\n').some(line => line.trim() === `### ${heading}`);
    if (hasHeading && !sectionBody(heading)) issues.push(`"${heading}" section is empty`);
  }
  if (issues.length) throw new Error(`Session summary is incomplete: ${issues.join('; ')}.`);
}
