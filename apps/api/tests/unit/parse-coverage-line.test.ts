import { describe, it, expect } from 'vitest';
import { parseCoverageLine } from '../../src/routes/session-search';

// Pure-function unit tests for the `Session coverage: <ISO> – <ISO>` parser
// that the Archived list endpoint runs against each snapshot's content head.
// The summarize and consolidate prompts emit the anchor line at the very top
// of every summary they generate — these tests pin down the contract.

describe('parseCoverageLine', () => {
  it('parses a well-formed coverage line with en dash separator', () => {
    const head = 'Session coverage: 2026-05-21T18:25:16Z – 2026-05-29T12:29:35Z\n\n# Body';
    expect(parseCoverageLine(head)).toEqual({
      earliest: '2026-05-21T18:25:16Z',
      latest: '2026-05-29T12:29:35Z',
    });
  });

  it('accepts an ASCII hyphen as the separator (tolerance for hand edits)', () => {
    const head = 'Session coverage: 2026-05-21T18:25:16Z - 2026-05-29T12:29:35Z\n# Body';
    expect(parseCoverageLine(head)).toEqual({
      earliest: '2026-05-21T18:25:16Z',
      latest: '2026-05-29T12:29:35Z',
    });
  });

  it('tolerates leading whitespace on the line', () => {
    const head = '  Session coverage: 2026-05-21T18:25:16Z – 2026-05-29T12:29:35Z\n';
    expect(parseCoverageLine(head)).toEqual({
      earliest: '2026-05-21T18:25:16Z',
      latest: '2026-05-29T12:29:35Z',
    });
  });

  it('tolerates leading blank lines before the anchor', () => {
    const head = '\n\nSession coverage: 2026-05-21T18:25:16Z – 2026-05-29T12:29:35Z\n# Body';
    expect(parseCoverageLine(head)).toEqual({
      earliest: '2026-05-21T18:25:16Z',
      latest: '2026-05-29T12:29:35Z',
    });
  });

  it('returns nulls for the unknown sentinel', () => {
    const head = 'Session coverage: unknown\n\n# Body';
    expect(parseCoverageLine(head)).toEqual({ earliest: null, latest: null });
  });

  it('returns nulls when the line is absent from the first non-empty line', () => {
    const head = '# Nickname / Date\n\nThe session ran from May 21 to May 29.';
    expect(parseCoverageLine(head)).toEqual({ earliest: null, latest: null });
  });

  it('ignores a Session coverage line that is not on the first non-empty line', () => {
    // A defensive case: only the very first non-empty line is treated as
    // provenance. A coverage-shaped string buried in body text must not be
    // promoted to a badge.
    const head = '# Body\n\nSession coverage: 2026-05-21T18:25:16Z – 2026-05-29T12:29:35Z';
    expect(parseCoverageLine(head)).toEqual({ earliest: null, latest: null });
  });

  it('handles null / empty content head', () => {
    expect(parseCoverageLine(null)).toEqual({ earliest: null, latest: null });
    expect(parseCoverageLine('')).toEqual({ earliest: null, latest: null });
  });

  it('tolerates CRLF line endings', () => {
    const head = 'Session coverage: 2026-05-21T18:25:16Z – 2026-05-29T12:29:35Z\r\n\r\n# Body';
    expect(parseCoverageLine(head)).toEqual({
      earliest: '2026-05-21T18:25:16Z',
      latest: '2026-05-29T12:29:35Z',
    });
  });
});
