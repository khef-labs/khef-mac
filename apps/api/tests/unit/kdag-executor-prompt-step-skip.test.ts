import { describe, it, expect } from 'vitest';
import { resolvePromptStepSkip } from '../../src/services/kdag-executor';

describe('resolvePromptStepSkip', () => {
  it('never skips when max_input_chars is not configured', () => {
    expect(resolvePromptStepSkip({}, 10_000_000)).toEqual({ skip: false });
    expect(resolvePromptStepSkip(null, 10_000_000)).toEqual({ skip: false });
    expect(resolvePromptStepSkip(undefined, 10_000_000)).toEqual({ skip: false });
  });

  it('ignores non-numeric or non-positive max_input_chars', () => {
    expect(resolvePromptStepSkip({ max_input_chars: '150000' as any }, 200_000)).toEqual({ skip: false });
    expect(resolvePromptStepSkip({ max_input_chars: 0 }, 200_000)).toEqual({ skip: false });
    expect(resolvePromptStepSkip({ max_input_chars: -1 }, 200_000)).toEqual({ skip: false });
  });

  it('runs the step when the input is at or below the cap', () => {
    expect(resolvePromptStepSkip({ max_input_chars: 150_000 }, 150_000)).toEqual({
      skip: false,
      maxInputChars: 150_000,
      passthroughStep: undefined,
    });
    expect(resolvePromptStepSkip({ max_input_chars: 150_000 }, 1)).toMatchObject({ skip: false });
  });

  it('skips the step when the input exceeds the cap', () => {
    expect(resolvePromptStepSkip({ max_input_chars: 150_000 }, 150_001)).toEqual({
      skip: true,
      maxInputChars: 150_000,
      passthroughStep: undefined,
    });
  });

  it('carries the passthrough step key when configured', () => {
    expect(
      resolvePromptStepSkip({ max_input_chars: 150_000, passthrough_step: 'summarize' }, 400_000)
    ).toEqual({
      skip: true,
      maxInputChars: 150_000,
      passthroughStep: 'summarize',
    });
  });

  it('treats a blank or non-string passthrough_step as unset', () => {
    expect(
      resolvePromptStepSkip({ max_input_chars: 100, passthrough_step: '' }, 200).passthroughStep
    ).toBeUndefined();
    expect(
      resolvePromptStepSkip({ max_input_chars: 100, passthrough_step: 42 as any }, 200).passthroughStep
    ).toBeUndefined();
  });
});
