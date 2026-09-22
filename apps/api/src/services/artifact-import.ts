/**
 * Claude Artifact import: classification and HTML-to-Markdown conversion.
 *
 * Classification is source-analysis only — never executes artifact
 * JavaScript server-side (security/determinism risk; see the
 * import-claude-artifact plan memory for the full rationale).
 */

import TurndownService from 'turndown'
import { gfm } from 'turndown-plugin-gfm'

export type ArtifactVerdict = 'document' | 'interactive' | 'unknown'

export interface ClassifyResult {
  verdict: ArtifactVerdict
  confidence: number
  reasons: string[]
}

// Structural markup signals: checked against the raw HTML since they are
// tags/attributes, not script behavior — safe to scan the whole document.
const INTERACTIVE_MARKUP_SIGNALS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /<canvas[\s>]/i, reason: 'contains a <canvas> element' },
  { pattern: /<form[\s>]/i, reason: 'contains a <form> element (native form submission behavior)' },
  { pattern: /@keyframes\b/i, reason: 'uses CSS @keyframes animation' },
  { pattern: /\son[a-z]+\s*=\s*["'][^"']*\S[^"']*["']/i, reason: 'contains an inline event-handler attribute (e.g. onclick)' },
]

// Matches every <svg>...</svg> block so its drawing content can be checked
// for triviality. Turndown drops SVG entirely (produces empty output), so
// an SVG carrying real visual information (a chart, a diagram, an icon with
// actual paths) must never be silently flattened to nothing.
const SVG_BLOCK_PATTERN = /<svg[^>]*>([\s\S]*?)<\/svg>/gi

function hasNonTrivialStaticSvg(html: string): boolean {
  // Enumerating "drawing primitive" tags (path/circle/rect/...) was tried
  // and found incomplete — it misses <image>, <use>, <foreignObject>, and
  // any other element that can carry real visual/semantic content, all of
  // which Turndown also drops to nothing. The safe rule is the inverse:
  // any SVG block with non-whitespace child content (tags OR text) is
  // treated as potentially meaningful. Only a genuinely empty wrapper
  // (`<svg></svg>`, `<svg><defs></defs></svg>` with nothing else, etc.) is
  // trivial enough to assume safe.
  let match: RegExpExecArray | null
  SVG_BLOCK_PATTERN.lastIndex = 0
  while ((match = SVG_BLOCK_PATTERN.exec(html)) !== null) {
    const innerText = match[1].replace(/<[^>]*>/g, '').trim()
    const hasChildTags = /<\w/.test(match[1])
    if (innerText || hasChildTags) return true
  }
  return false
}

// JS-behavior signals: checked ONLY against extracted <script> body content,
// never the whole HTML string. Scanning the full document would false-
// positive on prose/code examples inside <pre>/<code> blocks that merely
// *mention* these APIs (e.g. a tutorial page showing `setInterval(` as a
// code sample) without any of it running.
const INTERACTIVE_SCRIPT_SIGNALS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /createElementNS\s*\(\s*['"`][^'"`]*svg/i, reason: 'JS dynamically creates SVG content' },
  { pattern: /\.appendChild\s*\(/i, reason: 'JS appends DOM nodes (possible dynamic content)' },
  { pattern: /AudioContext/i, reason: 'uses the Web Audio API' },
  { pattern: /SpeechSynthesis|SpeechRecognition/i, reason: 'uses the Speech Synthesis/Recognition API' },
  { pattern: /requestAnimationFrame/i, reason: 'uses requestAnimationFrame' },
  { pattern: /setInterval\s*\(/i, reason: 'uses setInterval' },
]

// Signals that indicate a <script> is present and doing SOMETHING, but not
// positively confirmed as cosmetic-only. Also checked only against script
// body content (module/external-script tag signals are the one exception —
// those are markup, not behavior, so they're checked separately below).
//
// addEventListener is intentionally NOT a blanket signal here — it is a
// valid cosmetic call shape (event delegation for a click-to-toggle
// accordion) and is instead judged by isCosmeticOnlyScript's callee-shape
// allowlist below, which only accepts it when nothing else unrecognized is
// happening in the same script.
const AMBIGUOUS_SCRIPT_SIGNALS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\.innerHTML\s*=/i, reason: 'JS writes innerHTML (content may not be present in static markup)' },
  { pattern: /\.textContent\s*=/i, reason: 'JS writes textContent (content may not be present in static markup)' },
  { pattern: /\bfetch\s*\(/i, reason: 'JS makes network requests' },
  { pattern: /\.createElement\s*\(/i, reason: 'JS creates new DOM elements' },
]

function extractScriptContents(html: string): string[] {
  const scripts: string[] = []
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    if (match[1].trim()) scripts.push(match[1])
  }
  return scripts
}

// Reusable sub-patterns for the anchored templates below. Each captures a
// single well-understood side effect and nothing else.
const IDENT = `[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*` // dotted identifier chain, e.g. btn.parentElement
// Ordinary single- or double-quoted JS string literals ONLY — matched as two
// independent alternatives (single-quoted body / double-quoted body), never
// a shared opening/closing character class. A shared class both (a) allows
// mismatched quote types ('foo") and, critically, (b) allows BACKTICKS,
// whose template-literal ${...} interpolation executes arbitrary JS —
// `el.setAttribute("aria-label", \`${evil()}\`)` must never be treated as a
// safe string constant. Backticks are excluded entirely; a script using one
// anywhere in one of these slots does not match and falls through to
// `unknown`.
const STR = `(?:'(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")`
const ARIA_ATTR_NAME = `(?:'aria-[\\w-]+'|"aria-[\\w-]+")`
// The aria VALUE must be a plain string or boolean literal — never an
// arbitrary expression. `el.setAttribute("aria-expanded", window.location =
// "/logout")` must not match: an assignment/call/identifier as the value is
// a real side effect, not a safe toggle-state string.
const ARIA_VALUE = `(?:${STR}|true|false)`
// The sort comparator body must be EXACTLY `a - b` or `b - a` using the
// callback's own declared parameter names — no calls, no member access, no
// increment/decrement, no other operators. `evil() - a`, `state.count++ - b`,
// and anything else are real side effects or unproven behavior.
const NUMERIC_SORT_CALLBACK = `function\\s*\\(\\s*(\\w+)\\s*,\\s*(\\w+)\\s*\\)\\s*\\{\\s*return\\s+(?:\\1\\s*-\\s*\\2|\\2\\s*-\\s*\\1)\\s*;?\\s*\\}`

const CLASS_TOGGLE = `${IDENT}\\.classList\\.(?:add|remove|toggle)\\(${STR}\\)\\s*;?`
const ARIA_SET = `${IDENT}\\.setAttribute\\(\\s*${ARIA_ATTR_NAME}\\s*,\\s*${ARIA_VALUE}\\s*\\)\\s*;?`

/**
 * Anchored whole-script templates for provably cosmetic-only scripts.
 *
 * Each entry must match the ENTIRE script (after whitespace normalization),
 * start to finish — not "the script contains this somewhere." This is the
 * only sound way to do this with regex alone: per-callee or per-statement
 * allowlisting (tried and abandoned — see git history on this file) always
 * has a gap, because it can only reject constructs it recognizes as
 * "disallowed," and anything it doesn't recognize at all (a bare assignment
 * like `window.location = "/logout"`, a compound expression like
 * `counter += 1`, an optional-call `saveState?.()`) slips through
 * unexamined. A whole-script anchor has no such gap: content outside the
 * template literally cannot exist in a script that matches.
 *
 * Kept intentionally small. Anything not matching one of these exactly is
 * `unknown`, never `document` — including scripts that are "almost" one of
 * these templates but have one extra statement.
 */
const COSMETIC_SCRIPT_TEMPLATES: RegExp[] = [
  // A single classList toggle/add/remove call, nothing else.
  new RegExp(`^${CLASS_TOGGLE}$`, 'i'),
  // A single aria-* setAttribute call, nothing else.
  new RegExp(`^${ARIA_SET}$`, 'i'),
  // Both together (common accordion pattern: toggle class + sync aria state).
  new RegExp(`^${CLASS_TOGGLE}\\s*${ARIA_SET}$`, 'i'),
  new RegExp(`^${ARIA_SET}\\s*${CLASS_TOGGLE}$`, 'i'),
  // document.querySelectorAll(...).forEach(function(el) { el.addEventListener
  // ('click', function() { <classList and/or aria calls only> }); })
  new RegExp(
    `^document\\.querySelectorAll?\\(${STR}\\)\\.forEach\\(function\\s*\\(\\s*\\w+\\s*\\)\\s*\\{\\s*` +
      `${IDENT}\\.addEventListener\\(\\s*${STR}\\s*,\\s*function\\s*\\(\\s*\\)\\s*\\{\\s*` +
      `(?:(?:${CLASS_TOGGLE}|${ARIA_SET})\\s*)+` +
      `\\}\\s*\\)\\s*;?\\s*\\}\\s*\\)\\s*;?$`,
    'i'
  ),
  // A single numeric-comparator sort call, nothing else.
  new RegExp(`^${IDENT}\\.sort\\(\\s*${NUMERIC_SORT_CALLBACK}\\s*\\)\\s*;?$`, 'i'),
]

/**
 * Proves a script is cosmetic-only by requiring the ENTIRE script (after
 * collapsing whitespace) to match one of the anchored templates above. See
 * the templates' docstring for why this replaced per-call/per-statement
 * allowlisting.
 */
function isCosmeticOnlyScript(script: string): boolean {
  const normalized = script.replace(/\s+/g, ' ').trim()
  if (!normalized) return false
  return COSMETIC_SCRIPT_TEMPLATES.some((pattern) => pattern.test(normalized))
}

// A minimal shape check for "is this actually HTML" — not a full parser,
// just enough to reject the common non-HTML inputs a free-text job-input
// field invites: a bare artifact URL, a bare artifact ID, or plain prose.
// None of those contain a single HTML tag; any real artifact document does
// (at minimum <html>/<body>/<div>/etc.). This is intentionally permissive
// about malformed/partial HTML — it only rejects input with NO tags at all.
const HTML_TAG_PATTERN = /<([a-z][a-z0-9]*)\b[^>]*>/i

export function looksLikeHtml(input: string): boolean {
  return HTML_TAG_PATTERN.test(input)
}

export function classifyArtifactHtml(html: string): ClassifyResult {
  const reasons: string[] = []

  // Markup signals scan the full document — they're tags/attributes, not
  // script behavior, so there's no "mentioned in a code example" false
  // positive risk here.
  for (const { pattern, reason } of INTERACTIVE_MARKUP_SIGNALS) {
    if (pattern.test(html)) reasons.push(reason)
  }

  const inlineScripts = extractScriptContents(html)
  const hasExternalScript = /<script[^>]+src=/i.test(html)
  const hasModuleScript = /<script[^>]+type=["']module["']/i.test(html)
  const scriptText = inlineScripts.join('\n')

  // JS-behavior signals scan ONLY extracted <script> bodies, never the raw
  // HTML — a <pre>/<code> block showing `setInterval(` as a text example
  // must not trigger this.
  for (const { pattern, reason } of INTERACTIVE_SCRIPT_SIGNALS) {
    if (pattern.test(scriptText)) reasons.push(reason)
  }

  if (reasons.length > 0) {
    return { verdict: 'interactive', confidence: 0.9, reasons }
  }

  const ambiguousReasons: string[] = []
  for (const { pattern, reason } of AMBIGUOUS_SCRIPT_SIGNALS) {
    if (pattern.test(scriptText)) ambiguousReasons.push(reason)
  }
  if (ambiguousReasons.length > 0 || hasExternalScript || hasModuleScript) {
    const markupReasons: string[] = []
    if (hasExternalScript) markupReasons.push('contains an external script (cannot statically confirm behavior)')
    if (hasModuleScript) markupReasons.push('contains a module script')
    return {
      verdict: 'unknown',
      confidence: 0.5,
      reasons: [...markupReasons, ...ambiguousReasons],
    }
  }

  // A non-trivial static SVG (chart, diagram, icon with real path data) is
  // the visual content itself. Turndown drops <svg> entirely, producing
  // empty output, so this must never be silently classified as `document`
  // regardless of what the script signals say — the loss is in the
  // conversion step, not in script behavior.
  if (hasNonTrivialStaticSvg(html)) {
    return {
      verdict: 'unknown',
      confidence: 0.5,
      reasons: ['contains non-trivial static SVG content — Markdown conversion would silently drop it (no verified text-preserving representation)'],
    }
  }

  if (inlineScripts.length === 0) {
    return { verdict: 'document', confidence: 0.95, reasons: ['no <script> content or interactive markup found'] }
  }

  const allCosmetic = inlineScripts.every((script) => isCosmeticOnlyScript(script))
  if (allCosmetic) {
    return {
      verdict: 'document',
      confidence: 0.75,
      reasons: ['every inline script matches an anchored cosmetic-only template (class/aria toggling, node reordering) with nothing else present'],
    }
  }

  // Script present but doesn't match a whole-script cosmetic template —
  // conservative default: do not guess it's safe to flatten, even if some
  // individual cosmetic calls are also present.
  return {
    verdict: 'unknown',
    confidence: 0.4,
    reasons: ['script content present but does not match a known cosmetic-only template in full'],
  }
}

const turndownService = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
})
turndownService.use(gfm)

export function convertArtifactToMarkdown(html: string): string {
  const stripped = html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
  return turndownService.turndown(stripped)
}
