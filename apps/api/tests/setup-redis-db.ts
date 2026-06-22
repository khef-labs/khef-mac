import * as dotenv from 'dotenv';
import { expand } from 'dotenv-expand';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Runs in every Vitest worker BEFORE any test module is imported (so it lands
// before agent-questions.test.ts's top-level Redis probe). Points all tests at
// an isolated Redis logical DB so test flushes (e.g. flushAgentQuestionKeys'
// `del aq:*`) can never touch the dev/live Redis on db 0.
const __dirname = dirname(fileURLToPath(import.meta.url));
expand(dotenv.config({ path: resolve(__dirname, '..', '.env') }));

const REDIS_PORT = process.env.REDIS_PORT || '6399';
process.env.REDIS_URL =
  process.env.TEST_REDIS_URL || `redis://localhost:${REDIS_PORT}/15`;
