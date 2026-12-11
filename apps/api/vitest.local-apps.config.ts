import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['tests/local-apps.test.ts'], testTimeout: 30000 } });
