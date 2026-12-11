import { expect, it } from 'vitest';
import { parseRestoreMarker } from '../../src/services/browser-tab-markers';
const prefix = 'about:blank#khef-00000000-0000-4000-8000-000000000123-';
it('recognizes only complete generated markers with canonical database item IDs', () => {
  expect(parseRestoreMarker(prefix + '42')).toEqual({
    batchId: '00000000-0000-4000-8000-000000000123',
    itemId: '42',
  });
  for (const url of [
    prefix + '0',
    prefix + '01',
    prefix + '9223372036854775808',
    prefix + '1/extra',
    prefix + '1?x=1',
    prefix + '1#other',
    prefix.replace('khef-', 'KHEF-') + '1',
    'about:blank#khef-not-a-uuid-1',
    'https://example.org/#' + prefix + '1',
  ])
    expect(parseRestoreMarker(url)).toBeNull();
});
