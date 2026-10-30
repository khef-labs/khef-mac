/** A standalone marker starts the next presenter-controlled reveal. */
export const REVEAL_MARKER = /^\s*<!--\s*khef-reveal\s*-->\s*$/gim

export function splitSlideReveals(markdown: string): string[] {
  return markdown.split(REVEAL_MARKER)
}
