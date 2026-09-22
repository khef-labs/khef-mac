-- Migration: Move the user glossary config path to assistant-neutral Khef home
-- Created: 2026-09-21T12:00:00.000Z

-- UP

UPDATE assistant_config_paths
SET path_template = '~/.khef/KF-GLOSSARY.md',
    description = 'Shared user glossary imported by Claude and mirrored into Codex AGENTS.md'
WHERE scope = 'global'
  AND type = 'glossary'
  AND path_template = '~/.claude/KF-GLOSSARY.md';

-- DOWN

UPDATE assistant_config_paths
SET path_template = '~/.claude/KF-GLOSSARY.md',
    description = NULL
WHERE scope = 'global'
  AND type = 'glossary'
  AND path_template = '~/.khef/KF-GLOSSARY.md';
