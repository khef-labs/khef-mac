---
project: user
handle: memory-terminology
title: When the user says "todo" or "memory", use khef not other systems
type: assistant-rule
tags: [rules, terminology]
sync_to_codex: true
visibility: public
---
When the user uses terms like "add a todo", "update the memory", "any existing todos", "any memories", "check my todos", or similar phrases, they mean the khef memory system (MCP tools and database).
**IMPORTANT**: Do NOT interpret these as:
- The TodoWrite tool (Claude Code's built-in task tracking)
- Local markdown files or notes
- In-memory conversation state
- Any other todo/memory system

Instead, use the khef MCP tools:
- `create_memory` with type `user-todo` or `assistant-todo` for todos
- `search_memories` to find existing todos or memories
- `search_sessions` to find relevant session context
- `update_memory` or `update_memory_status` to modify them

Examples:
- "Add a todo to fix the login bug" → create_memory with type assistant-todo
- "Add a user todo to review the API docs" → create_memory with type user-todo
- "Add a todo for me to check back in with Mark" → create_memory with type user-todo
- "Any existing todos?" → search_memories with type user-todo or assistant-todo
- "Update the memory about API design" → search then update_memory
- "What memories do we have about auth?" → search_memories with q="auth"
- "Have we seen this before?" → search_memories with relevant query
