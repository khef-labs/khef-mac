import { defineConfig } from 'vitest/config';

// Fixtures own an isolated schema; never run the global database-reset setup.
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'tests/unit/url-mentions.test.ts',
      'tests/integration/url-mentions-isolated.test.ts',
    ],
    testTimeout: 30000,
  },
});
