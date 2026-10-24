import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { resolveCodeStepRuntime, runCode } from '../../src/services/kdag-executor';

describe('resolveCodeStepRuntime', () => {
  it('uses tsx for TypeScript code steps', () => {
    expect(resolveCodeStepRuntime('scripts/transform.ts')).toEqual({
      command: 'tsx',
      args: ['scripts/transform.ts'],
    });

    expect(resolveCodeStepRuntime('scripts/transform.tsx')).toEqual({
      command: 'tsx',
      args: ['scripts/transform.tsx'],
    });
  });

  it('uses python3 for Python code steps', () => {
    expect(resolveCodeStepRuntime('scripts/transform.py')).toEqual({
      command: 'python3',
      args: ['scripts/transform.py'],
    });
  });

  it('defaults to node for non-ts/python scripts', () => {
    expect(resolveCodeStepRuntime('scripts/transform.js')).toEqual({
      command: 'node',
      args: ['scripts/transform.js'],
    });
  });

  it('matches file extensions case-insensitively', () => {
    expect(resolveCodeStepRuntime('scripts/transform.PY')).toEqual({
      command: 'python3',
      args: ['scripts/transform.PY'],
    });
  });
});

describe('runCode', () => {
  it('passes the owning job ID as metadata without changing stdin', async () => {
    const scriptPath = fileURLToPath(new URL('../fixtures/kdag-code-step-metadata.js', import.meta.url));
    const jobId = '01a13ce6-eeee-7241-a27d-153d90a2c6d1';
    const input = '{"content":"raw input"}';

    const result = await runCode({ scriptPath, input, jobId });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ job_id: jobId, input });
  });
});
