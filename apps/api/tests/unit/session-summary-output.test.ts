import { describe, expect, it } from 'vitest';
import { validateSessionSummaryOutput } from '../../src/services/session-summary-output';

const complete = `Session coverage: 2026-10-16T00:00:00Z – 2026-10-19T22:00:00Z

### Nickname / Date
brandi

### Primary Request & Intent
Continue the API work.

### Current State / Handoff
The service is running.

### Next Steps
- Review the open change.

### Files Modified
None.`;

describe('session summary output validation', () => {
  it('accepts a complete summary', () => {
    expect(() => validateSessionSummaryOutput(complete)).not.toThrow();
  });

  it('rejects an output that begins in the middle of a list', () => {
    expect(() => validateSessionSummaryOutput('- reference one\n- reference two')).toThrow('coverage line');
  });

  it('rejects unknown timestamps inside a range', () => {
    expect(() => validateSessionSummaryOutput(complete.replace(/^Session coverage:.*/, 'Session coverage: unknown – unknown'))).toThrow('coverage line');
  });

  it('rejects a summary cut off before its handoff', () => {
    expect(() => validateSessionSummaryOutput(complete.split('### Current State')[0])).toThrow('Current State / Handoff');
  });

  it('reports every missing section together with the missing coverage line', () => {
    expect(() => validateSessionSummaryOutput('Old summary body')).toThrow(
      'Session summary is incomplete: missing the required "Session coverage:" coverage line at the start; missing "Nickname / Date" section; missing "Primary Request & Intent" section; missing "Current State / Handoff" section; missing "Next Steps" section; missing "Files Modified" section.'
    );
  });

  it('distinguishes an invalid coverage line from a missing one', () => {
    expect(() => validateSessionSummaryOutput(complete.replace(/^Session coverage:.*/, 'Session coverage: yesterday')))
      .toThrow('invalid coverage line at the start (expected "Session coverage: unknown" or two UTC timestamps separated by " – ")');
  });

  it('names the empty section without claiming other sections are empty', () => {
    expect(() => validateSessionSummaryOutput(complete.replace('- Review the open change.', '')))
      .toThrow('Session summary is incomplete: "Next Steps" section is empty.');
  });

  it('rejects an output that grows beyond a single response budget', () => {
    expect(() => validateSessionSummaryOutput(`${complete}\n${'x'.repeat(60_000)}`)).toThrow('maximum');
  });

  it('accepts a large but complete predecessor when checking an existing snapshot', () => {
    expect(() => validateSessionSummaryOutput(`${complete}\n${'x'.repeat(300_000)}`, { allowLarge: true })).not.toThrow();
  });
});
