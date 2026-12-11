---
name: diagram
description: This skill should be used when the user asks to "create a diagram", "draw an ERD", "make a flowchart", "visualize architecture", "diagram this", or needs help creating Mermaid, D2, PlantUML, or Graphviz diagrams with colors and styling.
---

# Diagram Creation

Create richly styled diagrams as khef `diagram`-type memories using Mermaid, D2, PlantUML, or Graphviz. Diagrams are rendered via Kroki (self-hosted) and stored as code-fenced content.

## Workflow

1. **Clarify the subject** -- what to diagram (ERD, flowchart, sequence, architecture, state machine, etc.)
2. **Pick the best language** based on diagram type (see Language Selection below)
3. **Apply domain-aware color grouping** -- group entities/nodes by domain and assign a consistent color palette
4. **Wrap content in a code fence** -- `` ```mermaid ``, `` ```d2 ``, `` ```plantuml ``, or `` ```graphviz ``
5. **Verify and inspect the render** -- POST to `/api/diagram/preview`, then view the rendered diagram before saving (see Verifying a render below)
6. **Save as a `diagram`-type memory** with descriptive handle, title, and relevant tags

## Verifying a render

Check that the diagram compiles before saving it:

```bash
curl -s -X POST http://localhost:3201/api/diagram/preview \
  -H 'Content-Type: application/json' \
  -d '{"type":"d2","content":"a -> b"}' | head -c 200
```

A `422` with `"Failed to render"` means it did not compile; the message names the line and column.

**Visual inspection is required.** A successful response only proves that Kroki produced an image. View the rendered SVG in the Khef preview or save a PNG from the configured Kroki gateway (`POST /<type>/png`) and open it with an image-viewing tool. Check that all nodes and labels appear, text is readable, nothing overlaps or clips, and colors have enough contrast. Fix visible problems and inspect the new render before saving. If the image cannot be viewed, report that visual validation was not completed; do not describe the diagram as visually checked.

### D2 architecture diagrams: switch the layout engine first

D2's default layout engine (dagre) **crashes** on architecture diagrams once
they have roughly 8 or more containers with edges crossing between them. The
error names no diagram concept and looks like an internal bug:

```
failed to dagre layout: TypeError: Cannot convert undefined or null to object
```

It fails in under a second, so it reads like a syntax error and invites hunting
for a bad line. There is no bad line. The graph is simply denser than dagre
handles, and no amount of editing the nodes will fix it.

**The fix is one line at the top of the diagram:**

```
vars: { d2-config: { layout-engine: elk } }
```

ELK renders the same graphs dagre crashes on, in about two seconds. Measured on
this Kroki: 8 containers x 6 nodes with 48 cross-container edges crashes dagre
and renders fine under ELK; so does 10 x 8.

Reach for this the moment a container-heavy D2 diagram fails, before simplifying
the diagram or removing lines. Adding it pre-emptively to any D2 architecture
diagram is reasonable -- it costs nothing on small graphs.

### Stop after two failed attempts

This is a hard limit. Diagram syntax is a place where a plausible-looking fix
often produces a new error, and it is easy to burn a long stretch of a session
cycling through variations.

1. **First failure** -- read the error, fix that specific thing, retry once.
2. **Second failure** -- stop. Do not try a third variation of the same
   approach.

At the stop point, pick one:

- **Switch the D2 layout engine to ELK** if you have not already, and the
  failure mentions `dagre` (see above). This is the single most common cause of
  a D2 architecture diagram that will not render.
- **Switch to Mermaid.** It is the best-documented language here and handles
  most diagram types. Rewriting in Mermaid beats a third D2 attempt.
- **Simplify.** Drop styling, containers, and icons; get the plain structure
  rendering first, then add styling back one layer at a time.
- **Hand it back.** Save what you have with the error noted, or tell the user
  what is failing. A described diagram is worth more than a long silent retry
  loop.

Never let a diagram consume more than a few minutes of a session. The diagram
is rarely the task -- it illustrates the task.

## Language Selection

| Diagram Type | Recommended Language | Notes |
|-------------|---------------------|-------|
| ERD | **Mermaid** | `erDiagram` with `classDef` + `:::` coloring |
| Flowchart | **Mermaid** | `flowchart TD/LR` with subgraphs |
| Sequence | **Mermaid** or **D2** | Mermaid for simple, D2 for nested |
| State machine | **Mermaid** or **Graphviz** | Graphviz for complex multi-record states |
| Architecture / component | **D2** | Nested containers with per-layer styling. Add `vars: { d2-config: { layout-engine: elk } }` -- the default engine crashes on dense container graphs. If it still fights back twice, switch to Mermaid `flowchart` with `subgraph`. |
| Dependency graph | **Graphviz** | `digraph` with `subgraph cluster_*` grouping |
| Class diagram | **Mermaid** | `classDiagram` with interfaces and relationships |
| Activity / workflow | **PlantUML** | `skinparam` for global theming |
| ERD (alt) | **PlantUML** | `entity` blocks with `skinparam` |
| Gantt / timeline / pie | **Mermaid** | Specialized chart types |
| Mindmap | **Mermaid** | `mindmap` for hierarchical brainstorms; node shapes via `[ ]` `( )` `(( ))` `{{ }}` `)) ((` `) (` |
| Block / grid layout | **Mermaid** or **D2** | D2 for styled grids |

## Color Palette

Use Tailwind-derived colors for consistency. Group entities by domain and assign each domain a fill + stroke pair.

### Standard Domain Colors

| Domain | Fill | Stroke | Mermaid Class |
|--------|------|--------|---------------|
| User / Identity | `#dbeafe` | `#3b82f6` | `classDef user fill:#dbeafe,stroke:#3b82f6` |
| Orders / Transactions | `#dcfce7` | `#22c55e` | `classDef order fill:#dcfce7,stroke:#22c55e` |
| Products / Catalog | `#fef3c7` | `#f59e0b` | `classDef product fill:#fef3c7,stroke:#f59e0b` |
| Inventory / Storage | `#f3e8ff` | `#a855f7` | `classDef inventory fill:#f3e8ff,stroke:#a855f7` |
| External / Integration | `#f3e8ff` | `#a855f7` | (purple, same as above or use pink below) |
| Alerts / Errors | `#fee2e2` | `#ef4444` | `classDef error fill:#fee2e2,stroke:#ef4444` |
| Neutral / Archived | `#f3f4f6` | `#6b7280` | `classDef neutral fill:#f3f4f6,stroke:#6b7280` |
| Pink / Highlight | `#fce7f3` | `#ec4899` | `classDef highlight fill:#fce7f3,stroke:#ec4899` |
| Orange / Warning | `#ffedd5` | `#f97316` | `classDef warning fill:#ffedd5,stroke:#f97316` |
| Teal / Success | `#d1fae5` | `#10b981` | `classDef success fill:#d1fae5,stroke:#10b981` |

Keep to 3-5 color classes per diagram for visual clarity. More colors add noise rather than information.

## Styling by Language

Detailed syntax and examples are in `references/styling-guide.md`. Key patterns:

### Mermaid ERD

```
erDiagram
    classDef user fill:#dbeafe,stroke:#3b82f6
    classDef order fill:#dcfce7,stroke:#22c55e

    USER ||--o{ ORDER : places

    USER { uuid id PK }
    ORDER { uuid id PK }

    USER:::user
    ORDER:::order
```

- `classDef` lines go after `erDiagram`, before relationships
- `:::` assignments go after all entity attribute blocks
- Do NOT use `PK-FK` -- use plain `FK`

### D2

```
container: Label {
  style.fill: "#dcfce7"
  style.stroke: "#22c55e"

  child: Child Node {
    shape: rectangle
    style.fill: "#dcfce7"
  }
}
```

- Quote hex colors in D2: `style.fill: "#dbeafe"`
- Use nested containers for architectural grouping

### Graphviz

```
digraph G {
    node [style="filled", fontname="Helvetica"]
    subgraph cluster_domain {
        style=filled; color="#dbeafe"
        mynode [fillcolor="#93c5fd"]
    }
}
```

- Use `subgraph cluster_*` for grouped coloring
- `fillcolor` for individual nodes, `color` for cluster background

### PlantUML

```
@startuml
skinparam backgroundColor #FEFEFE
skinparam classBackgroundColor #DBEAFE
skinparam classBorderColor #3B82F6
@enduml
```

- `skinparam` sets global theming
- Combine `activityBackgroundColor`, `activityDiamondBackgroundColor`, etc. for activity diagrams

## Memory Frontmatter

When creating a diagram memory, include:

```yaml
---
project: <project-handle>
handle: <kebab-case-name>
title: <Descriptive Title>
type: diagram
tags: [relevant, tags]
svg-max-width: 1250        # Optional: override default max width
export-image-theme: light   # Optional: light or dark for PNG export
---
```

## Syntax Constraints

Follow these to avoid Kroki parse errors:

- **Mermaid flowcharts**: Use `flowchart` not `graph` for the type declaration
- **Mermaid flowchart edge labels**: Use `-->|label|` with no spaces inside the pipes and no unnecessary quotes. Kroki rejects `-->| "label" |`.
- **Mermaid ERD**: Never use `PK-FK` -- use plain `FK` for composite key columns
- **Mermaid ERD classDef**: Place definitions after `erDiagram`, assignments after attribute blocks
- **Mermaid XY charts**: Quote titles containing parentheses: `title "Response Time (ms)"`
- **Mermaid reserved words**: `graph`, `subgraph`, `end`, `style`, `class`, `click` cannot be bare node IDs -- wrap in brackets: `endNode[end]`
- **D2**: Always quote hex colors in `style.*` properties. Unquoted `style.fill: #dbeafe` fails with `missing value after colon` -- the `#` starts a comment.
- **D2 reserved keywords**: these cannot be a bare node id -- `style`, `shape`, `label`, `icon`, `direction`, `near`, `link`, `class`, `classes`, `vars`, `layers`, `width`, `height`, `grid-rows`. Give the node a real id and put the word in the label (`styleNode: style`), or quote it (`"style" -> b`).
- **D2 dagre layout crashes on dense container graphs** (~8+ containers with cross-container edges) with `failed to dagre layout: TypeError`. Add `vars: { d2-config: { layout-engine: elk } }` -- it is a layout limit, not a syntax error.
- **D2 does not reject Mermaid syntax** -- it renders it as literal nodes. Pasting `flowchart TD` into a `d2` block produces a box labeled "flowchart TD" and disconnected nodes rather than an error. If a D2 diagram renders but looks wrong, check the fence language first.
- **All languages**: Wrap content in a code fence matching the language

## Tips

- Always group related entities by domain before assigning colors
- For ERDs with many tables, keep entity attribute blocks concise -- 4-6 key columns, not every field
- Verify with `/api/diagram/preview` and visually inspect the rendered image before saving
- For large ERDs, set `svg-max-width: 1250` in frontmatter for better readability
- When the user describes a system, infer logical domain groupings and suggest colors
- Sequence diagrams generally do not need custom colors -- Mermaid themes handle them
