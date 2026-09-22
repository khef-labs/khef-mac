---
project: user
handle: uuid-paste-auto-fetch
title: Auto-fetch memory when user pastes a UUID
type: assistant-rule
tags: [rules]
sync_to_codex: true
visibility: public
---
**Important:** When the user posts just a UUID (and nothing else), assume it's a memory ID and automatically fetch it using `get_memory_by_id`.

After fetching:
1. Read and understand the memory content
2. If it contains instructions or a task, follow them
3. If it's context or information, acknowledge it and ask how to proceed

Do NOT ask "what do you want me to do with this UUID?" - the intent is clear: fetch and act on it.

Examples of UUID-only messages:
- `019bf6cf-b28e-7d55-947a-e3ebc0776331`
- `019b678e-207f-7c8f-87ba-3654f4e1b68b`

These should trigger an immediate `get_memory_by_id` call.

## Prefaced UUIDs

When the user prefaces a UUID with a resource type, fetch that resource type instead of a memory:

| Prefix | Action |
|--------|--------|
| `prompt` | `get_prompt(prompt_id: "<uuid>")` |
| `comment` | `get_comment_by_id(comment_id: "<uuid>")` |
| `collection` | `get_collection(collection_id: "<uuid>")` |
| `session` | `get_session_by_id(session_id: "<uuid>")` |
| `chunk` | `get_session_chunk_by_id(chunk_id: "<uuid>")` |
| `project` | `get_project(project_id: "<uuid>")` |
| `job` | `get_kdag_job(job_id: "<uuid>")` |
| `definition` | `get_job_definition(definition_id: "<uuid>")` |
| `tag` | `get_tag_memories(tag_id: "<uuid>")` |

Examples:
- `prompt 019bf6cf-b28e-7d55-947a-e3ebc0776331` → fetch the prompt
- `collection 019b678e-207f-7c8f-87ba-3654f4e1b68b` → fetch the collection
- `comment 019c02dd-f555-7b62-b0cb-df94e2d5168e` → fetch the comment

A bare UUID with no prefix still defaults to `get_memory_by_id`.
