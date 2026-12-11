import { defineConfig } from 'vitest/config';

// Dependency compatibility/security checks require no shared database reset.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/unit/csv-to-xlsx.test.ts'],
    testTimeout: 30000,
  },
});
