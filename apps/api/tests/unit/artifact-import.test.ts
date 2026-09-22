import { describe, it, expect } from 'vitest';
import { classifyArtifactHtml, convertArtifactToMarkdown, looksLikeHtml } from '../../src/services/artifact-import';

const wrap = (body: string) => `<!DOCTYPE html><html><head><title>Test</title></head><body>${body}</body></html>`;

describe('artifact-import', () => {
  describe('looksLikeHtml', () => {
    it('rejects a bare artifact URL', () => {
      expect(looksLikeHtml('https://claude.ai/artifact/2vS5eMUYcua4dye7pq1Jnm')).toBe(false);
    });

    it('rejects a bare artifact ID', () => {
      expect(looksLikeHtml('2vS5eMUYcua4dye7pq1Jnm')).toBe(false);
    });

    it('rejects plain prose with no tags', () => {
      expect(looksLikeHtml('just some plain text, not html at all')).toBe(false);
    });

    it('rejects an empty or whitespace-only string', () => {
      expect(looksLikeHtml('')).toBe(false);
      expect(looksLikeHtml('   ')).toBe(false);
    });

    it('accepts a real HTML document', () => {
      expect(looksLikeHtml(wrap('<p>Text</p>'))).toBe(true);
    });

    it('accepts a bare HTML fragment (no <!DOCTYPE>/<html> wrapper)', () => {
      expect(looksLikeHtml('<div>Just a fragment</div>')).toBe(true);
    });
  });

  describe('classifyArtifactHtml', () => {
    it('classifies plain static content with no script as document', () => {
      const html = wrap('<h1>Status Report</h1><p>All systems nominal.</p>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('document');
    });

    it('classifies content with a <canvas> element as interactive', () => {
      const html = wrap('<canvas id="chart"></canvas><script>ctx.fillRect(0,0,10,10);</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
      expect(result.reasons.some((r) => r.includes('canvas'))).toBe(true);
    });

    it('classifies setInterval-driven countdown as interactive', () => {
      const html = wrap(
        '<div id="d">25:00</div><script>setInterval(function(){ tick(); }, 1000);</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('classifies AudioContext usage as interactive', () => {
      const html = wrap('<script>var ctx = new AudioContext();</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('classifies requestAnimationFrame-driven visuals as interactive', () => {
      const html = wrap('<script>function loop(){ requestAnimationFrame(loop); } loop();</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('classifies inline onclick handlers as interactive, not document — even when the handler body is a cosmetic classList call', () => {
      // Inline event-handler attributes are treated as unproven (the handler
      // could do anything); classList.toggle appearing inside the attribute
      // string is not a substitute for positively proving the whole handler
      // is cosmetic-only. See COSMETIC_CALL_PATTERNS docstring.
      const html = wrap(
        '<div class="faq"><button onclick="this.parentElement.classList.toggle(\'open\')">Q1</button><div>Answer text here in full.</div></div>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('classifies a forEach/addEventListener/classList-only accordion script as document (real cosmetic-only case)', () => {
      const html = wrap(
        '<div class="faq"><button class="q">Q1</button><div>Answer text here in full.</div></div>' +
          '<script>document.querySelectorAll(".q").forEach(function(btn) { btn.addEventListener("click", function() { btn.parentElement.classList.toggle("open"); }); });</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('document');
    });

    // Regression coverage for the review finding: a script combining a
    // cosmetic call with arbitrary other behavior must NOT be classified as
    // document just because a cosmetic pattern also appears somewhere in it.
    it('classifies classList.toggle combined with arbitrary other behavior as unknown, not document', () => {
      const html = wrap(
        '<div id="panel">Content</div>' +
          '<script>saveState(); panel.classList.toggle("open");</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    // Round-2 review: per-callee allowlisting missed non-call statements
    // entirely. These must all be `unknown`, not `document`.
    it('classifies a bare assignment (window.location) combined with a cosmetic call as unknown', () => {
      const html = wrap(
        '<div id="panel">Content</div><script>window.location = "/logout"; panel.classList.toggle("open");</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies an addEventListener callback with real behavior (increment + assign) plus a cosmetic call as unknown', () => {
      const html = wrap(
        '<button id="b">+</button><output id="out"></output>' +
          '<script>var counter = 0; document.getElementById("b").addEventListener("click", function(){ counter += 1; document.getElementById("out").value = counter; panel.classList.toggle("open"); });</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies an optional-call (saveState?.()) combined with a cosmetic call as unknown', () => {
      const html = wrap(
        '<div id="panel">Content</div><script>saveState?.(); panel.classList.toggle("open");</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies a second, non-aria setAttribute alongside an aria one as unknown (per-feature check is not global)', () => {
      const html = wrap(
        '<div id="panel">Content</div><script>panel.setAttribute("aria-expanded", "true"); panel.setAttribute("onclick", "doEvil()");</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies a second sort() with a custom comparator alongside a numeric one as unknown', () => {
      const html = wrap(
        '<script>rows.sort(function(a,b){ return a - b; }); other.sort(customComparator);</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    // Round-3 review: the anchored templates' expression SLOTS were
    // unrestricted, so an aria value or sort comparator body could itself
    // contain a real side effect and still match the template.
    it('classifies an aria setAttribute whose value is an assignment expression as unknown, not document', () => {
      const html = wrap('<script>el.setAttribute("aria-expanded", window.location = "/logout");</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies a sort comparator that calls a function as unknown, not document', () => {
      const html = wrap('<script>rows.sort(function(a,b){ return evil() - a; });</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies a sort comparator using increment/member-access as unknown, not document', () => {
      const html = wrap('<script>rows.sort(function(a,b){ return state.count++ - b; });</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('still classifies a genuine numeric comparator sort (a-b or b-a, either order) as document', () => {
      expect(classifyArtifactHtml(wrap('<script>rows.sort(function(a,b){ return a - b; });</script>')).verdict).toBe('document');
      expect(classifyArtifactHtml(wrap('<script>rows.sort(function(x,y){ return y - x; });</script>')).verdict).toBe('document');
    });

    it('still classifies a genuine aria string-literal toggle as document', () => {
      const html = wrap('<script>el.setAttribute("aria-expanded", "true");</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('document');
    });

    // Round-4 review: STR accepted backtick template literals, whose
    // ${...} interpolation executes arbitrary JS — and treated all three
    // quote characters as one interchangeable class, permitting mismatched
    // open/close quotes.
    it('classifies aria setAttribute with a backtick template literal (${...} interpolation) as unknown, not document', () => {
      const html = wrap('<script>el.setAttribute("aria-label", `${evil()}`);</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies classList.toggle with a backtick template literal as unknown, not document', () => {
      const html = wrap('<script>el.classList.toggle(`${evil()}`);</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies querySelectorAll with a backtick template literal as unknown, not document', () => {
      const html = wrap(
        '<script>document.querySelectorAll(`${evil()}`).forEach(function(btn) { btn.addEventListener("click", function() { btn.parentElement.classList.toggle("open"); }); });</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('classifies a classList.toggle call with mismatched quote types as unknown, not document', () => {
      const html = wrap("<script>el.classList.toggle('open\");</script>");
      const result = classifyArtifactHtml(html);
      expect(result.verdict).not.toBe('document');
    });

    it('still classifies genuine single- and double-quoted string literals as document', () => {
      expect(classifyArtifactHtml(wrap('<script>el.classList.toggle("open");</script>')).verdict).toBe('document');
      expect(classifyArtifactHtml(wrap("<script>el.classList.toggle('open');</script>")).verdict).toBe('document');
    });

    it('classifies an inline calculator (onclick + arithmetic, no <script>) as interactive, not document', () => {
      const html = wrap(
        '<input id="a" /><input id="b" /><button onclick="document.getElementById(\'result\').textContent = Number(a.value) + Number(b.value)">Add</button><div id="result"></div>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('classifies a native <form> with no script as interactive, not document', () => {
      const html = wrap('<form action="/submit" method="post"><input name="email" /><button type="submit">Send</button></form>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('classifies CSS-only @keyframes animation (no JS) as interactive, not document', () => {
      const html = wrap('<style>@keyframes spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }</style><div class="spinner"></div>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('interactive');
    });

    it('does not false-positive on interactive-API mentions inside a <pre>/<code> example', () => {
      // A tutorial-style document showing setInterval/fetch as a code sample
      // must not be misclassified as interactive just because the token
      // appears in prose/code-block text rather than an executing script.
      const html = wrap(
        '<h1>JS Timers Guide</h1><p>Example:</p><pre><code>setInterval(function() { console.log("tick"); }, 1000);\nfetch("/api/data");</code></pre><p>That is how it works.</p>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('document');
    });

    it('classifies cosmetic-only sort (existing rows reordered) as document', () => {
      const html = wrap(
        '<table id="t"><tr><td>A</td></tr><tr><td>B</td></tr></table><script>rows.sort(function(a,b){ return a - b; });</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('document');
    });

    it('classifies addEventListener click handlers as unknown, not document (cannot positively confirm cosmetic-only)', () => {
      const html = wrap(
        '<button id="b">Toggle</button><script>document.getElementById("b").addEventListener("click", function(){ this.classList.toggle("open"); });</script>'
      );
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies innerHTML-writing scripts as unknown (content may not be in static markup)', () => {
      const html = wrap('<div id="out"></div><script>document.getElementById("out").innerHTML = "<p>Generated</p>";</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies fetch-driven content as unknown', () => {
      const html = wrap('<div id="out"></div><script>fetch("/api/data").then(r => r.json());</script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies external/module scripts as unknown (cannot statically confirm behavior)', () => {
      const html = wrap('<div id="app"></div><script type="module" src="app.js"></script>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies non-trivial static SVG (a chart) as unknown, not document — Turndown would drop it silently', () => {
      const html = wrap('<svg width="100" height="100"><circle cx="50" cy="50" r="40" /></svg><p>A circle chart.</p>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies a viewBox path-based SVG diagram as unknown, not document', () => {
      const html = wrap('<svg viewBox="0 0 100 100"><path d="M10 10 H 90 V 90 H 10 Z" /></svg>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies a genuinely empty SVG wrapper as document', () => {
      const html = wrap('<svg></svg><p>Just prose.</p>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('document');
    });

    it('classifies an SVG containing <defs> (non-empty child markup) as unknown, not document', () => {
      // Round-3 review: the "known drawing primitives" enumeration missed
      // <image>/<use>/<foreignObject> and any other content-bearing element.
      // The safe rule is now the inverse — ANY non-whitespace child content
      // (tags or text) makes the SVG non-trivial, not just a specific tag list.
      const html = wrap('<svg><defs></defs></svg><p>Just prose.</p>');
      const result = classifyArtifactHtml(html);
      expect(result.verdict).toBe('unknown');
    });

    it('classifies SVG <image>/<use>/<foreignObject> content as unknown, not document', () => {
      const cases = [
        '<svg><image href="chart.png"/></svg>',
        '<svg><use href="#chart"/></svg>',
        '<svg><foreignObject><div>content</div></foreignObject></svg>',
      ];
      for (const svg of cases) {
        const result = classifyArtifactHtml(wrap(svg));
        expect(result.verdict).toBe('unknown');
      }
    });

    it('converting a non-trivial SVG document to markdown would silently drop it — confirms why unknown is required', () => {
      const html = '<!DOCTYPE html><html><body><svg width="100" height="100"><circle cx="50" cy="50" r="40" /></svg></body></html>';
      const md = convertArtifactToMarkdown(html);
      expect(md.trim()).toBe('');
    });

    it('never executes script content — classification is purely static source analysis', () => {
      // A script that would throw or hang if executed must not affect classification outcome or throw.
      const html = wrap('<script>while(true){}</script>');
      expect(() => classifyArtifactHtml(html)).not.toThrow();
    });
  });

  describe('convertArtifactToMarkdown', () => {
    it('converts headings, paragraphs, and lists', () => {
      const html = wrap('<h1>Title</h1><p>Body text.</p><ul><li>One</li><li>Two</li></ul>');
      const md = convertArtifactToMarkdown(html);
      expect(md).toContain('# Title');
      expect(md).toContain('Body text.');
      expect(md).toContain('One');
      expect(md).toContain('Two');
    });

    it('converts GFM tables (requires turndown-plugin-gfm)', () => {
      const html = wrap(
        '<table><tr><th>Owner</th><th>Status</th></tr><tr><td>Alice</td><td>Done</td></tr></table>'
      );
      const md = convertArtifactToMarkdown(html);
      expect(md).toContain('| Owner | Status |');
      expect(md).toContain('| Alice | Done |');
    });

    it('strips <style> and <script> content before conversion', () => {
      const html = wrap('<style>.x{color:red}</style><script>doStuff();</script><p>Visible text.</p>');
      const md = convertArtifactToMarkdown(html);
      expect(md).not.toContain('color:red');
      expect(md).not.toContain('doStuff');
      expect(md).toContain('Visible text.');
    });

    it('converts fenced code blocks', () => {
      const html = wrap('<pre><code>const x = 1;</code></pre>');
      const md = convertArtifactToMarkdown(html);
      expect(md).toContain('```');
      expect(md).toContain('const x = 1;');
    });
  });
});
