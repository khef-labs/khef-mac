---
name: create-skill
description: This skill should be used when the user asks to "create a skill", "add a skill", "new skill", "make a skill", "build a skill", or needs to scaffold a Claude Code or Codex skill with proper structure, frontmatter, and placement.
---

# Create Skill

Scaffold a new Claude Code or Codex skill with correct structure, frontmatter, and placement.

## Gather Requirements

Before writing anything, determine:

1. **Name** — kebab-case identifier (e.g., `review-python`, `extract-video-frames`)
2. **Purpose** — what the skill does in one sentence
3. **Trigger phrases** — 3-6 phrases a user would say to invoke it
4. **Behavior** — auto-trigger on intent, or explicit invocation only (`/name` in Claude Code, `$name` in Codex)?

If the current request contains a skill name or description, use it. Otherwise ask.

## Directory Structure

```
<name>/
├── SKILL.md          # Required — frontmatter + instructions
├── references/       # Optional — detailed docs loaded on demand
├── examples/         # Optional — working code examples
├── scripts/          # Optional — executable utilities
└── assets/           # Optional — templates, files used in output
```

Only create `SKILL.md` unless the skill genuinely needs bundled resources.

## Placement

### Khef Built-In (syncable, preferred for khef skills)

```
apps/api/lib/skills/<name>/SKILL.md
```

- **Source of truth** for skills managed by the khef project
- Synced to `~/.claude/skills/<name>/SKILL.md` via `npm run skills:sync`
- Portable skills explicitly enabled for Codex are also synced to `~/.codex/skills/<name>/SKILL.md`
- Enable a portable built-in for Codex in the allowlist inside `syncBuiltInSkills()`; do not expose Claude-specific skills without reviewing their tools and workflow
- Also synced via API: `POST /api/assistants/<assistant-handle>/commands/sync`
- Use this for any skill that is part of the khef system (search, video, kdag, etc.)
- After creating or editing, run `npm run skills:sync` to deploy without seeding the database or syncing projects

### User-Level (cross-project, immediate)

```
~/.claude/skills/<name>/SKILL.md
~/.codex/skills/<name>/SKILL.md
```

- Available in all projects immediately after creating
- No sync or build step needed
- Good for personal utilities, reviewers, tutors, general-purpose tools
- **Note:** Khef built-in skills sync here as their deploy target — don't edit directly if the source lives in `apps/api/lib/skills/`

### Project-Level (scoped to one repo)

```
<project>/.claude/skills/<name>/SKILL.md
<project>/.codex/skills/<name>/SKILL.md
```

- Only active when working inside that project
- Overrides a user-level skill with the same name
- Good for project-specific workflows and conventions

## SKILL.md Format

### Frontmatter (YAML)

```yaml
---
name: skill-name
description: This skill should be used when the user asks to "phrase 1", "phrase 2", or needs help with X.
---
```

**Required fields:**
- `name` — matches the directory name
- `description` — third-person sentence starting with "This skill should be used when..." listing trigger phrases in quotes

**Claude Code-specific optional fields:**

| Field | Default | Purpose |
|-------|---------|---------|
| `disable-model-invocation` | `false` | Set `true` for user-only (no auto-trigger, must use `/name`) |
| `user-invocable` | `true` | Set `false` for background knowledge Claude applies automatically |
| `allowed-tools` | all | Comma-separated tool list to restrict access (e.g., `Read, Grep, Glob`) |
| `context` | main | Set `fork` to run in an isolated subagent context |
| `agent` | default | Agent type when forked (e.g., `Explore`) |

### Body

Write in **imperative form** ("Create the file", not "You should create"). Target **1,500–2,000 words**. Move detailed reference material to `references/` if the body exceeds that.

Structure with clear headings:

1. **Title** — `# Skill Display Name` (sentence case)
2. **One-line summary** — what this skill does
3. **Workflow/Steps** — numbered steps the assistant follows when the skill triggers
4. **Reference tables** — options, parameters, patterns as needed
5. **Tips** — edge cases, gotchas, common mistakes

### Description Writing

The description determines how the assistant matches user intent:

```
This skill should be used when the user asks to "phrase 1", "phrase 2", "phrase 3", or needs help with X.
```

- Include 3-6 trigger phrases in quotes
- End with a general capability clause ("or needs help with...")
- Keep under 200 characters if possible

## Claude Code Dynamic Context

Claude Code can inject a shell command's output into a skill when it loads. Use this only when live data is necessary and the command works in every directory where the skill may run. For example, branch and working-tree information requires a Git repository; omit that context from a skill that may run outside one. Codex skills do not use this Claude Code feature.

## Claude Code Arguments

Claude Code provides an argument variable, written as a dollar sign followed by the word ARGUMENTS. It contains everything after the slash command. For example, invoking create-skill with `api-reviewer` after the command name makes the variable contain `api-reviewer`. Describe the variable in words here because Claude Code replaces its literal spelling throughout a skill when it loads. Codex skills do not use this variable; read any skill arguments from the current user request.

## Workflow

1. **Choose placement** — khef built-in (`apps/api/lib/skills/<name>/`), user-level (`~/.claude/skills/<name>/`), or project-level (`<project>/.claude/skills/<name>/`).

2. **Create the directory** and write `SKILL.md` with frontmatter and body following the format above.

3. **Enable the intended assistants** — Claude receives built-in skills by default. Add a reviewed portable skill to the Codex allowlist in `syncBuiltInSkills()` when it uses tools and instructions available in Codex.

4. **Sync if built-in** — run `npm run skills:sync` to deploy to the enabled assistant directories.

5. **Restart the target assistant** so the new skill loads into context.

6. **Test** by saying one of the trigger phrases in a fresh message or invoking the skill explicitly.

## Quality Checklist

- [ ] Name is kebab-case and matches directory name
- [ ] Description lists 3-6 trigger phrases in quotes
- [ ] Body is imperative form, under 2,000 words
- [ ] Workflow steps are numbered and actionable
- [ ] No unnecessary optional fields in frontmatter (omit defaults)
- [ ] Only `SKILL.md` created (no empty optional directories)
- [ ] If khef built-in: placed in `apps/api/lib/skills/<name>/` and synced with `npm run skills:sync`
- [ ] If enabled for Codex: reviewed for portable tools/instructions and added to the Codex allowlist
