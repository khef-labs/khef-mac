import { describe, expect, it } from 'vitest';
import { hasEmptyPromptAtCursor, hasOnlyGhostSuggestion, type ItermScreen, type ItermStyle } from '../../src/services/iterm-screen';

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
  it('accepts italic ghost suggestions', () => {
    expect(hasOnlyGhostSuggestion(screen('another suggestion', { italic: true }))).toBe(true);
  });
  it('rejects a real draft even with the cursor moved to the beginning', () => {
    expect(hasOnlyGhostSuggestion(screen('fix the claude compact stall', {}))).toBe(false);
    expect(hasOnlyGhostSuggestion(screen('Implement {feature}', {}))).toBe(false);
  });
  it('rejects accepted suggestions and partially typed input', () => {
    const accepted = screen(); accepted.cursor.x = 30;
    expect(hasOnlyGhostSuggestion(accepted)).toBe(false);
    const partial = screen(); partial.contents[1].style = [{ repeats: 4 }, { repeats: 25, faint: true }];
    expect(hasOnlyGhostSuggestion(partial)).toBe(false);
  });
  it('requires explicit cursor and style evidence', () => {
    const noStyle = screen(); noStyle.contents[1].style = [];
    expect(hasOnlyGhostSuggestion(noStyle)).toBe(false);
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
  it('rejects a blank first row with a continuation draft', () => {
    const wrapped = screen('', {}); wrapped.contents[1].continuation = 2;
    wrapped.contents.splice(2, 0, { text: 'more input' });
    expect(hasEmptyPromptAtCursor(wrapped)).toBe(false);
  });
});
