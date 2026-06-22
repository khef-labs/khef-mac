/**
 * Typed settings reader with a short in-process cache.
 *
 * Routes read settings directly via `SELECT value FROM settings WHERE key = $1`
 * today; this helper consolidates the parse-and-default boilerplate and adds a
 * 5-second cache so hot-path callers (the kdag completion-notification hook,
 * any future per-tick gate) don't pound the table for human-edited values.
 *
 * Defaults the caller supplies are returned when the row is missing, when the
 * value is blank, or when parsing fails — better silent default than a thrown
 * error on a malformed cell.
 */

import { querySingle } from '../db/client';
import { logger } from '../lib/logger';

const log = logger.child({ component: 'settings-service' });

const CACHE_TTL_MS = 5_000;

interface CacheEntry {
  value: string | null;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

async function readRawValue(key: string): Promise<string | null> {
  const entry = cache.get(key);
  const now = Date.now();
  if (entry && entry.expiresAt > now) {
    return entry.value;
  }
  const row = await querySingle<{ value: string }>(
    'SELECT value FROM settings WHERE key = $1',
    [key]
  );
  const value = row ? row.value : null;
  cache.set(key, { value, expiresAt: now + CACHE_TTL_MS });
  return value;
}

/**
 * Read a boolean setting, returning `defaultValue` when the row is missing,
 * blank, or unparseable. Accepts 'true'/'false' (case-insensitive) and '1'/'0'.
 */
export async function getBooleanSetting(key: string, defaultValue: boolean): Promise<boolean> {
  const raw = await readRawValue(key);
  if (raw === null) return defaultValue;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return defaultValue;
  if (trimmed === 'true' || trimmed === '1') return true;
  if (trimmed === 'false' || trimmed === '0') return false;
  log.warn({ key, raw }, 'settings: unparseable boolean — returning default');
  return defaultValue;
}

/**
 * Read a string setting, returning `defaultValue` when the row is missing or
 * blank. No parsing; the stored value is returned as-is.
 */
export async function getStringSetting(key: string, defaultValue: string): Promise<string> {
  const raw = await readRawValue(key);
  if (raw === null) return defaultValue;
  return raw === '' ? defaultValue : raw;
}

/**
 * Read a numeric setting, returning `defaultValue` when the row is missing,
 * blank, or unparseable.
 */
export async function getNumberSetting(key: string, defaultValue: number): Promise<number> {
  const raw = await readRawValue(key);
  if (raw === null) return defaultValue;
  const trimmed = raw.trim();
  if (trimmed === '') return defaultValue;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    log.warn({ key, raw }, 'settings: unparseable number — returning default');
    return defaultValue;
  }
  return n;
}

/**
 * Drop a single cache entry. Call after writing a setting from another route
 * so subsequent reads see the new value without waiting for the TTL.
 */
export function invalidateSettingCache(key: string): void {
  cache.delete(key);
}

/**
 * Drop the entire cache. Used by tests and by bulk-update endpoints.
 */
export function clearSettingsCache(): void {
  cache.clear();
}
