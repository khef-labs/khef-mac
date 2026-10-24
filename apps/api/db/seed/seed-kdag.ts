import * as dotenv from 'dotenv';
import { expand } from 'dotenv-expand';
import { Client } from 'pg';
import { seedDefinitions } from './definitions';
import { seedTriggers } from './triggers';
import { seedSchedules } from './schedules';
import { seedPrompts } from './prompts';

expand(dotenv.config());

async function main(): Promise<void> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    await seedDefinitions(client);
    await seedTriggers(client);
    await seedSchedules(client);
    await seedPrompts(client);
    console.log('Kdag definitions, triggers, schedules, and prompts seeded.');
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
