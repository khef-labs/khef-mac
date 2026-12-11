import { defineConfig } from 'vitest/config';

// All writes stay inside a fixture-owned schema; no global database reset.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/team-space-isolated.test.ts'],
    testTimeout: 30000,
  },
});
