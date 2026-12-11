import { defineConfig } from 'vitest/config';

// These tests own isolated temporary schemas. Never run the global DB reset.
export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30000,
    include: [
      'tests/unit/browser-tab-*.test.ts',
      'tests/integration/browser-tab*.test.ts',
    ],
  },
});
