import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { syncUserGlossary } from './knowledge-sync';

export interface AgentContextFileStatus {
  label: string;
  path: string;
  exists: boolean;
  updated_at?: string;
}

export interface AgentContextStatusGroup {
  key: 'glossary' | 'rules' | 'knowledge';
  label: string;
  description: string;
  files: AgentContextFileStatus[];
}

export interface AgentContextStatus {
  groups: AgentContextStatusGroup[];
}

export function getUserGlossaryPath(home = homedir()): string {
  return join(home, '.khef', 'KF-GLOSSARY.md');
}

function fileStatus(label: string, filePath: string): AgentContextFileStatus {
  if (!existsSync(filePath)) {
    return { label, path: filePath, exists: false };
  }

  return {
    label,
    path: filePath,
    exists: true,
    updated_at: statSync(filePath).mtime.toISOString(),
  };
}

export function readUserGlossary(home = homedir()): { path: string; content: string; updated_at?: string } {
  const glossaryPath = getUserGlossaryPath(home);
  if (!existsSync(glossaryPath)) {
    syncUserGlossary(home);
  }

  return {
    path: glossaryPath,
    content: readFileSync(glossaryPath, 'utf8'),
    updated_at: statSync(glossaryPath).mtime.toISOString(),
  };
}

export function writeUserGlossary(
  content: string,
  home = homedir(),
): { path: string; content: string; updated_at: string; sync_results: ReturnType<typeof syncUserGlossary> } {
  const glossaryPath = getUserGlossaryPath(home);
  mkdirSync(dirname(glossaryPath), { recursive: true });

  const tempPath = `${glossaryPath}.tmp-${process.pid}`;
  writeFileSync(tempPath, content, 'utf8');
  renameSync(tempPath, glossaryPath);

  const syncResults = syncUserGlossary(home);
  return {
    path: glossaryPath,
    content,
    updated_at: statSync(glossaryPath).mtime.toISOString(),
    sync_results: syncResults,
  };
}

export function getAgentContextStatus(home = homedir()): AgentContextStatus {
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');

  return {
    groups: [
      {
        key: 'glossary',
        label: 'Glossary',
        description: 'Shared terminology source and assistant entry points.',
        files: [
          fileStatus('Canonical source', getUserGlossaryPath(home)),
          fileStatus('Claude context', join(claudeDir, 'CLAUDE.md')),
          fileStatus('Codex context', join(codexDir, 'AGENTS.md')),
        ],
      },
      {
        key: 'rules',
        label: 'Rules',
        description: 'Generated rule manifests and assistant context targets.',
        files: [
          fileStatus('Claude rule manifest', join(claudeDir, 'rules', '_index.md')),
          fileStatus('Claude context', join(claudeDir, 'CLAUDE.md')),
          fileStatus('Codex context', join(codexDir, 'AGENTS.md')),
        ],
      },
      {
        key: 'knowledge',
        label: 'Knowledge',
        description: 'Generated user-level commands, context, and patterns.',
        files: [
          fileStatus('Claude knowledge manifest', join(claudeDir, 'knowledge', '_index.md')),
          fileStatus('Claude context', join(claudeDir, 'CLAUDE.md')),
        ],
      },
    ],
  };
}
