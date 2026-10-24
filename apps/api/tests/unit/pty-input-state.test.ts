import { describe, expect, it } from 'vitest';
import { emptyPtyInputState, observePtyInput } from '../../src/services/pty-input-state';

describe('PTY draft tracking', () => {
  it('ignores CSI and SS3 keys, focus and mouse reports, including split sequences', () => {
    const state = emptyPtyInputState();
    for (const part of ['\x1b[', 'C', '\x1bOD', '\x1b[I', '\x1b[O', '\x1b[<0;20;10M', '\x1b[Mabc']) {
      observePtyInput(state, part);
    }
    expect(state.inputPending).toBe(false);
  });
  it('treats history recall as a possible draft', () => {
    const state = emptyPtyInputState();
    observePtyInput(state, '\x1b[A');
    expect(state.inputPending).toBe(true);
    observePtyInput(state, '\x03');
    expect(state.inputPending).toBe(false);
  });
  it('keeps multiline bracketed paste pending until a Return outside the paste', () => {
    const state = emptyPtyInputState();
    observePtyInput(state, '\x1b[200~hello\r\n\x1b[201~');
    expect(state.inputPending).toBe(true);
    observePtyInput(state, '\r');
    expect(state.inputPending).toBe(false);
  });
  it('preserves drafts across navigation and clears on Ctrl-C or Ctrl-U', () => {
    const state = emptyPtyInputState();
    observePtyInput(state, 'draft\x1b[D');
    expect(state.inputPending).toBe(true);
    observePtyInput(state, '\x03');
    expect(state.inputPending).toBe(false);
    observePtyInput(state, 'another draft\x15');
    expect(state.inputPending).toBe(false);
  });
});
