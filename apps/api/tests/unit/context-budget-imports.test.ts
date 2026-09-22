import { describe, it, expect } from 'vitest';
import { extractImports } from '../../src/services/context-budget';

/**
 * `@path` imports in the CLAUDE.md chain. The bare-filename form (`@README.md`)
 * was silently skipped for a while: the regex required a `/`, so a sibling file
 * imported without one never counted toward the budget.
 */
describe('extractImports', () => {
  it('reads a bare filename in the same directory', () => {
    expect(extractImports('@README.md')).toEqual(['README.md']);
    expect(extractImports('@CLAUDE.md')).toEqual(['CLAUDE.md']);
    expect(extractImports('see @KF-GLOSSARY.md here')).toEqual(['KF-GLOSSARY.md']);
  });

  it('reads explicit path forms', () => {
    expect(extractImports('@./README.md')).toEqual(['./README.md']);
    expect(extractImports('@../sibling.md')).toEqual(['../sibling.md']);
    expect(extractImports('@~/.claude/KF-RULES.md')).toEqual(['~/.claude/KF-RULES.md']);
    expect(extractImports('@/abs/path.md')).toEqual(['/abs/path.md']);
    expect(extractImports('@docs/guide.md')).toEqual(['docs/guide.md']);
  });

  it('ignores email addresses', () => {
    // The `@` is preceded by a word character, so it is never an import.
    expect(extractImports('email me@example.com')).toEqual([]);
    expect(extractImports('contact me@ex.co today')).toEqual([]);
    expect(extractImports('word@file.md')).toEqual([]);
  });

  it('ignores a bare token with no extension', () => {
    expect(extractImports('@notes')).toEqual([]);
  });

  it('ignores imports inside code fences', () => {
    expect(extractImports('```\n@README.md\n```')).toEqual([]);
  });

  it('reads several imports from one document', () => {
    const doc = '# Title\n\n@README.md\n@sub/child.md\n@~/.claude/CLAUDE.md\n';
    expect(extractImports(doc)).toEqual(['README.md', 'sub/child.md', '~/.claude/CLAUDE.md']);
  });
});
