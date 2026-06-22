import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import {
  getBooleanSetting,
  getNumberSetting,
  getStringSetting,
  clearSettingsCache,
  invalidateSettingCache,
} from '../../src/services/settings';

const TEST_KEY = 'test.settings-service.flag';

describe('settings service', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  beforeEach(async () => {
    clearSettingsCache();
    await client.query(`DELETE FROM settings WHERE key LIKE 'test.settings-service.%'`);
  });

  describe('getBooleanSetting', () => {
    it('returns the default when the row is missing', async () => {
      const val = await getBooleanSetting(TEST_KEY, true);
      expect(val).toBe(true);
      const val2 = await getBooleanSetting(TEST_KEY, false);
      // cached → re-reads from cache, but missing row was cached as null so default still applies
      expect(val2).toBe(false);
    });

    it('parses true / false / 1 / 0 case-insensitively', async () => {
      for (const [stored, expected] of [
        ['true', true],
        ['TRUE', true],
        ['True', true],
        ['1', true],
        ['false', false],
        ['FALSE', false],
        ['0', false],
      ] as const) {
        clearSettingsCache();
        await client.query(
          `INSERT INTO settings (key, value, value_type) VALUES ($1, $2, 'boolean')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [TEST_KEY, stored]
        );
        const val = await getBooleanSetting(TEST_KEY, !expected);
        expect(val, `stored='${stored}'`).toBe(expected);
      }
    });

    it('returns the default for blank or unparseable values', async () => {
      for (const stored of ['', '   ', 'maybe', 'yes', 'nope']) {
        clearSettingsCache();
        await client.query(
          `INSERT INTO settings (key, value, value_type) VALUES ($1, $2, 'boolean')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [TEST_KEY, stored]
        );
        const val = await getBooleanSetting(TEST_KEY, true);
        expect(val, `stored='${stored}' falls back to default`).toBe(true);
      }
    });

    it('caches reads for 5 seconds and honors explicit invalidation', async () => {
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ($1, 'true', 'boolean')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [TEST_KEY]
      );
      const first = await getBooleanSetting(TEST_KEY, false);
      expect(first).toBe(true);

      // Bypass the helper to mutate the row underneath the cache.
      await client.query(
        `UPDATE settings SET value = 'false' WHERE key = $1`,
        [TEST_KEY]
      );

      const cached = await getBooleanSetting(TEST_KEY, true);
      expect(cached, 'second read inside TTL returns the cached value').toBe(true);

      invalidateSettingCache(TEST_KEY);
      const refreshed = await getBooleanSetting(TEST_KEY, true);
      expect(refreshed, 'after invalidate the new row is observed').toBe(false);
    });
  });

  describe('getStringSetting', () => {
    it('returns the stored value when present', async () => {
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ($1, 'hello', 'string')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [TEST_KEY]
      );
      expect(await getStringSetting(TEST_KEY, 'default')).toBe('hello');
    });

    it('falls back to default for missing or blank rows', async () => {
      expect(await getStringSetting(TEST_KEY, 'default')).toBe('default');
      clearSettingsCache();
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ($1, '', 'string')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [TEST_KEY]
      );
      expect(await getStringSetting(TEST_KEY, 'default')).toBe('default');
    });
  });

  describe('getNumberSetting', () => {
    it('parses numeric strings', async () => {
      await client.query(
        `INSERT INTO settings (key, value, value_type) VALUES ($1, '42', 'number')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [TEST_KEY]
      );
      expect(await getNumberSetting(TEST_KEY, 0)).toBe(42);
    });

    it('returns the default for missing / blank / NaN', async () => {
      expect(await getNumberSetting(TEST_KEY, 99)).toBe(99);
      for (const stored of ['', '   ', 'NaN', 'twelve']) {
        clearSettingsCache();
        await client.query(
          `INSERT INTO settings (key, value, value_type) VALUES ($1, $2, 'number')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [TEST_KEY, stored]
        );
        expect(await getNumberSetting(TEST_KEY, 99), `stored='${stored}' → default`).toBe(99);
      }
    });
  });
});
