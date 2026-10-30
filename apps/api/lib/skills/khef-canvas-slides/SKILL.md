---
name: khef-canvas-slides
description: Create or edit Khef canvas slideshows with animated content and progressive reveals. Use for requests for canvas slide decks, richer presentations, or fade-in slide content.
---

# Khef canvas slides

Build presentations from Khef canvas memories. Each memory is one navigable slide; an ordered collection groups the deck. Markdown memories can also appear in the same slideshow.

## Author the deck

1. Find the target project and any existing slides or collection. Use Khef memory and collection tools for live content. For a seeded deck, edit its source files under `apps/api/db/seed/memories/<project>/` and keep the seed collection ordering in sync.
2. Create one `canvas` memory per scene. Give each a distinct title and handle. Put a complete HTML document in its content, with its own CSS and optional JavaScript. Canvas content runs in a sandboxed iframe, so keep required styling and assets self-contained or use URLs the iframe can load.
3. Wrap the visible slide in one `data-khef-slide` element. Put the slide background, border, and stable frame on that element. Put the text, images, charts, and other entrance content in its child elements.
4. Put `data-khef-reveal` on each element that should appear on a separate advance. The slideshow reveals these in document order before moving to the next memory. Keep reveal items outside any container whose own entrance animation would hide them.
5. Add the memories to an ordered collection in presentation order. Use `create_collection` and `add_to_collection` for live decks. A collection provides the sequence and slide count when the presentation opens from that collection.

## Motion and navigation

- On activation, Khef fades the direct child elements of `data-khef-slide` while the slide frame stays fixed. Use `data-khef-fade` for other content that should join that fade. Do not animate or reposition the outer slide frame just to produce a transition; that caused a visible bounce in the demo.
- Khef controls reveal steps and navigation with Right/Left arrows, Page Down/Up, Space, and the slideshow controls. Avoid a second key handler for those keys in slide content.
- Add `@media (prefers-reduced-motion: reduce)` for any custom CSS motion. Khef disables its built-in entrance and reveal movement under that preference.
- Keep the document responsive so the entire slide fits the presentation viewport. Preview adjacent slides together, including the transition, to catch frame movement, a blank loading flash, clipping, or double fades.

## Minimal structure

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    html, body { margin: 0; min-height: 100%; }
    .slide { min-height: 100vh; background: #101827; color: white; padding: 5vw; }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; } }
  </style>
</head>
<body>
  <section class="slide" data-khef-slide aria-label="Slide title">
    <h1>Slide title</h1>
    <p data-khef-reveal>First reveal</p>
    <p data-khef-reveal>Second reveal</p>
  </section>
</body>
</html>
```

For exact bridge behavior, read `apps/ui/src/components/canvas/CanvasViewer.tsx`. The existing Khef Demo canvas slides show a complete deck, but the pattern above is enough to start a new one.
