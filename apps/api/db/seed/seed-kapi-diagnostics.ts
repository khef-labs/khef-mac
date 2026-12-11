import dotenv from 'dotenv';
import { expand } from 'dotenv-expand';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

expand(dotenv.config());
const client = new Client({ connectionString: process.env.DATABASE_URL });
async function main() {
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(readFileSync(join(__dirname, 'seeds/kapi_diagnostics.sql'), 'utf8'));
    await client.query('COMMIT');
    console.log('Khef diagnostic requests seeded without replacing existing requests or environment values.');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { await client.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
