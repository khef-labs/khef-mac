---
name: import-claude-artifact
description: This skill should be used to "import a Claude artifact", "import a Claude Doc", "save this Claude link to Khef", or recover missing diagrams and widgets during a Claude import.
---

# Import Claude artifacts and Docs

Retrieve the actual source, check that its visuals survived export, and import it through the existing `import-claude-artifact` Kdag definition. This skill owns the import workflow; `create-kdag-job` is for general pipeline work. Do not create a new definition or load the whole executor reference merely to run this existing importer.

## Retrieve the requested content

1. Identify the source and scope from the request: an HTML artifact, a Claude Doc, a particular tab/block, or a local export. For a repair, inspect the existing Khef memory and job first so the operation does not silently create a second copy. If using an archived version, identify it as that version rather than a fresh retrieval.
2. Inspect the available connector tools and their current schemas. A `claude.ai/artifact/...` URL can lead to a Claude Doc; its published `index.html` may be only a viewer shell. Fetching scripts, fonts, a login page, or that shell does not retrieve the document.
3. For a Doc, use the authenticated **Claude Docs connector** to read the document and resolve its title, tabs and requested location. Then export the requested tab as HTML. For a whole multi-tab document, export/import every tab with distinct document/tab titles. Match fragments against the current connector response: a fragment can include both tab and block identifiers, so do not guess from its shape. For a regular HTML artifact or local export, obtain the actual source HTML and retain its styles and assets.
4. Decode the export exactly as the tool response specifies. Verify any reported byte count and checksum; matching length alone does not prove identical bytes. Retrieve truncated payloads completely before import. HTML fragments are valid: do not add a document wrapper or `<title>` just to name the memory. Keep a copy of the original export when deriving a supplemented version.

If access is denied or the connector is unavailable, report that specific blocker. Do not import a viewer shell or silently switch to Markdown.

## Check embedded visuals before calling the import complete

An HTML export can contain all the prose while replacing a diagram or widget with only a caption or placeholder. `mode: "html"` preserves the supplied HTML; it cannot recover nodes that were never exported.

- Compare the document's blocks/embedded-node references with the exported HTML. Inspect referenced diagram, image and widget nodes through the connector's supported read/export operations. Use the actual tools and node identifiers returned in this session, not invented connector commands.
- Preserve an existing SVG as SVG, including its labels, view box and styling. Do not rasterize it merely because it is a diagram.
- JSX/React source is not an SVG. Prefer the connector's native export or rendered output when available. If rendering is necessary, render the original component with its required runtime/assets in a controlled preview and inspect that result. Do not replace it with a hand-drawn approximation based on a caption, a box count, or a prose summary. Preserve the original source; a static capture loses interactivity, which must be reported.
- If original nodes/assets must be assembled into the document HTML, retain the untouched export separately and describe the assembled import as derived. Verify each recovered figure in its document position. Do not claim the supplemented HTML is byte-identical to the original export.
- If a widget cannot be recovered or rendered, report the exact omission and mark any imported document as partial. A caption, an empty figure, or attached source code alone is not a verified rendered diagram. Do not claim full fidelity or change the source Doc to work around an export limitation.

## Run the existing importer

1. Call `get_job_definition(key: "import-claude-artifact")` and confirm its current inputs. The current definition accepts actual HTML in `artifact_html`, optional `mode`, and optional `source_type`.
2. Preserve HTML by default: use `mode: "html"` or omit it. Use `auto` only when classification/conversion is desired; use `markdown` only for an explicitly requested text conversion. These modes can lose styling, SVG and behavior.
3. Set `source_type: "claude-doc"` for connector Doc exports. This selects Khef's document presentation without rewriting the stored HTML; it does not reproduce Claude's original styling. Ordinary artifacts use `claude-artifact` by default and retain their supplied styles.
4. Pass the complete HTML through structured tool arguments, preserving quotes, newlines and boundary whitespace:

   ```text
   create_kdag_job(
     definition_key: "import-claude-artifact",
     project_id: "khef",
     inputs: {artifact_html: html, mode: "html", source_type: "claude-doc"},
     notify_session_id: "me"
   )
   run_kdag_job(job_id: "<returned id>")
   get_kdag_job(job_id: "<returned id>")
   ```

   Use the requested project association; the current code step's memory destination is controlled by `ARTIFACT_IMPORT_PROJECT_ID` (default `khef`), not the job's `project_id`. Do not promise a different memory destination without verifying support. Do not embed raw HTML in a Kdag JSON template: template substitution does not escape it.
5. Follow the job through completion using its dedicated result tools. If execution fails or acknowledgement is lost, inspect its run and any created memory before retrying; do not blindly rerun a memory-creating import. A created or queued job is not a completed import. Continue an already authorized import through verification without asking for the same authorization again.

## Verify and hand off

Fetch the returned memory. For HTML mode, compare its stored HTML with the exact submitted payload, and check the `external-source-type` value for Doc imports. Then preview the memory in Khef: confirm the requested diagrams/images actually render, text and tables remain readable, and any required artifact interaction works. Source equality and a successful job alone do not establish visual completeness.

The current job does not forward a title or original URL. Use `update_memory` on the returned memory to apply the document/tab title and `metadata: {"external-source-url": originalUrl}`, retaining the location fragment and existing metadata. Keep original content when repairing an existing memory; do not overwrite it with only a recovered figure.

Share the complete `http://localhost:5174/memories/<full-uuid>` URL for each imported or updated memory. State the imported scope and concrete omissions or derived rendering. Keep the report short; distinguish completed verification from any preview or connector check that could not be performed.
