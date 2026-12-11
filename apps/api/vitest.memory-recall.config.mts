import { execFileSync } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const ref = process.env.KHEF_GOLDEN_SOURCE_REF;
if (ref && !/^[0-9a-f]{40}$/.test(ref)) throw new Error('Use a full commit SHA for KHEF_GOLDEN_SOURCE_REF');

// Keep the fixture and corpus fixed while replaying a prior search implementation.
export default defineConfig({
  plugins: ref ? [{
    name: 'golden-historical-api',
    enforce: 'pre',
    load(id) {
      const path = relative(repo, resolve(id.split('?')[0]));
      if (path.startsWith('apps/api/src/') && path.endsWith('.ts')) {
        return execFileSync('git', ['show', ref + ':' + path], { cwd: repo, encoding: 'utf8' });
      }
    },
  }] : [],
  test: { environment: 'node', include: ['tests/integration/memory-search-recall-isolated.test.ts'], testTimeout: 30000 },
});
