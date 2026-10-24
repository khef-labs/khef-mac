import { describe, it, expect } from 'vitest';
import { describeClaudeProcessFailure, parseClaudeJsonOutput } from '../../src/services/kdag-executor';

/**
 * defect-kdag-effective-model-not-persisted: `claude -p --output-format json`
 * emits an array of records whose final `type: "result"` record carries the
 * response text and the SERVED model (modelUsage keys). The parser feeds
 * runPrompt so default-model runs record the concrete model in step metadata.
 */

function envelope(resultRecord: Record<string, unknown>): string {
  return JSON.stringify([
    { type: 'system', subtype: 'init', session_id: 'abc' },
    { type: 'assistant', message: { content: [] } },
    { type: 'result', ...resultRecord },
  ]);
}

describe('parseClaudeJsonOutput', () => {
  it('extracts text and served model from the result record', () => {
    const out = parseClaudeJsonOutput(
      envelope({
        subtype: 'success',
        is_error: false,
        result: 'the summary text',
        modelUsage: { 'claude-fable-5[1m]': { outputTokens: 512, costUSD: 0.1 } },
      })
    );
    expect(out).toEqual({
      text: 'the summary text', model: 'claude-fable-5[1m]', isError: false,
      usage: [{ model: 'claude-fable-5[1m]', input_tokens: 0, output_tokens: 512, cache_creation_tokens: 0, cache_read_tokens: 0 }],
    });
  });

  it('handles a result record with no modelUsage', () => {
    const out = parseClaudeJsonOutput(envelope({ is_error: false, result: 'ok' }));
    expect(out).toEqual({ text: 'ok', model: undefined, isError: false });
  });

  it('picks the model with the most output tokens when several served the call', () => {
    const out = parseClaudeJsonOutput(
      envelope({
        is_error: false,
        result: 'ok',
        modelUsage: {
          'claude-haiku-4-5': { outputTokens: 12 },
          'claude-fable-5[1m]': { outputTokens: 900 },
        },
      })
    );
    expect(out!.model).toBe('claude-fable-5[1m]');
    expect(out!.usage).toEqual([
      { model: 'claude-haiku-4-5', input_tokens: 0, output_tokens: 12, cache_creation_tokens: 0, cache_read_tokens: 0 },
      { model: 'claude-fable-5[1m]', input_tokens: 0, output_tokens: 900, cache_creation_tokens: 0, cache_read_tokens: 0 },
    ]);
  });

  it('extracts per-model cache usage without double counting top-level usage', () => {
    const out = parseClaudeJsonOutput(envelope({
      is_error: false, result: 'done',
      usage: { cache_read_input_tokens: 90, cache_creation_input_tokens: 10 },
      modelUsage: {
        'claude-sonnet-4-6': {
          inputTokens: 5, outputTokens: 20, cacheReadInputTokens: 90, cacheCreationInputTokens: 10,
        },
      },
    }));
    expect(out?.usage).toEqual([
      { model: 'claude-sonnet-4-6', input_tokens: 5, output_tokens: 20, cache_creation_tokens: 10, cache_read_tokens: 90 },
    ]);
  });

  it('reports an error result without throwing', () => {
    const out = parseClaudeJsonOutput(
      envelope({ subtype: 'error_during_execution', is_error: true, result: 'rate limited' })
    );
    expect(out).toMatchObject({ isError: true, errorMessage: 'rate limited' });
  });

  it('builds an error message from the subtype when result text is empty', () => {
    const out = parseClaudeJsonOutput(
      envelope({ subtype: 'error_max_turns', is_error: true, result: '' })
    );
    expect(out!.isError).toBe(true);
    expect(out!.errorMessage).toContain('error_max_turns');
  });

  it('accepts a bare (non-array) result object', () => {
    const out = parseClaudeJsonOutput(
      JSON.stringify({ type: 'result', is_error: false, result: 'bare', modelUsage: { m1: {} } })
    );
    expect(out).toEqual({ text: 'bare', model: 'm1', isError: false });
  });

  it('returns null for plain-text stdout (caller falls back to raw text)', () => {
    expect(parseClaudeJsonOutput('just a plain text answer')).toBeNull();
  });

  it('returns null for JSON without a usable result record', () => {
    expect(parseClaudeJsonOutput(JSON.stringify([{ type: 'system' }]))).toBeNull();
    expect(parseClaudeJsonOutput(JSON.stringify({ type: 'result' }))).toBeNull();
    expect(parseClaudeJsonOutput(JSON.stringify(['a', 42]))).toBeNull();
  });
});

describe('Claude process failure details', () => {
  it('surfaces the login action from a failed JSON result with empty stderr', () => {
    const parsed = parseClaudeJsonOutput(envelope({
      is_error: true,
      result: 'Not logged in · Please run /login',
      terminal_reason: 'api_error',
    }));
    expect(describeClaudeProcessFailure(1, '', parsed)).toBe(
      'Claude Code is not logged in. Run `claude auth login` in a terminal, then retry this job.'
    );
  });

  it('keeps other structured errors and falls back to stderr', () => {
    const parsed = parseClaudeJsonOutput(envelope({ is_error: true, result: 'Rate limit exceeded' }));
    expect(describeClaudeProcessFailure(1, '', parsed)).toBe('Rate limit exceeded');
    expect(describeClaudeProcessFailure(1, 'Unable to connect', null)).toBe('Unable to connect');
  });
});
