---
name: clear-english
description: This skill should be used when the user asks to "clear english this memory", "rewrite this file in clear english", "apply clear-english to", "clean up the writing in", "make this readable", or wants an existing khef memory, Markdown file, or pasted text rewritten in clear English.
---

# Clear English

Rewrite an existing artifact (a khef memory, a Markdown file, pasted text, or a session turn) in clear English, then save it back where it came from.

The writing rules live in the `clear-english` agent, which shares its instructions with the `clear-english` output style. Hand the rewriting to that agent instead of restating the rules here, so every rewrite follows one source. This skill owns everything around the rewrite: finding the artifact, protecting the parts that must not change, checking the result, and saving it safely.

## Workflow

### 1. Load the artifact

| Artifact | How to load it |
|---|---|
| Memory UUID | `get_memory_by_id(memory_id)` |
| Memory handle | `get_memory_by_handle(handle, project_id)` |
| Large memory (roughly 10,000+ characters) | `get_memory_outline`, then work section by section with `get_memory_section` |
| File path | `Read` the whole file |
| Session turn | `read_session(session_id, tail: N)` and take the turn the user named |
| Pasted text | Use it as given |

Read the whole artifact before changing anything.

**Seeded memories.** In the khef repo, a memory with a seed file must be edited in the seed file, never through MCP tools. Check with:

```bash
grep -rl "^handle: <handle>$" apps/api/db/seed/memories
```

If a file is found, rewrite that file's body and reseed later (step 7).

### 2. Decide what kind of writing it is

The agent applies different rules to each kind, so name it in the request:

- **Completion report**: what happened after some work, such as a status update, a fix summary, or a session turn reporting results.
- **Explanation**: how or why something works.
- **Standalone documentation**: something a reader returns to, such as a README, design doc, plan, or most knowledge memories.

If the artifact mixes kinds, name the main one and let the agent handle the rest by section.

### 3. Mark what must not change

Two kinds of content need protecting, and they are handled differently.

**Invariant content** stays byte-identical, no matter what else is cut:

- YAML frontmatter
- Fenced code blocks and diagram blocks (`mermaid`, `d2`, `plantuml`, `graphviz`)
- Tables that are exact mappings (commands, routes, fields)
- Headings that other things point to, such as sections read with `get_memory_section` or linked anchors. Rename a heading only when it is genuinely unclear, and say so in the report.

**Exact literals** (inline code, identifiers, commands, paths, configuration keys, URLs, UUIDs, handles, commit SHAs, numbers, times) must stay exactly as written wherever the fact they belong to is kept. A literal may disappear only when its whole fact is deliberately removed, such as process narration cut from a completion report. Never shorten, reformat, or paraphrase a literal that stays.

Also check the memory's comments, which `get_memory_by_id` includes. An anchored comment becomes orphaned when its anchor text is rewritten. Note which active anchored comments would be affected.

### 4. First rewrite

Write the source to a file, then launch the `clear-english` agent with:

- the source file path, and a separate output file path for the rewrite
- the kind from step 2
- the invariant content and the literal rule from step 3
- an instruction to choose the structure first, then rework the text for economy rather than only rewording it: say each fact once, merge sentences that repeat each other, and fold qualifications into the claims they qualify
- an instruction to add nothing that is not in the source
- the output contract: write only the revised artifact to the output file, and put every editorial note (ambiguities, contradictions, what changed) in the reply, never in the file

Only the output file is ever saved, so notes cannot leak into the artifact. If the agent reports an ambiguity or contradiction, keep it for the report instead of resolving it by guessing.

If the agent is not available, read `apps/api/lib/agents/clear-english.md` (or `~/.claude/agents/clear-english.md`) and apply those rules yourself.

### 5. Second pass: repetition and form

Always run this pass; a first rewrite usually leaves some repetition and some layout that does not fit the content. Launch the agent again with the original and the first rewrite, the same output contract, and a new output file. Ask it to:

- list every fact stated more than once and every sentence that restates another, then keep each fact in the one place the reader needs it and remove the other copies
- check that the form fits the content: timelines with several dated events as tables, procedures as numbered steps, parallel evidence as bullets, and verified facts kept visibly apart from hypotheses; split a dense paragraph that mixes them
- undo any terse list or table item that the first rewrite expanded into a full sentence
- leave already concise, well-structured text alone; an unchanged result is correct

Measure the result by the repetition removed and the layout fixed, not by a word count.

For a completion report, have this pass also enforce the report rules explicitly, because a first rewrite tends to keep too much:

- no word limit; instead, cut repetition and process narration and stop when the next cut would remove a meaningful change, a material validation gap, a required action, or a necessary qualification
- passing checks collapsed into one sentence that names only the gaps, not a list of each test that passed
- only meaningful changes, material validation gaps, and actions the user must take
- no process narration, such as attempts that failed and were fixed, and no sentence that depends on context the reader does not have

### 6. Fidelity check

Run two checks before saving.

**Mechanical check (yourself).** Invariant content from step 3 is byte-identical. Every literal in the rewrite appears in the source spelled exactly the same, and every literal missing from the rewrite belongs to a fact that was deliberately removed. Every time, count, and advice item in the rewrite appears in the source.

**Meaning check (a separate agent).** A script cannot see when meaning shifts, so launch a fresh agent (a new `clear-english` agent works) with the source and the final rewrite. Ask it to go through the rewrite claim by claim and report, with the source text for each:

- unsupported additions: facts, times, steps, or advice the source does not give
- overstatements or understatements, such as "resumes where it stopped" when the source says an interrupted file is redone
- dropped requirements or qualifications, such as "must", "only", "not proven", or "development only"
- examples turned into complete lists, or complete lists turned into examples
- grammar that attaches a clause to the wrong subject and so changes the meaning

Fix every issue it reports by restoring the source's wording for that point; do not save a flagged claim with a note. If several sections need fixes, run the meaning check again on the corrected text. Do not save a version that fails either check.

### 7. Save it back

| Source | How to save |
|---|---|
| Unseeded memory | `create_memory_snapshot(memory_id)` first so the old text can be restored, then `update_memory` with the new content (`update_memory_from_file` for large content). Leave title, type, status, and tags alone unless asked. Share `http://localhost:5174/memories/{id}`. |
| Seeded memory | Edit the seed file under `apps/api/db/seed/memories/`, then run `npm run db:seed:sync`. |
| File in a git repo | Edit it in place. Git holds the previous version. Do not commit unless asked. |
| File outside git | Copy the original to the scratchpad first, then edit in place. |
| Pasted text or session turn | Reply with the revised text only. |

If the user asked to see the rewrite rather than apply it, show it and stop before this step.

### 8. Report

Keep the report short: what was rewritten, where the restore point is (snapshot number, git, or backup path), and anything that needs the user's decision, such as ambiguities the agent found, headings that were renamed, or anchored comments that will be orphaned.

## Tips

- Rewrite large documents section by section. One agent call per major section keeps each request focused and makes checking easier.
- Knowledge memories that are auto-imported into every session cost context on every run, so shorter is better there. Keep the specifics a future session needs, such as file paths, commands, and decisions.
- Session summaries and memories written as a log should usually stay in the order they were written; improve the wording without reorganizing them.
- When the user points at a turn in another session, save nothing: return the revised text.
