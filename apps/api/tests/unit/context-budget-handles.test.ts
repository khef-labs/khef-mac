import { describe, it, expect } from 'vitest';
import { readGeneratedHandle } from '../../src/services/context-budget';

/**
 * Knowledge and rules files carry the memory handle in frontmatter. The budget
 * panel reads it so it can link a file row to the memory it came from instead
 * of showing a filesystem path.
 */
describe('readGeneratedHandle', () => {
  const knowledge = (handle: string) =>
    `<!-- KHEF-KNOWLEDGE-GENERATED -->\n---\nhandle: ${handle}\n---\n\n# Title\n\nBody.`;
  const rules = (handle: string) =>
    `<!-- KHEF-RULES-GENERATED -->\n---\nhandle: ${handle}\n---\n\n# Rule\n\nBody.`;

  it('reads the handle from a generated knowledge file', () => {
    expect(readGeneratedHandle(knowledge('ctx-db-schema'))).toBe('ctx-db-schema');
  });

  it('reads the handle from a generated rules file', () => {
    expect(readGeneratedHandle(rules('commit-conventions'))).toBe('commit-conventions');
  });

  it('ignores a file with no generated marker', () => {
    // Hand-maintained files (KF-RULES-MANUAL.md) may still have frontmatter;
    // without the marker they are not memory-backed and must not be linked.
    expect(readGeneratedHandle('---\nhandle: not-generated\n---\n\n# Manual')).toBeUndefined();
  });

  it('ignores a generated file with no handle key', () => {
    expect(readGeneratedHandle('<!-- KHEF-KNOWLEDGE-GENERATED -->\n\n# No frontmatter')).toBeUndefined();
  });

  it('does not match a handle-like line further down the body', () => {
    // Only the frontmatter near the top counts; prose mentioning "handle:" is
    // not an identity claim.
    const body = `<!-- KHEF-KNOWLEDGE-GENERATED -->\n---\nhandle: real-one\n---\n\n${'x'.repeat(500)}\nhandle: fake-one\n`;
    expect(readGeneratedHandle(body)).toBe('real-one');
  });

  it('rejects a handle that is not a valid khef handle', () => {
    expect(readGeneratedHandle(knowledge('Not A Handle'))).toBeUndefined();
    expect(readGeneratedHandle(knowledge('-leading-dash'))).toBeUndefined();
  });

  it('returns undefined for empty content', () => {
    expect(readGeneratedHandle('')).toBeUndefined();
  });
});
