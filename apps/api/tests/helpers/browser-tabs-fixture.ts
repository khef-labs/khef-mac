import { readFileSync } from 'node:fs';

export const browserMigrationFiles = [
  '20261203170000_browser_tabs.sql',
  '20261203180000_unique_browser_tabs.sql',
  '20261204120000_browser_tab_parking.sql',
  '20261204150000_tabs_redesign.sql',
  '20261204220000_captured_tab_library.sql',
  '20261204221000_multiple_parked_batches.sql',
  '20261204230000_completed_batch_retention.sql',
  '20261205120000_browser_page_library_actions.sql',
  '20261205170000_reusable_tab_sessions.sql',
  '20261205171000_collection_placement_undo.sql',
];
export function browserMigrationSQL(
  name: string,
  schema: string,
  down = false,
) {
  if (!/^[a-z][a-z0-9_]+$/.test(schema)) throw Error('Invalid fixture schema');
  return readFileSync(
    new URL('../../db/migrate/migrations/' + name, import.meta.url),
    'utf8',
  )
    .split('-- DOWN')
    [down ? 1 : 0].replaceAll('browser.', schema + '.')
    .replace('SCHEMA IF NOT EXISTS browser', 'SCHEMA IF NOT EXISTS ' + schema);
}
