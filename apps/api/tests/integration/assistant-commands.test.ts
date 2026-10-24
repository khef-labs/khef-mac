import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { setupTestDb, TEST_DATABASE_URL } from '../setup';

// Set env before importing routes so db client uses correct URL
process.env.DATABASE_URL = TEST_DATABASE_URL;

import assistantRoutes from '../../src/routes/assistants';
import projectRoutes from '../../src/routes/projects';

describe('Assistant Commands API', () => {
  let app: FastifyInstance;
  let client: Client;
  let tempRoot: string;
  let userCommandsDir: string;
  let userSkillsDir: string;
  let codexPromptsDir: string;
  let codexSkillsDir: string;
  let mzCommandsDir: string;
  let builtInSkillsDir: string;
  let claudeAgentsDir: string;
  let claudeOutputStylesDir: string;
  let builtInOutputStylesDir: string;
  let projectRoot: string;
  let projectId: string;

  beforeAll(async () => {
    await setupTestDb();

    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'khef-commands-'));
    userCommandsDir = path.join(tempRoot, 'claude-commands');
    userSkillsDir = path.join(tempRoot, 'claude-skills');
    codexPromptsDir = path.join(tempRoot, 'codex-prompts');
    codexSkillsDir = path.join(tempRoot, 'codex-skills');
    mzCommandsDir = path.join(tempRoot, 'kf-commands');
    builtInSkillsDir = path.join(tempRoot, 'built-in-skills');
    claudeAgentsDir = path.join(tempRoot, 'claude-agents');
    claudeOutputStylesDir = path.join(tempRoot, 'claude-output-styles');
    builtInOutputStylesDir = path.join(tempRoot, 'built-in-output-styles');

    // Every sync target points into tempRoot so tests never write to ~/.claude
    process.env.CLAUDE_AGENTS_DIR = claudeAgentsDir;
    process.env.CLAUDE_OUTPUT_STYLES_DIR = claudeOutputStylesDir;
    process.env.KF_OUTPUT_STYLES_DIR = builtInOutputStylesDir;
    process.env.CLAUDE_COMMANDS_DIR = userCommandsDir;
    process.env.CLAUDE_SKILLS_DIR = userSkillsDir;
    process.env.CODEX_PROMPTS_DIR = codexPromptsDir;
    process.env.CODEX_SKILLS_DIR = codexSkillsDir;
    process.env.KF_COMMANDS_DIR = mzCommandsDir;
    process.env.KF_SKILLS_DIR = builtInSkillsDir;

    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(assistantRoutes, { prefix: '/api/assistants' });

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');

    fs.rmSync(userCommandsDir, { recursive: true, force: true });
    fs.rmSync(userSkillsDir, { recursive: true, force: true });
    fs.rmSync(codexPromptsDir, { recursive: true, force: true });
    fs.rmSync(codexSkillsDir, { recursive: true, force: true });
    fs.rmSync(builtInSkillsDir, { recursive: true, force: true });
    fs.rmSync(claudeOutputStylesDir, { recursive: true, force: true });
    fs.rmSync(builtInOutputStylesDir, { recursive: true, force: true });
    fs.mkdirSync(userCommandsDir, { recursive: true });
    fs.mkdirSync(userSkillsDir, { recursive: true });
    fs.mkdirSync(codexPromptsDir, { recursive: true });
    fs.mkdirSync(codexSkillsDir, { recursive: true });
    fs.mkdirSync(builtInSkillsDir, { recursive: true });

    projectRoot = path.join(tempRoot, 'project');
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.mkdirSync(projectRoot, { recursive: true });

    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Command Test Project', path: projectRoot }
    });
    projectId = JSON.parse(projectRes.payload).project.id;
  });

  it('creates, lists, updates, and deletes commands and skills', async () => {
    const createUserCommand = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: {
        name: 'User Command',
        description: 'User command description',
        content: 'Run something',
        scope: 'user',
        type: 'command'
      }
    });
    expect(createUserCommand.statusCode).toBe(201);
    const userCommand = JSON.parse(createUserCommand.payload).command;
    expect(fs.existsSync(userCommand.file_path)).toBe(true);

    const createUserSkill = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: {
        name: 'User Skill',
        description: 'User skill description',
        content: 'You are a helper.',
        scope: 'user',
        type: 'skill'
      }
    });
    expect(createUserSkill.statusCode).toBe(201);
    const userSkill = JSON.parse(createUserSkill.payload).command;
    expect(userSkill.file_path.endsWith('SKILL.md')).toBe(true);
    expect(fs.existsSync(userSkill.file_path)).toBe(true);

    const createProjectCommand = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: {
        name: 'Project Command',
        description: 'Project command description',
        content: 'Run project command',
        scope: 'project',
        type: 'command',
        project: projectId
      }
    });
    expect(createProjectCommand.statusCode).toBe(201);

    const createProjectSkill = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: {
        name: 'Project Skill',
        description: 'Project skill description',
        content: 'You are a project helper.',
        scope: 'project',
        type: 'skill',
        project: projectId
      }
    });
    expect(createProjectSkill.statusCode).toBe(201);

    const listAll = await app.inject({
      method: 'GET',
      url: `/api/assistants/claude-code/commands?scope=all&project=${projectId}`
    });
    expect(listAll.statusCode).toBe(200);
    const listBody = JSON.parse(listAll.payload);
    expect(listBody.commands).toHaveLength(4);
    listBody.commands.forEach((command: any) => {
      expect(command.file_path).toBeTruthy();
      expect(command.assistant_handle).toBe('claude-code');
    });

    const getUserSkill = await app.inject({
      method: 'GET',
      url: '/api/assistants/claude-code/commands/User%20Skill?scope=user&type=skill'
    });
    expect(getUserSkill.statusCode).toBe(200);

    const updateCommand = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/User%20Command?scope=user&type=command',
      payload: {
        content: 'Updated content',
        expected_hash: userCommand.hash
      }
    });
    expect(updateCommand.statusCode).toBe(200);
    const updated = JSON.parse(updateCommand.payload).command;
    expect(updated.content).toBe('Updated content');

    const conflictUpdate = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/User%20Command?scope=user&type=command',
      payload: {
        content: 'Another update',
        expected_hash: 'sha256:deadbeef'
      }
    });
    expect(conflictUpdate.statusCode).toBe(409);

    const deleteProjectSkill = await app.inject({
      method: 'DELETE',
      url: `/api/assistants/claude-code/commands/Project%20Skill?scope=project&type=skill&project=${projectId}`
    });
    expect(deleteProjectSkill.statusCode).toBe(200);
  });

  it('creates, lists, updates, and deletes codex-cli prompts', async () => {
    // Create a prompt
    const createPrompt = await app.inject({
      method: 'POST',
      url: '/api/assistants/codex-cli/commands',
      payload: {
        name: 'Test Prompt',
        description: 'A test prompt for codex',
        content: 'You are a helpful assistant.',
        scope: 'user',
        type: 'prompt'
      }
    });
    expect(createPrompt.statusCode).toBe(201);
    const prompt = JSON.parse(createPrompt.payload).command;
    expect(prompt.type).toBe('prompt');
    expect(prompt.assistant_handle).toBe('codex-cli');
    expect(fs.existsSync(prompt.file_path)).toBe(true);

    // List prompts
    const listPrompts = await app.inject({
      method: 'GET',
      url: '/api/assistants/codex-cli/commands?scope=user&type=prompt'
    });
    expect(listPrompts.statusCode).toBe(200);
    const listBody = JSON.parse(listPrompts.payload);
    expect(listBody.commands).toHaveLength(1);
    expect(listBody.commands[0].name).toBe('Test Prompt');

    // Get single prompt
    const getPrompt = await app.inject({
      method: 'GET',
      url: '/api/assistants/codex-cli/commands/Test%20Prompt?scope=user&type=prompt'
    });
    expect(getPrompt.statusCode).toBe(200);

    // Update prompt
    const updatePrompt = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/codex-cli/commands/Test%20Prompt?scope=user&type=prompt',
      payload: {
        content: 'Updated prompt content',
        expected_hash: prompt.hash
      }
    });
    expect(updatePrompt.statusCode).toBe(200);
    const updated = JSON.parse(updatePrompt.payload).command;
    expect(updated.content).toBe('Updated prompt content');

    // Delete prompt
    const deletePrompt = await app.inject({
      method: 'DELETE',
      url: '/api/assistants/codex-cli/commands/Test%20Prompt?scope=user&type=prompt'
    });
    expect(deletePrompt.statusCode).toBe(200);

    // Verify deleted
    const listAfterDelete = await app.inject({
      method: 'GET',
      url: '/api/assistants/codex-cli/commands?scope=user&type=prompt'
    });
    expect(JSON.parse(listAfterDelete.payload).commands).toHaveLength(0);
  });

  it('creates, lists, updates, and deletes codex-cli skills', async () => {
    const createSkill = await app.inject({
      method: 'POST',
      url: '/api/assistants/codex-cli/commands',
      payload: {
        name: 'Test Skill',
        description: 'A test skill for Codex',
        content: 'Follow this reusable workflow.',
        scope: 'user',
        type: 'skill'
      }
    });
    expect(createSkill.statusCode).toBe(201);
    const skill = JSON.parse(createSkill.payload).command;
    expect(skill.type).toBe('skill');
    expect(skill.assistant_handle).toBe('codex-cli');
    expect(skill.file_path).toBe(path.join(codexSkillsDir, 'Test Skill', 'SKILL.md'));

    const listSkills = await app.inject({
      method: 'GET',
      url: '/api/assistants/codex-cli/commands?scope=user&type=skill'
    });
    expect(listSkills.statusCode).toBe(200);
    expect(JSON.parse(listSkills.payload).commands).toHaveLength(1);

    const updateSkill = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/codex-cli/commands/Test%20Skill?scope=user&type=skill',
      payload: {
        content: 'Follow the updated reusable workflow.',
        expected_hash: skill.hash
      }
    });
    expect(updateSkill.statusCode).toBe(200);
    expect(JSON.parse(updateSkill.payload).command.content).toBe('Follow the updated reusable workflow.');

    const deleteSkill = await app.inject({
      method: 'DELETE',
      url: '/api/assistants/codex-cli/commands/Test%20Skill?scope=user&type=skill'
    });
    expect(deleteSkill.statusCode).toBe(200);
    expect(fs.existsSync(path.join(codexSkillsDir, 'Test Skill'))).toBe(false);
  });

  it('rejects project scope for codex-cli prompts', async () => {
    const createProjectPrompt = await app.inject({
      method: 'POST',
      url: '/api/assistants/codex-cli/commands',
      payload: {
        name: 'Project Prompt',
        description: 'Should fail',
        content: 'Content',
        scope: 'project',
        type: 'prompt',
        project: projectId
      }
    });
    expect(createProjectPrompt.statusCode).toBe(400);
    expect(JSON.parse(createProjectPrompt.payload).error).toContain('not supported');
  });

  it('syncs built-in commands to both claude-code and codex-cli', async () => {
    // Set up a test mz command
    fs.mkdirSync(mzCommandsDir, { recursive: true });
    fs.writeFileSync(
      path.join(mzCommandsDir, 'kf-test-command.md'),
      '---\nname: kf-test-command\ndescription: Test command\n---\n\nTest content',
      'utf8'
    );
    const summarySkillDir = path.join(builtInSkillsDir, 'get-session-summary');
    const identitySkillDir = path.join(builtInSkillsDir, 'assume-identity');
    const claudeOnlySkillDir = path.join(builtInSkillsDir, 'claude-only');
    fs.mkdirSync(summarySkillDir, { recursive: true });
    fs.mkdirSync(identitySkillDir, { recursive: true });
    fs.mkdirSync(claudeOnlySkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(summarySkillDir, 'SKILL.md'),
      '---\nname: get-session-summary\ndescription: Fetch the current session summary.\n---\n\nFetch it.',
      'utf8'
    );
    fs.writeFileSync(
      path.join(claudeOnlySkillDir, 'SKILL.md'),
      '---\nname: claude-only\ndescription: Claude-only test skill.\n---\n\nUse Claude tools.',
      'utf8'
    );
    const claudeIdentitySkill = '---\nname: assume-identity\ndescription: Claude identity workflow.\n---\n\nUse the Claude workflow.';
    const codexIdentitySkill = '---\nname: assume-identity\ndescription: Codex identity workflow.\n---\n\nUse the Codex workflow.';
    fs.writeFileSync(path.join(identitySkillDir, 'SKILL.md'), claudeIdentitySkill, 'utf8');
    fs.writeFileSync(path.join(identitySkillDir, 'CODEX.md'), codexIdentitySkill, 'utf8');
    fs.writeFileSync(path.join(identitySkillDir, 'repaint-badge.applescript'), 'return "ok"', 'utf8');

    // Sync to claude-code
    const claudeSync = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands/sync'
    });
    expect(claudeSync.statusCode).toBe(200);
    const claudeResults = JSON.parse(claudeSync.payload).results;
    const claudeTestCmd = claudeResults.find((r: any) => r.name === 'kf-test-command');
    expect(claudeTestCmd).toBeDefined();
    expect(claudeTestCmd.action).toBe('created');
    expect(fs.existsSync(path.join(userCommandsDir, 'kf-test-command.md'))).toBe(true);

    // Sync to codex-cli
    const codexSync = await app.inject({
      method: 'POST',
      url: '/api/assistants/codex-cli/commands/sync'
    });
    expect(codexSync.statusCode).toBe(200);
    const codexResults = JSON.parse(codexSync.payload).results;
    const codexTestCmd = codexResults.find((r: any) => r.name === 'kf-test-command');
    expect(codexTestCmd).toBeDefined();
    expect(codexTestCmd.action).toBe('created');
    expect(fs.existsSync(path.join(codexPromptsDir, 'kf-test-command.md'))).toBe(true);
    expect(fs.existsSync(path.join(codexSkillsDir, 'kf-test-command', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(codexSkillsDir, 'get-session-summary', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(codexSkillsDir, 'assume-identity', 'SKILL.md'), 'utf8')).toBe(codexIdentitySkill);
    expect(fs.readFileSync(path.join(codexSkillsDir, 'assume-identity', 'repaint-badge.applescript'), 'utf8')).toBe('return "ok"');
    expect(fs.readFileSync(path.join(userSkillsDir, 'assume-identity', 'SKILL.md'), 'utf8')).toBe(claudeIdentitySkill);
    expect(fs.existsSync(path.join(codexSkillsDir, 'claude-only', 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(userSkillsDir, 'claude-only', 'SKILL.md'))).toBe(true);

    // Verify both files have the same content
    const claudeContent = fs.readFileSync(path.join(userCommandsDir, 'kf-test-command.md'), 'utf8');
    const codexContent = fs.readFileSync(path.join(codexPromptsDir, 'kf-test-command.md'), 'utf8');
    expect(claudeContent).toBe(codexContent);

    // Re-sync should report unchanged
    const claudeResync = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands/sync'
    });
    const resyncResults = JSON.parse(claudeResync.payload).results;
    const resyncTestCmd = resyncResults.find((r: any) => r.name === 'kf-test-command');
    expect(resyncTestCmd.action).toBe('unchanged');
  });

  it('creates, lists, updates, and deletes claude-code output styles', async () => {
    const createUserStyle = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: { name: 'terse', description: 'Short answers', content: 'Be brief.', scope: 'user', type: 'output-style' }
    });
    expect(createUserStyle.statusCode).toBe(201);
    const userStyle = JSON.parse(createUserStyle.payload).command;
    expect(userStyle.type).toBe('output-style');
    expect(userStyle.file_path).toBe(path.join(claudeOutputStylesDir, 'terse.md'));

    const createProjectStyle = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: { name: 'project-style', content: 'Project voice.', scope: 'project', type: 'output-style', project: projectId }
    });
    expect(createProjectStyle.statusCode).toBe(201);
    expect(JSON.parse(createProjectStyle.payload).command.file_path)
      .toBe(path.join(projectRoot, '.claude', 'output-styles', 'project-style.md'));

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: { name: 'terse', content: 'Again.', scope: 'user', type: 'output-style' }
    });
    expect(duplicate.statusCode).toBe(409);

    // A typed list returns only output styles, from both scopes
    const list = await app.inject({
      method: 'GET',
      url: `/api/assistants/claude-code/commands?scope=all&type=output-style&project=${projectId}`
    });
    expect(list.statusCode).toBe(200);
    const listed = JSON.parse(list.payload).commands;
    expect(listed.map((c: any) => `${c.scope}:${c.name}`).sort()).toEqual(['project:project-style', 'user:terse']);

    const get = await app.inject({ method: 'GET', url: '/api/assistants/claude-code/commands/terse?scope=user&type=output-style' });
    expect(get.statusCode).toBe(200);
    expect(JSON.parse(get.payload).command.content).toBe('Be brief.');

    const rename = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/terse?scope=user&type=output-style',
      payload: { name: 'brief', content: 'Be very brief.' }
    });
    expect(rename.statusCode).toBe(200);
    expect(fs.existsSync(path.join(claudeOutputStylesDir, 'terse.md'))).toBe(false);
    expect(fs.existsSync(path.join(claudeOutputStylesDir, 'brief.md'))).toBe(true);

    const del = await app.inject({ method: 'DELETE', url: '/api/assistants/claude-code/commands/brief?scope=user&type=output-style' });
    expect(del.statusCode).toBe(200);
    expect(fs.existsSync(path.join(claudeOutputStylesDir, 'brief.md'))).toBe(false);
  });

  it('keeps frontmatter keys other than name and description when editing', async () => {
    // An output style with a key the editor does not manage
    fs.mkdirSync(claudeOutputStylesDir, { recursive: true });
    const stylePath = path.join(claudeOutputStylesDir, 'clear.md');
    fs.writeFileSync(
      stylePath,
      '---\nname: clear\ndescription: Old description\nkeep-coding-instructions: true\n---\n\nOld body.',
      'utf8'
    );

    const editStyle = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/clear?scope=user&type=output-style',
      payload: { name: 'clearer', description: 'New description', content: 'New body.' }
    });
    expect(editStyle.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(claudeOutputStylesDir, 'clearer.md'), 'utf8')).toBe(
      '---\nname: clearer\ndescription: New description\nkeep-coding-instructions: true\n---\n\nNew body.'
    );

    // A skill with a list value and a multi-line description: the list must
    // survive, and the old description's continuation lines must not
    const skillDir = path.join(userSkillsDir, 'tools-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: tools-skill\ndescription: |\n  First line\n  Second line\nallowed-tools:\n  - Read\n  - Grep\ndisable-model-invocation: true\n---\n\nBody.',
      'utf8'
    );

    const editSkill = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/tools-skill?scope=user&type=skill',
      payload: { description: 'One line now' }
    });
    expect(editSkill.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(
      '---\nname: tools-skill\ndescription: One line now\nallowed-tools:\n  - Read\n  - Grep\ndisable-model-invocation: true\n---\n\nBody.'
    );
  });

  it('keeps a block-scalar description when only the content changes', async () => {
    const skillDir = path.join(userSkillsDir, 'block-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, 'SKILL.md');
    const frontmatter = '---\nname: block-skill\ndescription: |\n  First line\n  Second line\nallowed-tools: Read\n---';
    fs.writeFileSync(skillPath, `${frontmatter}\n\nOld body.`, 'utf8');

    // The API reads the block scalar as its real text, not "|"
    const get = await app.inject({ method: 'GET', url: '/api/assistants/claude-code/commands/block-skill?scope=user&type=skill' });
    expect(get.statusCode).toBe(200);
    const fetched = JSON.parse(get.payload).command;
    expect(fetched.description).toBe('First line\nSecond line\n');

    // A content-only PATCH keeps the description lines exactly
    const contentOnly = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/block-skill?scope=user&type=skill',
      payload: { content: 'New body.' }
    });
    expect(contentOnly.statusCode).toBe(200);
    expect(fs.readFileSync(skillPath, 'utf8')).toBe(`${frontmatter}\n\nNew body.`);

    // The UI sends the description back unchanged on every save; that must
    // also leave the original lines alone
    const uiSave = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/block-skill?scope=user&type=skill',
      payload: { description: fetched.description, content: 'UI body.' }
    });
    expect(uiSave.statusCode).toBe(200);
    expect(fs.readFileSync(skillPath, 'utf8')).toBe(`${frontmatter}\n\nUI body.`);

    // A value written in a style the serializer would change (double quotes
    // around a colon) proves unchanged fields are kept, not rewritten
    fs.mkdirSync(claudeOutputStylesDir, { recursive: true });
    const stylePath = path.join(claudeOutputStylesDir, 'quoted-desc.md');
    const styleFrontmatter = '---\nname: quoted-desc\ndescription: "Quoted: text"\n---';
    fs.writeFileSync(stylePath, `${styleFrontmatter}\n\nOld.`, 'utf8');
    const styleSave = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/quoted-desc?scope=user&type=output-style',
      payload: { description: 'Quoted: text', content: 'New.' }
    });
    expect(styleSave.statusCode).toBe(200);
    expect(fs.readFileSync(stylePath, 'utf8')).toBe(`${styleFrontmatter}\n\nNew.`);
  });

  it('handles quoted keys, comments, and CRLF line endings when editing', async () => {
    fs.mkdirSync(claudeOutputStylesDir, { recursive: true });

    // Quoted keys are the same field: changing them must not add a duplicate
    const quotedPath = path.join(claudeOutputStylesDir, 'quoted.md');
    fs.writeFileSync(
      quotedPath,
      "---\n'name': quoted\n\"description\": old\n# kept comment\nkeep-coding-instructions: true\n---\n\nBody.",
      'utf8'
    );
    const quoted = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/quoted?scope=user&type=output-style',
      payload: { description: 'new' }
    });
    expect(quoted.statusCode).toBe(200);
    expect(fs.readFileSync(quotedPath, 'utf8')).toBe(
      "---\n'name': quoted\ndescription: new\n# kept comment\nkeep-coding-instructions: true\n---\n\nBody."
    );

    // A CRLF file keeps CRLF in the frontmatter and the separator, including
    // on lines the edit rewrites
    const crlfPath = path.join(claudeOutputStylesDir, 'crlf.md');
    fs.writeFileSync(
      crlfPath,
      '---\r\nname: crlf\r\ndescription: old\r\nkeep-coding-instructions: true\r\n---\r\n\r\nLine one.\r\nLine two.',
      'utf8'
    );
    const crlf = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/crlf?scope=user&type=output-style',
      payload: { description: 'new' }
    });
    expect(crlf.statusCode).toBe(200);
    expect(fs.readFileSync(crlfPath, 'utf8')).toBe(
      '---\r\nname: crlf\r\ndescription: new\r\nkeep-coding-instructions: true\r\n---\r\n\r\nLine one.\r\nLine two.'
    );
  });

  it('keeps indented comments and treats # lines inside block values as text', async () => {
    fs.mkdirSync(claudeOutputStylesDir, { recursive: true });
    const patchDescription = (name: string, description: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/assistants/claude-code/commands/${name}?scope=user&type=output-style`,
        payload: { description }
      });

    // Indented comments, directly and after a blank line, survive replacing
    // the field above them
    const commentPath = path.join(claudeOutputStylesDir, 'commented.md');
    fs.writeFileSync(
      commentPath,
      '---\nname: commented\ndescription: old\n  # why this style exists\n\n  # second note\nkeep: true\n---\n\nBody.',
      'utf8'
    );
    expect((await patchDescription('commented', 'new')).statusCode).toBe(200);
    expect(fs.readFileSync(commentPath, 'utf8')).toBe(
      '---\nname: commented\ndescription: new\n  # why this style exists\n\n  # second note\nkeep: true\n---\n\nBody.'
    );

    // Inside a block value, "# Heading" is part of the text, so it is replaced
    // along with the value instead of being left behind
    const blockPath = path.join(claudeOutputStylesDir, 'block-heading.md');
    fs.writeFileSync(
      blockPath,
      '---\nname: block-heading\ndescription: |\n  # Heading\n  Text\nkeep: true\n---\n\nBody.',
      'utf8'
    );
    const get = await app.inject({ method: 'GET', url: '/api/assistants/claude-code/commands/block-heading?scope=user&type=output-style' });
    expect(JSON.parse(get.payload).command.description).toBe('# Heading\nText\n');
    expect((await patchDescription('block-heading', 'Replaced')).statusCode).toBe(200);
    expect(fs.readFileSync(blockPath, 'utf8')).toBe(
      '---\nname: block-heading\ndescription: Replaced\nkeep: true\n---\n\nBody.'
    );
  });

  it('treats frontmatter values as the text written, not dates or numbers', async () => {
    fs.mkdirSync(claudeOutputStylesDir, { recursive: true });
    const stylePath = path.join(claudeOutputStylesDir, '2024-01-01.md');
    const frontmatter = '---\nname: 2024-01-01\ndescription: 007\nkeep: true\n---';
    fs.writeFileSync(stylePath, `${frontmatter}\n\nOld.`, 'utf8');

    const get = await app.inject({ method: 'GET', url: '/api/assistants/claude-code/commands/2024-01-01?scope=user&type=output-style' });
    expect(get.statusCode).toBe(200);
    const fetched = JSON.parse(get.payload).command;
    expect(fetched.name).toBe('2024-01-01');
    expect(fetched.description).toBe('007');

    // A UI-style save sends both values back unchanged; neither line is rewritten
    const save = await app.inject({
      method: 'PATCH',
      url: '/api/assistants/claude-code/commands/2024-01-01?scope=user&type=output-style',
      payload: { description: fetched.description, content: 'New.' }
    });
    expect(save.statusCode).toBe(200);
    expect(fs.readFileSync(stylePath, 'utf8')).toBe(`${frontmatter}\n\nNew.`);
  });

  it('returns 400 when creating a command for codex-cli', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/assistants/codex-cli/commands',
      payload: { name: 'nope', content: 'x', scope: 'user', type: 'command' }
    });
    expect(create.statusCode).toBe(400);
    expect(JSON.parse(create.payload).error).toBe('Commands are not supported for this assistant');
  });

  it('rejects output styles for codex-cli', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/assistants/codex-cli/commands',
      payload: { name: 'terse', content: 'Be brief.', scope: 'user', type: 'output-style' }
    });
    expect(create.statusCode).toBe(400);
    expect(JSON.parse(create.payload).error).toMatch(/not supported/);

    const list = await app.inject({ method: 'GET', url: '/api/assistants/codex-cli/commands?scope=user&type=output-style' });
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.payload).commands).toEqual([]);
  });

  it('syncs built-in output styles to claude-code only', async () => {
    fs.mkdirSync(builtInOutputStylesDir, { recursive: true });
    const styleContent = '---\nname: test-style\ndescription: Test output style\n---\n\nWrite plainly.';
    fs.writeFileSync(path.join(builtInOutputStylesDir, 'test-style.md'), styleContent, 'utf8');

    // A style the user added by hand must survive a sync
    fs.mkdirSync(claudeOutputStylesDir, { recursive: true });
    const userStylePath = path.join(claudeOutputStylesDir, 'user-style.md');
    fs.writeFileSync(userStylePath, 'user owned', 'utf8');

    const targetPath = path.join(claudeOutputStylesDir, 'test-style.md');
    const syncClaude = async () => {
      const res = await app.inject({ method: 'POST', url: '/api/assistants/claude-code/commands/sync' });
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.payload).results.find((r: any) => r.file_path === targetPath);
    };

    const created = await syncClaude();
    expect(created.name).toBe('test-style');
    expect(created.action).toBe('created');
    expect(fs.readFileSync(targetPath, 'utf8')).toBe(styleContent);

    expect((await syncClaude()).action).toBe('unchanged');

    // A local edit to a shipped style is overwritten with the built-in copy
    fs.writeFileSync(targetPath, 'edited locally', 'utf8');
    expect((await syncClaude()).action).toBe('updated');
    expect(fs.readFileSync(targetPath, 'utf8')).toBe(styleContent);

    expect(fs.readFileSync(userStylePath, 'utf8')).toBe('user owned');

    // Codex has no output styles, so its sync must not report or write any
    const codexRes = await app.inject({ method: 'POST', url: '/api/assistants/codex-cli/commands/sync' });
    expect(codexRes.statusCode).toBe(200);
    const codexResults = JSON.parse(codexRes.payload).results;
    expect(codexResults.some((r: any) => r.name === 'test-style')).toBe(false);
  });

  it('returns compact results by default, full content with compact=false', async () => {
    // Create a command with content
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/assistants/claude-code/commands',
      payload: {
        name: 'Compact Test',
        description: 'Test description',
        content: 'This is the command content',
        scope: 'user',
        type: 'command'
      }
    });
    expect(createRes.statusCode).toBe(201);

    // List without compact param - should return compact (no content)
    const listCompact = await app.inject({
      method: 'GET',
      url: '/api/assistants/claude-code/commands?scope=user&type=command'
    });
    expect(listCompact.statusCode).toBe(200);
    const compactBody = JSON.parse(listCompact.payload);
    expect(compactBody.commands).toHaveLength(1);
    expect(compactBody.commands[0].name).toBe('Compact Test');
    expect(compactBody.commands[0].content).toBeUndefined();

    // List with compact=false - should return full content
    const listFull = await app.inject({
      method: 'GET',
      url: '/api/assistants/claude-code/commands?scope=user&type=command&compact=false'
    });
    expect(listFull.statusCode).toBe(200);
    const fullBody = JSON.parse(listFull.payload);
    expect(fullBody.commands).toHaveLength(1);
    expect(fullBody.commands[0].name).toBe('Compact Test');
    expect(fullBody.commands[0].content).toBe('This is the command content');

    // Get by name - should always return full content
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/assistants/claude-code/commands/Compact%20Test?scope=user&type=command'
    });
    expect(getRes.statusCode).toBe(200);
    const getBody = JSON.parse(getRes.payload);
    expect(getBody.command.name).toBe('Compact Test');
    expect(getBody.command.content).toBe('This is the command content');
  });
});
