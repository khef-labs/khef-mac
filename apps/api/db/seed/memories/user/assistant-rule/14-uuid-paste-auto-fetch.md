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
- `00000000-0000-7000-8000-166e21f285b1`
- `00000000-0000-7000-8000-71509d8a61bb`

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
| `definition` | `get_job_definition(key: "<uuid>")` |
| `tag` | `get_tag_memories(tag_id: "<uuid>")` |

Examples:
- `prompt 00000000-0000-7000-8000-166e21f285b1` → fetch the prompt
- `collection 00000000-0000-7000-8000-71509d8a61bb` → fetch the collection
- `comment 00000000-0000-7000-8000-1ceb562f3ced` → fetch the comment

A bare UUID with no prefix still defaults to `get_memory_by_id`.
