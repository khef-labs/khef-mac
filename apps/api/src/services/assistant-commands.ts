import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';
import { hashContent } from './assistant-sync';

export type AssistantCommandType = 'command' | 'skill' | 'prompt' | 'output-style';
export type AssistantCommandScope = 'user' | 'project';

export interface AssistantCommand {
  assistant_handle: string;
  type: AssistantCommandType;
  scope: AssistantCommandScope;
  name: string;
  description?: string;
  content?: string; // Omitted in compact mode
  file_path: string;
  hash: string;
}

export interface AssistantCommandCreateInput {
  name: string;
  description?: string;
  content: string;
  scope: AssistantCommandScope;
  type: AssistantCommandType;
  projectPath?: string;
}

export interface AssistantCommandUpdateInput {
  name?: string;
  description?: string;
  content?: string;
  expected_hash?: string;
  force?: boolean;
}

export interface ConflictError {
  type: 'conflict';
  message: string;
  expected_hash: string;
  file_hash: string;
  options: Array<'force'>;
}

interface ParsedFrontmatter {
  frontmatter: Record<string, string>;
  body: string;
}

interface AssistantPaths {
  commands: { user: string | null; project: string | null };
  skills: { user: string | null; project: string | null };
  prompts: { user: string | null; project: string | null };
  outputStyles: { user: string | null; project: string | null };
}

// Reads frontmatter with a real YAML parser so block scalars (`description: |`)
// and quoted values come back as their actual text. The failsafe schema keeps
// every scalar as the text written in the file (no dates, numbers or booleans),
// so a value compares equal to itself when a file is edited. Only string
// values are returned. Falls back to a simple line parser when the YAML is
// invalid, so a malformed file still lists with its name.
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: content.trim() };
  }

  const [, yamlContent, body] = match;

  try {
    const loaded = yaml.load(yamlContent, { schema: yaml.FAILSAFE_SCHEMA });
    const frontmatter: Record<string, string> = {};
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      for (const [key, value] of Object.entries(loaded as Record<string, unknown>)) {
        if (typeof value === 'string') {
          frontmatter[key] = value;
        }
      }
    }
    return { frontmatter, body: body.trim() };
  } catch {
    return { frontmatter: parseFrontmatterLines(yamlContent), body: body.trim() };
  }
}

function parseFrontmatterLines(yamlContent: string): Record<string, string> {
  const frontmatter: Record<string, string> = {};

  for (const line of yamlContent.split('\n')) {
    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;

    const key = line.slice(0, colonIndex).trim();
    let value = line.slice(colonIndex + 1).trim();

    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (key) {
      frontmatter[key] = value;
    }
  }

  return frontmatter;
}

// Serializes one frontmatter field as YAML lines. js-yaml picks safe quoting,
// and a block style for multi-line text.
function formatField(key: string, value: string): string[] {
  return yaml.dump({ [key]: value }, { lineWidth: -1 }).trimEnd().split('\n');
}

// A description that is missing or only whitespace is left out of the file
function normalizeDescription(description?: string): string | undefined {
  return description && description.trim().length > 0 ? description : undefined;
}

function buildFrontmatter(name: string, description?: string): string {
  const lines: string[] = ['---', ...formatField('name', name)];
  const desc = normalizeDescription(description);
  if (desc) {
    lines.push(...formatField('description', desc));
  }
  lines.push('---');
  return lines.join('\n');
}

interface FrontmatterEntry {
  key: string | null; // null for a comment or other line that is not a field
  lines: string[];
}

// Splits a raw frontmatter block into its top-level entries, keeping every
// line exactly as written. A field starts at column 0 with an optionally
// quoted key and a colon; indented lines belong to the field above them (block
// scalars, lists, maps). Blank lines stay with a field only when an indented
// line follows them. Comments are their own entries, indented or not, so
// replacing a field never deletes them. The exception is a block scalar
// (`key: |` or `key: >`), where an indented `# ...` line is part of the text.
function splitFrontmatterEntries(lines: string[]): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = [];
  let pendingBlanks: string[] = [];
  let inBlockScalar = false;

  const flushBlanks = () => {
    if (pendingBlanks.length > 0) {
      entries.push({ key: null, lines: pendingBlanks });
      pendingBlanks = [];
    }
  };

  for (const line of lines) {
    if (line.trim() === '') {
      pendingBlanks.push(line);
      continue;
    }

    const last = entries[entries.length - 1];
    const isIndented = /^\s/.test(line);
    const isComment = line.trimStart().startsWith('#');
    if (isIndented && last && last.key !== null && (inBlockScalar || !isComment)) {
      last.lines.push(...pendingBlanks, line);
      pendingBlanks = [];
      continue;
    }

    flushBlanks();
    const keyMatch = isIndented ? null : line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:(.*)$/);
    const key = keyMatch ? (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3]) : null;
    if (keyMatch) {
      // `|`, `>`, with optional chomping/indent indicators and a trailing comment
      inBlockScalar = /^\s*[|>][-+0-9]*\s*(#.*)?$/.test(keyMatch[4]);
    } else if (!isIndented) {
      inBlockScalar = false;
    }
    entries.push({ key, lines: [line] });
  }

  flushBlanks();
  return entries;
}

// Replaces a field's value, or leaves it alone when the value is unchanged.
// When the field appears more than once (for example quoted and unquoted), the
// first entry takes the new value and the rest are removed, so the file never
// ends up with duplicate keys.
function setFrontmatterField(
  entries: FrontmatterEntry[],
  key: string,
  value: string | undefined,
  insertAfterKey: string | null
): FrontmatterEntry[] {
  const replacement = value === undefined ? null : { key, lines: formatField(key, value) };
  const result: FrontmatterEntry[] = [];
  let placed = false;

  for (const entry of entries) {
    if (entry.key !== key) {
      result.push(entry);
      continue;
    }
    if (!placed && replacement) {
      result.push(replacement);
    }
    placed = true;
  }

  if (!placed && replacement) {
    const anchor = insertAfterKey === null ? -1 : result.findIndex((e) => e.key === insertAfterKey);
    result.splice(anchor + 1, 0, replacement);
  }

  return result;
}

// Builds frontmatter for an edited file. Only name and description are
// managed; each is rewritten only when its value actually changed, and every
// other line (other fields, comments, blank lines) is kept as written. The
// file's original line ending is reused. Returns that ending so the caller
// can join the body with it too.
function buildUpdatedFrontmatter(
  existingFileContent: string,
  name: string,
  description?: string
): { frontmatter: string; eol: string } {
  const match = existingFileContent.match(/^---(\r?\n)([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { frontmatter: buildFrontmatter(name, description), eol: '\n' };
  }

  const eol = match[1];
  const original = parseFrontmatter(existingFileContent).frontmatter;
  let entries = splitFrontmatterEntries(match[2].split(/\r?\n/));

  if (original.name !== name) {
    entries = setFrontmatterField(entries, 'name', name, null);
  }

  const targetDescription = normalizeDescription(description);
  if (normalizeDescription(original.description) !== targetDescription) {
    entries = setFrontmatterField(entries, 'description', targetDescription, 'name');
  }

  const lines = ['---', ...entries.flatMap((entry) => entry.lines), '---'];
  return { frontmatter: lines.join(eol), eol };
}

function sanitizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Name is required');
  }

  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error('Name must not include path separators');
  }

  return trimmed;
}

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function getAssistantPaths(assistantHandle: string, projectPath?: string): AssistantPaths {
  if (assistantHandle === 'claude-code') {
    const userCommands = process.env.CLAUDE_COMMANDS_DIR || path.join(os.homedir(), '.claude', 'commands');
    const userSkills = process.env.CLAUDE_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills');
    const projectCommands = projectPath ? path.join(projectPath, '.claude', 'commands') : null;
    const projectSkills = projectPath ? path.join(projectPath, '.claude', 'skills') : null;
    const userOutputStyles =
      process.env.CLAUDE_OUTPUT_STYLES_DIR || path.join(os.homedir(), '.claude', 'output-styles');
    const projectOutputStyles = projectPath ? path.join(projectPath, '.claude', 'output-styles') : null;

    return {
      commands: { user: userCommands, project: projectCommands },
      skills: { user: userSkills, project: projectSkills },
      prompts: { user: null, project: null },
      outputStyles: { user: userOutputStyles, project: projectOutputStyles },
    };
  }

  if (assistantHandle === 'codex-cli') {
    const userPrompts = process.env.CODEX_PROMPTS_DIR || path.join(os.homedir(), '.codex', 'prompts');
    const userSkills = process.env.CODEX_SKILLS_DIR || path.join(os.homedir(), '.codex', 'skills');
    const projectSkills = projectPath ? path.join(projectPath, '.codex', 'skills') : null;

    return {
      commands: { user: null, project: null },
      skills: { user: userSkills, project: projectSkills },
      prompts: { user: userPrompts, project: null },
      // Codex has no output styles
      outputStyles: { user: null, project: null },
    };
  }

  throw new Error(`Unsupported assistant: ${assistantHandle}`);
}

function readCommandFile(filePath: string, compact = false): { name: string; description?: string; content?: string; hash: string } {
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseFrontmatter(content);
  const name = parsed.frontmatter.name || path.basename(filePath, path.extname(filePath));
  const description = parsed.frontmatter.description || undefined;

  const result: { name: string; description?: string; content?: string; hash: string } = {
    name,
    description,
    hash: hashContent(content),
  };

  if (!compact) {
    result.content = parsed.body;
  }

  return result;
}

function readSkillFile(skillDir: string, compact = false): { name: string; description?: string; content?: string; filePath: string; hash: string } | null {
  const filePath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseFrontmatter(content);
  const name = parsed.frontmatter.name || path.basename(skillDir);
  const description = parsed.frontmatter.description || undefined;

  const result: { name: string; description?: string; content?: string; filePath: string; hash: string } = {
    name,
    description,
    filePath,
    hash: hashContent(content),
  };

  if (!compact) {
    result.content = parsed.body;
  }

  return result;
}

// Lists flat .md files; used for commands and output styles, which share a format
function listCommandsFromDir(
  dirPath: string,
  scope: AssistantCommandScope,
  assistantHandle: string,
  compact = false,
  type: 'command' | 'output-style' = 'command'
): AssistantCommand[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }

  const entries = fs.readdirSync(dirPath).filter((file) => file.endsWith('.md'));
  return entries.map((file) => {
    const filePath = path.join(dirPath, file);
    const parsed = readCommandFile(filePath, compact);
    const cmd: AssistantCommand = {
      assistant_handle: assistantHandle,
      type,
      scope,
      name: parsed.name,
      description: parsed.description,
      file_path: filePath,
      hash: parsed.hash,
    };
    if (!compact) {
      cmd.content = parsed.content;
    }
    return cmd;
  });
}

function listPromptsFromDir(dirPath: string, scope: AssistantCommandScope, assistantHandle: string, compact = false): AssistantCommand[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }

  const entries = fs.readdirSync(dirPath).filter((file) => file.endsWith('.md'));
  return entries.map((file) => {
    const filePath = path.join(dirPath, file);
    const parsed = readCommandFile(filePath, compact);
    const cmd: AssistantCommand = {
      assistant_handle: assistantHandle,
      type: 'prompt',
      scope,
      name: parsed.name,
      description: parsed.description,
      file_path: filePath,
      hash: parsed.hash,
    };
    if (!compact) {
      cmd.content = parsed.content;
    }
    return cmd;
  });
}

function listSkillsFromDir(dirPath: string, scope: AssistantCommandScope, assistantHandle: string, compact = false): AssistantCommand[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }

  const entries = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dirPath, entry.name));

  const results: AssistantCommand[] = [];
  for (const skillDir of entries) {
    const parsed = readSkillFile(skillDir, compact);
    if (!parsed) continue;
    const cmd: AssistantCommand = {
      assistant_handle: assistantHandle,
      type: 'skill',
      scope,
      name: parsed.name,
      description: parsed.description,
      file_path: parsed.filePath,
      hash: parsed.hash,
    };
    if (!compact) {
      cmd.content = parsed.content;
    }
    results.push(cmd);
  }

  return results;
}

function findByName(commands: AssistantCommand[], name: string): AssistantCommand | null {
  return commands.find((command) => command.name === name) || null;
}

export function listAssistantCommands(
  assistantHandle: string,
  options: {
    scope: 'user' | 'project' | 'all';
    type?: AssistantCommandType;
    projectPath?: string;
    compact?: boolean;
  }
): AssistantCommand[] {
  const paths = getAssistantPaths(assistantHandle, options.projectPath);
  const types = options.type ? [options.type] : ['command', 'skill', 'prompt', 'output-style'];
  const scopes: AssistantCommandScope[] =
    options.scope === 'all' ? ['user', 'project'] : [options.scope];
  const compact = options.compact ?? true;

  const results: AssistantCommand[] = [];

  for (const scope of scopes) {
    if (scope === 'project' && !options.projectPath) {
      continue;
    }

    for (const type of types) {
      if (type === 'command') {
        const dirPath = scope === 'user' ? paths.commands.user : paths.commands.project;
        if (!dirPath) continue;
        results.push(...listCommandsFromDir(dirPath, scope, assistantHandle, compact));
      }

      if (type === 'skill') {
        const dirPath = scope === 'user' ? paths.skills.user : paths.skills.project;
        if (!dirPath) continue;
        results.push(...listSkillsFromDir(dirPath, scope, assistantHandle, compact));
      }

      if (type === 'prompt') {
        const dirPath = scope === 'user' ? paths.prompts.user : paths.prompts.project;
        if (!dirPath) continue;
        results.push(...listPromptsFromDir(dirPath, scope, assistantHandle, compact));
      }

      if (type === 'output-style') {
        const dirPath = scope === 'user' ? paths.outputStyles.user : paths.outputStyles.project;
        if (!dirPath) continue;
        results.push(...listCommandsFromDir(dirPath, scope, assistantHandle, compact, 'output-style'));
      }
    }
  }

  return results;
}

export function getAssistantCommand(
  assistantHandle: string,
  name: string,
  options: {
    scope: AssistantCommandScope;
    type: AssistantCommandType;
    projectPath?: string;
  }
): AssistantCommand | null {
  // Always return full content for detail endpoint
  const commands = listAssistantCommands(assistantHandle, {
    scope: options.scope,
    type: options.type,
    projectPath: options.projectPath,
    compact: false,
  });

  return findByName(commands, name);
}

function flatFileLabel(type: 'command' | 'output-style'): string {
  return type === 'command' ? 'Command' : 'Output style';
}

// Resolves the folder for a flat-file type (command or output style) and scope.
// Throws with "not supported" when the assistant has no such folder, which the
// routes turn into a 400.
function flatFileDir(paths: AssistantPaths, type: 'command' | 'output-style', isProject: boolean): string {
  const dirs = type === 'command' ? paths.commands : paths.outputStyles;
  const dirPath = isProject ? dirs.project : dirs.user;
  if (dirPath) {
    return dirPath;
  }
  if (!dirs.user) {
    throw new Error(`${flatFileLabel(type)}s are not supported for this assistant`);
  }
  throw new Error('Project path required for project scope');
}

export function createAssistantCommand(
  assistantHandle: string,
  input: AssistantCommandCreateInput
): AssistantCommand {
  const name = sanitizeName(input.name);
  const description = input.description?.trim();
  const content = input.content ?? '';

  const paths = getAssistantPaths(assistantHandle, input.projectPath);
  const isProject = input.scope === 'project';

  if (input.type === 'command' || input.type === 'output-style') {
    const dirPath = flatFileDir(paths, input.type, isProject);
    ensureDir(dirPath);

    const filePath = path.join(dirPath, `${name}.md`);
    if (fs.existsSync(filePath)) {
      throw new Error(`${flatFileLabel(input.type)} already exists: ${name}`);
    }

    const frontmatter = buildFrontmatter(name, description);
    const fileContent = `${frontmatter}\n\n${content}`;
    fs.writeFileSync(filePath, fileContent, 'utf8');

    return {
      assistant_handle: assistantHandle,
      type: input.type,
      scope: input.scope,
      name,
      description,
      content,
      file_path: filePath,
      hash: hashContent(fileContent),
    };
  }

  if (input.type === 'skill') {
    const dirPath = isProject ? paths.skills.project : paths.skills.user;
    if (!dirPath) {
      throw new Error('Project path required for project scope');
    }
    ensureDir(dirPath);

    const skillDir = path.join(dirPath, name);
    if (fs.existsSync(skillDir)) {
      throw new Error(`Skill already exists: ${name}`);
    }

    fs.mkdirSync(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    const frontmatter = buildFrontmatter(name, description);
    const fileContent = `${frontmatter}\n\n${content}`;
    fs.writeFileSync(filePath, fileContent, 'utf8');

    return {
      assistant_handle: assistantHandle,
      type: 'skill',
      scope: input.scope,
      name,
      description,
      content,
      file_path: filePath,
      hash: hashContent(fileContent),
    };
  }

  if (input.type === 'prompt') {
    const dirPath = isProject ? paths.prompts.project : paths.prompts.user;
    if (!dirPath) {
      throw new Error('Prompts not supported for this assistant or scope');
    }
    ensureDir(dirPath);

    const filePath = path.join(dirPath, `${name}.md`);
    if (fs.existsSync(filePath)) {
      throw new Error(`Prompt already exists: ${name}`);
    }

    const frontmatter = buildFrontmatter(name, description);
    const fileContent = `${frontmatter}\n\n${content}`;
    fs.writeFileSync(filePath, fileContent, 'utf8');

    return {
      assistant_handle: assistantHandle,
      type: 'prompt',
      scope: input.scope,
      name,
      description,
      content,
      file_path: filePath,
      hash: hashContent(fileContent),
    };
  }

  throw new Error(`Unsupported command type: ${input.type}`);
}

export function updateAssistantCommand(
  assistantHandle: string,
  name: string,
  options: {
    scope: AssistantCommandScope;
    type: AssistantCommandType;
    projectPath?: string;
    updates: AssistantCommandUpdateInput;
  }
): AssistantCommand | ConflictError {
  const existing = getAssistantCommand(assistantHandle, name, {
    scope: options.scope,
    type: options.type,
    projectPath: options.projectPath,
  });

  if (!existing) {
    throw new Error(`Command not found: ${name}`);
  }

  const paths = getAssistantPaths(assistantHandle, options.projectPath);
  const isProject = options.scope === 'project';
  const updates = options.updates;
  const targetName = updates.name ? sanitizeName(updates.name) : existing.name;
  const targetDescription = updates.description ?? existing.description;
  const targetContent = updates.content ?? existing.content;

  let filePath = existing.file_path;
  let contentOnDisk = fs.readFileSync(existing.file_path, 'utf8');
  const currentHash = hashContent(contentOnDisk);

  if (updates.expected_hash && !updates.force && updates.expected_hash !== currentHash) {
    return {
      type: 'conflict',
      message: 'External changes detected',
      expected_hash: updates.expected_hash,
      file_hash: currentHash,
      options: ['force'],
    };
  }

  if (options.type === 'command' || options.type === 'output-style') {
    const dirPath = flatFileDir(paths, options.type, isProject);

    const nextFilePath = path.join(dirPath, `${targetName}.md`);
    if (nextFilePath !== filePath && fs.existsSync(nextFilePath)) {
      throw new Error(`${flatFileLabel(options.type)} already exists: ${targetName}`);
    }

    const { frontmatter, eol } = buildUpdatedFrontmatter(contentOnDisk, targetName, targetDescription);
    const fileContent = `${frontmatter}${eol}${eol}${targetContent}`;

    if (nextFilePath !== filePath) {
      fs.renameSync(filePath, nextFilePath);
      filePath = nextFilePath;
    }

    fs.writeFileSync(filePath, fileContent, 'utf8');

    return {
      assistant_handle: assistantHandle,
      type: options.type,
      scope: options.scope,
      name: targetName,
      description: targetDescription,
      content: targetContent,
      file_path: filePath,
      hash: hashContent(fileContent),
    };
  }

  if (options.type === 'skill') {
    const dirPath = isProject ? paths.skills.project : paths.skills.user;
    if (!dirPath) {
      throw new Error('Project path required for project scope');
    }

    const currentDir = path.dirname(existing.file_path);
    const nextDir = path.join(dirPath, targetName);
    if (nextDir !== currentDir && fs.existsSync(nextDir)) {
      throw new Error(`Skill already exists: ${targetName}`);
    }

    if (nextDir !== currentDir) {
      fs.renameSync(currentDir, nextDir);
      filePath = path.join(nextDir, 'SKILL.md');
    }

    const { frontmatter, eol } = buildUpdatedFrontmatter(contentOnDisk, targetName, targetDescription);
    const fileContent = `${frontmatter}${eol}${eol}${targetContent}`;
    fs.writeFileSync(filePath, fileContent, 'utf8');

    return {
      assistant_handle: assistantHandle,
      type: 'skill',
      scope: options.scope,
      name: targetName,
      description: targetDescription,
      content: targetContent,
      file_path: filePath,
      hash: hashContent(fileContent),
    };
  }

  if (options.type === 'prompt') {
    const dirPath = isProject ? paths.prompts.project : paths.prompts.user;
    if (!dirPath) {
      throw new Error('Prompts not supported for this assistant or scope');
    }

    const nextFilePath = path.join(dirPath, `${targetName}.md`);
    if (nextFilePath !== filePath && fs.existsSync(nextFilePath)) {
      throw new Error(`Prompt already exists: ${targetName}`);
    }

    const { frontmatter, eol } = buildUpdatedFrontmatter(contentOnDisk, targetName, targetDescription);
    const fileContent = `${frontmatter}${eol}${eol}${targetContent}`;

    if (nextFilePath !== filePath) {
      fs.renameSync(filePath, nextFilePath);
      filePath = nextFilePath;
    }

    fs.writeFileSync(filePath, fileContent, 'utf8');

    return {
      assistant_handle: assistantHandle,
      type: 'prompt',
      scope: options.scope,
      name: targetName,
      description: targetDescription,
      content: targetContent,
      file_path: filePath,
      hash: hashContent(fileContent),
    };
  }

  throw new Error(`Unsupported command type: ${options.type}`);
}

export function deleteAssistantCommand(
  assistantHandle: string,
  name: string,
  options: {
    scope: AssistantCommandScope;
    type: AssistantCommandType;
    projectPath?: string;
  }
): boolean {
  const existing = getAssistantCommand(assistantHandle, name, {
    scope: options.scope,
    type: options.type,
    projectPath: options.projectPath,
  });

  if (!existing) {
    return false;
  }

  if (options.type === 'command' || options.type === 'output-style') {
    fs.unlinkSync(existing.file_path);
    return true;
  }

  if (options.type === 'skill') {
    const dirPath = path.dirname(existing.file_path);
    fs.rmSync(dirPath, { recursive: true, force: true });
    return true;
  }

  if (options.type === 'prompt') {
    fs.unlinkSync(existing.file_path);
    return true;
  }

  throw new Error(`Unsupported command type: ${options.type}`);
}

export interface SyncResult {
  name: string;
  file_path: string;
  action: 'created' | 'updated' | 'unchanged';
}

const CODEX_BUILT_IN_SKILLS = new Set(['assume-identity', 'diagram', 'get-session-summary', 'khef-canvas-slides']);

export function syncBuiltInSkills(assistantHandle: string): SyncResult[] {
  if (assistantHandle !== 'claude-code' && assistantHandle !== 'codex-cli') {
    return [];
  }

  const targetDir = assistantHandle === 'claude-code'
    ? process.env.CLAUDE_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills')
    : process.env.CODEX_SKILLS_DIR || path.join(os.homedir(), '.codex', 'skills');
  const libSkillsDir = process.env.KF_SKILLS_DIR || path.join(__dirname, '../../lib/skills');

  if (!fs.existsSync(libSkillsDir)) {
    return [];
  }

  ensureDir(targetDir);

  const results: SyncResult[] = [];
  const skillDirs = fs
    .readdirSync(libSkillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    // Most built-in skills still contain Claude-specific tools or agent flows.
    // Add portable skills deliberately instead of exposing all of them to Codex.
    .filter((entry) => assistantHandle === 'claude-code' || CODEX_BUILT_IN_SKILLS.has(entry.name));

  for (const entry of skillDirs) {
    const sourceDir = path.join(libSkillsDir, entry.name);
    const targetSkillDir = path.join(targetDir, entry.name);
    const codexSourceFile = path.join(sourceDir, 'CODEX.md');
    const sourceSkillFile = assistantHandle === 'codex-cli' && fs.existsSync(codexSourceFile)
      ? codexSourceFile
      : path.join(sourceDir, 'SKILL.md');

    if (!fs.existsSync(sourceSkillFile)) continue;

    const sourceContent = fs.readFileSync(sourceSkillFile, 'utf8');
    const targetSkillFile = path.join(targetSkillDir, 'SKILL.md');

    let action: 'created' | 'updated' | 'unchanged' = 'unchanged';

    if (!fs.existsSync(targetSkillFile)) {
      ensureDir(targetSkillDir);
      fs.writeFileSync(targetSkillFile, sourceContent, 'utf8');
      action = 'created';
    } else {
      const existingContent = fs.readFileSync(targetSkillFile, 'utf8');
      if (existingContent !== sourceContent) {
        fs.writeFileSync(targetSkillFile, sourceContent, 'utf8');
        action = 'updated';
      }
    }

    if (assistantHandle === 'codex-cli' && entry.name === 'assume-identity') {
      const scriptName = 'repaint-badge.applescript';
      const sourceScript = path.join(sourceDir, scriptName);
      const targetScript = path.join(targetSkillDir, scriptName);
      const scriptContent = fs.readFileSync(sourceScript, 'utf8');
      if (!fs.existsSync(targetScript)) {
        fs.writeFileSync(targetScript, scriptContent, 'utf8');
        action = 'created';
      } else if (fs.readFileSync(targetScript, 'utf8') !== scriptContent) {
        fs.writeFileSync(targetScript, scriptContent, 'utf8');
        if (action === 'unchanged') action = 'updated';
      }
    }

    // Skills may link to supporting references. Install them with the entrypoint
    // so those links work in both assistant skill directories.
    const sourceReferencesDir = path.join(sourceDir, 'references');
    if (fs.existsSync(sourceReferencesDir)) {
      const targetReferencesDir = path.join(targetSkillDir, 'references');
      ensureDir(targetReferencesDir);
      for (const reference of fs.readdirSync(sourceReferencesDir, { withFileTypes: true })) {
        if (!reference.isFile()) continue;
        const sourceReference = path.join(sourceReferencesDir, reference.name);
        const targetReference = path.join(targetReferencesDir, reference.name);
        const content = fs.readFileSync(sourceReference);
        if (!fs.existsSync(targetReference) || !fs.readFileSync(targetReference).equals(content)) {
          fs.writeFileSync(targetReference, content);
          if (action === 'unchanged') action = 'updated';
        }
      }
    }

    results.push({
      name: entry.name,
      file_path: targetSkillFile,
      action,
    });
  }

  return results;
}

function syncCodexKfSkills(): SyncResult[] {
  const targetDir = process.env.CODEX_SKILLS_DIR || path.join(os.homedir(), '.codex', 'skills');
  const libCommandsDir = process.env.KF_COMMANDS_DIR || path.join(__dirname, '../../lib/prompts');

  if (!fs.existsSync(libCommandsDir)) {
    return [];
  }

  ensureDir(targetDir);

  const results: SyncResult[] = [];
  const files = fs
    .readdirSync(libCommandsDir)
    .filter((file) => file.startsWith('kf-') && file.endsWith('.md'));

  for (const filename of files) {
    const name = filename.replace(/\.md$/, '');
    const sourcePath = path.join(libCommandsDir, filename);
    const targetSkillDir = path.join(targetDir, name);
    const targetSkillFile = path.join(targetSkillDir, 'SKILL.md');
    const sourceContent = fs.readFileSync(sourcePath, 'utf8');

    let action: 'created' | 'updated' | 'unchanged' = 'unchanged';

    if (!fs.existsSync(targetSkillFile)) {
      ensureDir(targetSkillDir);
      fs.writeFileSync(targetSkillFile, sourceContent, 'utf8');
      action = 'created';
    } else {
      const existingContent = fs.readFileSync(targetSkillFile, 'utf8');
      if (existingContent !== sourceContent) {
        fs.writeFileSync(targetSkillFile, sourceContent, 'utf8');
        action = 'updated';
      }
    }

    results.push({ name, file_path: targetSkillFile, action });
  }

  return results;
}

function syncBuiltInAgents(assistantHandle: string): SyncResult[] {
  if (assistantHandle !== 'claude-code') {
    return [];
  }

  const targetDir = process.env.CLAUDE_AGENTS_DIR || path.join(os.homedir(), '.claude', 'agents');
  const libAgentsDir = process.env.KF_AGENTS_DIR || path.join(__dirname, '../../lib/agents');

  return syncMarkdownDir(libAgentsDir, targetDir);
}

// Output styles are a Claude Code feature (selected with /output-style), so they
// are only installed for claude-code, like agents.
function syncBuiltInOutputStyles(assistantHandle: string): SyncResult[] {
  if (assistantHandle !== 'claude-code') {
    return [];
  }

  const targetDir =
    process.env.CLAUDE_OUTPUT_STYLES_DIR || path.join(os.homedir(), '.claude', 'output-styles');
  const libOutputStylesDir =
    process.env.KF_OUTPUT_STYLES_DIR || path.join(__dirname, '../../lib/output-styles');

  return syncMarkdownDir(libOutputStylesDir, targetDir);
}

// Copies each top-level .md file from sourceDir to targetDir, overwriting a
// target whose content differs. Files in targetDir that khef does not ship are
// left alone.
function syncMarkdownDir(sourceDir: string, targetDir: string): SyncResult[] {
  if (!fs.existsSync(sourceDir)) {
    return [];
  }

  ensureDir(targetDir);

  const results: SyncResult[] = [];
  const files = fs.readdirSync(sourceDir).filter((f) => f.endsWith('.md'));

  for (const filename of files) {
    const sourcePath = path.join(sourceDir, filename);
    const targetPath = path.join(targetDir, filename);
    const sourceContent = fs.readFileSync(sourcePath, 'utf8');

    let action: 'created' | 'updated' | 'unchanged' = 'unchanged';

    if (!fs.existsSync(targetPath)) {
      fs.writeFileSync(targetPath, sourceContent, 'utf8');
      action = 'created';
    } else {
      const existingContent = fs.readFileSync(targetPath, 'utf8');
      if (existingContent !== sourceContent) {
        fs.writeFileSync(targetPath, sourceContent, 'utf8');
        action = 'updated';
      }
    }

    results.push({
      name: filename.replace(/\.md$/, ''),
      file_path: targetPath,
      action,
    });
  }

  return results;
}

export function syncBuiltInCommands(assistantHandle: string): SyncResult[] {
  // Determine target directory based on assistant
  let targetDir: string;
  if (assistantHandle === 'claude-code') {
    targetDir = process.env.CLAUDE_COMMANDS_DIR || path.join(os.homedir(), '.claude', 'commands');
  } else if (assistantHandle === 'codex-cli') {
    targetDir = process.env.CODEX_PROMPTS_DIR || path.join(os.homedir(), '.codex', 'prompts');
  } else {
    throw new Error(`Unsupported assistant: ${assistantHandle}`);
  }

  // Built-in commands are in lib/prompts/ relative to project root
  const libCommandsDir = process.env.KF_COMMANDS_DIR || path.join(__dirname, '../../lib/prompts');

  if (!fs.existsSync(libCommandsDir)) {
    return [];
  }

  ensureDir(targetDir);

  const results: SyncResult[] = [];
  const files = fs.readdirSync(libCommandsDir).filter((f) => f.startsWith('kf-') && f.endsWith('.md'));

  for (const filename of files) {
    const sourcePath = path.join(libCommandsDir, filename);
    const targetPath = path.join(targetDir, filename);
    const sourceContent = fs.readFileSync(sourcePath, 'utf8');

    let action: 'created' | 'updated' | 'unchanged' = 'unchanged';

    if (!fs.existsSync(targetPath)) {
      fs.writeFileSync(targetPath, sourceContent, 'utf8');
      action = 'created';
    } else {
      const existingContent = fs.readFileSync(targetPath, 'utf8');
      if (existingContent !== sourceContent) {
        fs.writeFileSync(targetPath, sourceContent, 'utf8');
        action = 'updated';
      }
    }

    results.push({
      name: filename.replace(/\.md$/, ''),
      file_path: targetPath,
      action,
    });
  }

  // Also sync built-in skills
  results.push(...syncBuiltInSkills(assistantHandle));

  // Keep Codex's legacy kf-* prompts and also expose them as native skills.
  if (assistantHandle === 'codex-cli') {
    results.push(...syncCodexKfSkills());
  }

  // Also sync built-in agents and output styles
  results.push(...syncBuiltInAgents(assistantHandle));
  results.push(...syncBuiltInOutputStyles(assistantHandle));

  return results;
}
