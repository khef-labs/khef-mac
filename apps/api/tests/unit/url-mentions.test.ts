import { describe, expect, it } from 'vitest';
import {
  extractUrlMentions,
  urlComparisonKey,
} from '../../src/utils/url-mentions';

describe('offline URL comparison and extraction', () => {
  it('compares complete ordinary URLs and retains meaningful path/query/fragment distinctions', () => {
    expect(
      urlComparisonKey(
        ' HTTPS://Example.COM:443/Ticket/ORG-2076?view=detail#note ',
      ),
    ).toBe('https://example.com/Ticket/ORG-2076?view=detail#note');
    const key = urlComparisonKey(
      'https://example.com/Ticket/ORG-2076?view=detail#note',
    );
    for (const url of [
      'https://example.com/Ticket/ORG-20760?view=detail#note',
      'https://example.com/ticket/ORG-2076?view=detail#note',
      'https://example.com/Ticket/ORG-2076?view=other#note',
      'https://example.com/Ticket/ORG-2076?view=detail#other',
    ]) {
      expect(urlComparisonKey(url)).not.toBe(key);
    }
    for (const invalid of [
      'ftp://example.com/a',
      'javascript:alert(1)',
      'prefix https://example.com/a',
      'https://example.com/a trailing text',
      'https://',
      'http://[bad',
    ])
      expect(urlComparisonKey(invalid)).toBeNull();
  });

  it('normalizes only validated Google document paths and hosts', () => {
    const expected = urlComparisonKey(
      'https://docs.google.com/document/d/doc_123/edit?usp=sharing#heading=x',
    );
    expect(
      urlComparisonKey('http://docs.google.com/document/u/0/d/doc_123/view'),
    ).toBe(expected);
    for (const url of [
      'https://docs.google.com.evil.test/document/d/doc_123/edit',
      'https://other.test/document/d/doc_123/edit',
      'https://docs.google.com/document/d/doc_123/export?format=pdf',
    ]) {
      expect(urlComparisonKey(url)).not.toBe(expected);
    }
    expect(
      urlComparisonKey('https://ordinary.test/page/edit?meaningful=1#fragment'),
    ).toBe('https://ordinary.test/page/edit?meaningful=1#fragment');
  });

  it('extracts repeated plain, Markdown and autolink URLs with balanced parentheses and exact UTF-16 offsets', () => {
    const url = 'https://tickets.test/ORG-2076';
    const text = `😀 First ${url}. Then [different label](${url}) and <${url}>; (${url}).`;
    const found = extractUrlMentions(text);
    expect(found).toHaveLength(4);
    expect(found.map((row) => row.raw_ordinal)).toEqual([0, 1, 2, 3]);
    for (const row of found)
      expect(text.slice(row.start_offset, row.end_offset)).toBe(url);
    expect(
      extractUrlMentions('Read (https://example.test/Foo_(bar)).')[0].raw_url,
    ).toBe('https://example.test/Foo_(bar)');
    expect(
      extractUrlMentions('[label](https://example.test/Foo_\\(bar\\))')[0]
        .comparison_key,
    ).toBe(urlComparisonKey('https://example.test/Foo_(bar)'));
  });
});
