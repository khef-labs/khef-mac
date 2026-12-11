import { describe, expect, it } from 'vitest';
import { ghostSuggestionBlocker, hasEmptyPromptAtCursor, hasOnlyGhostSuggestion, type ItermScreen, type ItermStyle } from '../../src/services/iterm-screen';

function screen(text = 'fix the claude compact stall', style: ItermStyle = { faint: true }): ItermScreen {
  const value = `❯\u00a0${text}`;
  return { cursor: { x: 2, y: 101 }, windowedCoordRange: { coordRange: { start: { y: 100 } } }, contents: [
    { text: 'history' },
    { text: value, codePointsPerCell: [{ numCodePoints: 1, repeats: Array.from(value).length }], style: [{ repeats: 2 }, { ...style, repeats: Array.from(text).length }], continuation: 1 },
    { text: '────────────────' },
  ] };
}
describe('iTerm ghost suggestion recognition', () => {
  it('accepts arbitrary faint suggestion text at the empty input cursor', () => {
    expect(hasOnlyGhostSuggestion(screen())).toBe(true);
  });
  it('accepts a Codex placeholder after multiple prompt spaces', () => {
    const codex = screen('Ask Codex to do anything');
    codex.contents[1] = {
      text: '›  Ask Codex to do anything',
      codePointsPerCell: [{ numCodePoints: 1, repeats: 27 }],
      style: [{ repeats: 3 }, { faint: true, repeats: 24 }],
    };
    codex.cursor.x = 3;
    expect(hasOnlyGhostSuggestion(codex)).toBe(true);
  });
  it('accepts a faint Codex placeholder when iTerm omits cell widths', () => {
    const codex = screen('Ask Codex to do anything');
    codex.contents[1] = {
      text: '› Ask Codex to do anything',
      style: [{ repeats: 2 }, { faint: true, repeats: 24 }],
    };
    expect(hasOnlyGhostSuggestion(codex)).toBe(true);
  });
  it('accepts the NUL spacer iTerm reports before a Codex ghost suggestion', () => {
    const codex = screen('Ask Codex to do anything');
    codex.contents[1] = {
      text: '›\0Ask Codex to do anything',
      codePointsPerCell: [{ numCodePoints: 1, repeats: 26 }],
      style: [{ repeats: 2 }, { faint: true, repeats: 24 }],
    };
    expect(ghostSuggestionBlocker(codex)).toBeNull();
    codex.contents[1].style = [{ repeats: 3 }, { faint: true, repeats: 23 }];
    expect(hasOnlyGhostSuggestion(codex)).toBe(false);
    codex.contents[1].style = [{ repeats: 2 }, { faint: true, repeats: 24 }];
    codex.cursor.x = 3;
    expect(hasOnlyGhostSuggestion(codex)).toBe(false);
  });
  it('accepts italic ghost suggestions', () => {
    expect(hasOnlyGhostSuggestion(screen('another suggestion', { italic: true }))).toBe(true);
  });
  it('rejects a real draft even with the cursor moved to the beginning', () => {
    expect(hasOnlyGhostSuggestion(screen('fix the claude compact stall', {}))).toBe(false);
    expect(hasOnlyGhostSuggestion(screen('Implement {feature}', {}))).toBe(false);
    expect(ghostSuggestionBlocker(screen('Implement {feature}', {}))).toBe('Prompt text is not marked as a suggestion.');
  });
  it('rejects accepted suggestions and partially typed input', () => {
    const accepted = screen(); accepted.cursor.x = 30;
    expect(hasOnlyGhostSuggestion(accepted)).toBe(false);
    expect(ghostSuggestionBlocker(accepted)).toBe('iTerm reports cursor column 30, but prompt input begins at column 2.');
    const partial = screen(); partial.contents[1].style = [{ repeats: 4 }, { repeats: 25, faint: true }];
    expect(hasOnlyGhostSuggestion(partial)).toBe(false);
  });
  it('requires explicit cursor and style evidence', () => {
    const noStyle = screen(); noStyle.contents[1].style = [];
    expect(hasOnlyGhostSuggestion(noStyle)).toBe(false);
    const noWidths = screen('real draft', {}); noWidths.contents[1].codePointsPerCell = [];
    expect(hasOnlyGhostSuggestion(noWidths)).toBe(false);
    const noRange = screen(); delete noRange.windowedCoordRange;
    expect(hasOnlyGhostSuggestion(noRange)).toBe(false);
    const otherRow = screen(); otherRow.cursor.y = 100;
    expect(hasOnlyGhostSuggestion(otherRow)).toBe(false);
  });
  it('checks wrapped continuation lines for real input', () => {
    const wrapped = screen('suggestion'); wrapped.contents[1].continuation = 2;
    wrapped.contents.splice(2, 0, { text: 'actual draft', codePointsPerCell: [{ repeats: 12 }], style: [{ repeats: 12 }] });
    expect(hasOnlyGhostSuggestion(wrapped)).toBe(false);
    wrapped.contents[2].style = [{ repeats: 12, faint: true }];
    expect(hasOnlyGhostSuggestion(wrapped)).toBe(true);
  });
  it('rejects an unmappable Unicode continuation after a styled suggestion', () => {
    const wrapped = screen('suggestion');
    wrapped.contents[1].continuation = 2;
    wrapped.contents.splice(2, 0, { text: '真实草稿', style: [{ repeats: 4 }] });
    expect(ghostSuggestionBlocker(wrapped)).toContain('matching character cells');
    expect(hasOnlyGhostSuggestion(wrapped)).toBe(false);
  });
  it('rejects a missing continuation after a styled suggestion', () => {
    const wrapped = screen('suggestion');
    wrapped.contents[1].continuation = 2;
    wrapped.contents.length = 2;
    expect(hasOnlyGhostSuggestion(wrapped)).toBe(false);
  });
  it('maps Unicode combining characters and wide cells before checking styles', () => {
    const unicode = screen('ñ好');
    unicode.contents[1].codePointsPerCell = [{ repeats: 2 }, { numCodePoints: 2, repeats: 1 }, { numCodePoints: 1, repeats: 1 }, { numCodePoints: 0, repeats: 1 }];
    unicode.contents[1].style = [{ repeats: 2 }, { repeats: 3, faint: true }];
    expect(hasOnlyGhostSuggestion(unicode)).toBe(true);
  });
});

describe('iTerm empty prompt cursor recognition', () => {
  it('accepts a blank prompt at the cursor and rejects old prompts and drafts', () => {
    const blank = screen('', {});
    expect(hasEmptyPromptAtCursor(blank)).toBe(true);
    const oldPrompt = screen('', {}); oldPrompt.cursor.y = 100;
    expect(hasEmptyPromptAtCursor(oldPrompt)).toBe(false);
    expect(hasEmptyPromptAtCursor(screen('unsent draft', {}))).toBe(false);
  });
  it('accepts a blank Codex prompt with multiple spaces before the cursor', () => {
    const blank = screen('', {});
    blank.contents[1] = { text: '›  ', codePointsPerCell: [{ repeats: 3 }], style: [{ repeats: 3 }] };
    blank.cursor.x = 3;
    expect(hasEmptyPromptAtCursor(blank)).toBe(true);
  });
  it('rejects a blank first row with a continuation draft', () => {
    const wrapped = screen('', {}); wrapped.contents[1].continuation = 2;
    wrapped.contents.splice(2, 0, { text: 'more input' });
    expect(hasEmptyPromptAtCursor(wrapped)).toBe(false);
  });
});
