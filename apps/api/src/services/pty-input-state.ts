export interface PtyInputState {
  inputPending: boolean;
  paste: boolean;
  escape: string;
  mouseBytes: number;
}

export const emptyPtyInputState = (): PtyInputState => ({
  inputPending: false, paste: false, escape: '', mouseBytes: 0,
});

/** Track drafts conservatively, excluding terminal key/focus/mouse reports. */
export function observePtyInput(state: PtyInputState, data: string): void {
  for (const char of data) {
    if (state.mouseBytes) { state.mouseBytes--; continue; }
    if (state.escape) {
      state.escape += char;
      if (state.escape === '\x1b[' || state.escape === '\x1bO') continue;
      if (state.escape.startsWith('\x1b[')) {
        if (!/[@-~]/.test(char)) {
          if (state.escape.length > 128) state.escape = '';
          continue;
        }
        if (state.escape === '\x1b[200~') state.paste = true;
        if (state.escape === '\x1b[201~') state.paste = false;
        if (state.escape === '\x1b[M') state.mouseBytes = 3;
      }
      // Vertical arrows can recall history into an otherwise empty composer.
      // Unlike focus/mouse/navigation reports, that can create a real draft.
      if (/^\x1b(?:\[[0-9;]*|O)[AB]$/.test(state.escape)) state.inputPending = true;
      state.escape = '';
      continue;
    }
    if (char === '\x1b') { state.escape = char; continue; }
    if (char === '\x03' || char === '\x15' || (char === '\r' && !state.paste)) {
      state.inputPending = false;
    } else if (char >= ' ' || char === '\n' || char === '\x10' || char === '\x0e' || (char === '\r' && state.paste)) {
      state.inputPending = true;
    }
  }
}
