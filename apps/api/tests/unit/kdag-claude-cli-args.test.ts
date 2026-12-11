import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildClaudeCliArgs,
  buildMcpConfigJson,
  claudeStepOptionsFromConfig,
  isRetrySafeClaudeInvocation,
  splitAllowedTools,
} from '../../src/services/kdag-executor';

const USER_TOOLS = ['mcp__khef__*', 'Read', 'Bash'];

describe('restart retry safety', () => {
  it('permits only minimal Claude invocations with no built-in or MCP tools', () => {
    expect(isRetrySafeClaudeInvocation({ context: 'minimal' }, USER_TOOLS)).toBe(true);
    expect(isRetrySafeClaudeInvocation({ context: 'minimal', tools: ['Read'] }, USER_TOOLS)).toBe(false);
    expect(isRetrySafeClaudeInvocation({ context: 'minimal', mcpServers: ['khef'] }, USER_TOOLS)).toBe(false);
    expect(isRetrySafeClaudeInvocation({ context: 'tools' }, USER_TOOLS)).toBe(false);
    expect(isRetrySafeClaudeInvocation({ context: 'user' }, USER_TOOLS)).toBe(false);
    expect(isRetrySafeClaudeInvocation({}, USER_TOOLS)).toBe(false);
  });
});

function valueAfter(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

describe('buildClaudeCliArgs', () => {
  it('minimal mode with no tools loads nothing from the user environment', () => {
    const { cliArgs, allowedTools } = buildClaudeCliArgs({ context: 'minimal', userAllowedTools: USER_TOOLS });
    expect(valueAfter(cliArgs, '--setting-sources')).toBe('');
    expect(cliArgs).toContain('--strict-mcp-config');
    expect(cliArgs).toContain('--no-session-persistence');
    expect(cliArgs).toContain('--disable-slash-commands');
    expect(valueAfter(cliArgs, '--tools')).toBe('');
    expect(cliArgs).not.toContain('--allowedTools');
    expect(cliArgs).not.toContain('--mcp-config');
    expect(allowedTools).toEqual([]);
  });

  it('minimal mode enables only the built-in tools the step names', () => {
    const { cliArgs, allowedTools } = buildClaudeCliArgs({
      context: 'minimal',
      userAllowedTools: USER_TOOLS,
      tools: ['Read', 'WebSearch'],
    });
    expect(valueAfter(cliArgs, '--tools')).toBe('Read,WebSearch');
    expect(valueAfter(cliArgs, '--allowedTools')).toBe('Read,WebSearch');
    expect(allowedTools).toEqual(['Read', 'WebSearch']);
    expect(cliArgs).not.toContain('--mcp-config');
  });

  it('minimal mode passes an explicit --mcp-config and allows that server wildcard', () => {
    const json = '{"mcpServers":{"khef":{"command":"node"}}}';
    const { cliArgs, allowedTools } = buildClaudeCliArgs({
      context: 'minimal',
      userAllowedTools: USER_TOOLS,
      mcpServers: ['khef'],
      mcpConfigJson: json,
    });
    expect(cliArgs).toContain('--strict-mcp-config');
    expect(valueAfter(cliArgs, '--mcp-config')).toBe(json);
    // Built-ins stay off unless requested — except ToolSearch, which Claude
    // Code needs in order to defer MCP schemas instead of inlining them all.
    expect(valueAfter(cliArgs, '--tools')).toBe('ToolSearch');
    expect(valueAfter(cliArgs, '--allowedTools')).toBe('ToolSearch,mcp__khef__*');
    expect(allowedTools).toEqual(['ToolSearch', 'mcp__khef__*']);
  });

  it('tools mode grants the kdag.allowedTools surface over the lean environment', () => {
    const json = '{"mcpServers":{"khef":{"command":"node"}}}';
    const { cliArgs, allowedTools } = buildClaudeCliArgs({
      context: 'tools',
      userAllowedTools: ['mcp__khef__*', 'Read', 'Bash', 'WebSearch'],
      tools: ['Read', 'Glob'],
      mcpConfigJson: json,
    });
    expect(valueAfter(cliArgs, '--setting-sources')).toBe('');
    expect(cliArgs).toContain('--strict-mcp-config');
    expect(valueAfter(cliArgs, '--mcp-config')).toBe(json);
    expect(valueAfter(cliArgs, '--tools')).toBe('Read,Bash,WebSearch,Glob,ToolSearch');
    expect(valueAfter(cliArgs, '--allowedTools')).toBe('Read,Bash,WebSearch,Glob,ToolSearch,mcp__khef__*');
    expect(allowedTools).toEqual(['Read', 'Bash', 'WebSearch', 'Glob', 'ToolSearch', 'mcp__khef__*']);
  });

  it('user mode reproduces the legacy flags and ignores per-step tool lists', () => {
    const { cliArgs, allowedTools } = buildClaudeCliArgs({
      context: 'user',
      userAllowedTools: USER_TOOLS,
      tools: ['Read'],
      mcpServers: ['khef'],
      mcpConfigJson: '{}',
      model: 'claude-sonnet-5-5',
      outputFormat: 'json',
    });
    expect(valueAfter(cliArgs, '--setting-sources')).toBe('user');
    expect(cliArgs).not.toContain('--strict-mcp-config');
    expect(cliArgs).not.toContain('--tools');
    expect(cliArgs).not.toContain('--mcp-config');
    expect(valueAfter(cliArgs, '--allowedTools')).toBe(USER_TOOLS.join(','));
    expect(valueAfter(cliArgs, '--model')).toBe('claude-sonnet-5-5');
    expect(valueAfter(cliArgs, '--output-format')).toBe('json');
    expect(allowedTools).toEqual(USER_TOOLS);
  });
});

describe('buildClaudeCliArgs tool deferral', () => {
  it('does not add ToolSearch when no MCP server is loaded', () => {
    const { cliArgs } = buildClaudeCliArgs({ context: 'minimal', userAllowedTools: [], tools: ['Read'] });
    expect(valueAfter(cliArgs, '--tools')).toBe('Read');
  });
});

describe('splitAllowedTools', () => {
  it('separates MCP wildcards from built-in tool names and dedupes', () => {
    expect(splitAllowedTools(['mcp__khef__*', 'Read', 'mcp__khef__get_stats', 'mcp__my_srv__*', 'Read', '']))
      .toEqual({ tools: ['Read'], mcpServers: ['khef', 'my_srv'] });
  });
});

describe('claudeStepOptionsFromConfig', () => {
  it('reads claude_context, tools and mcp_servers and drops junk', () => {
    expect(claudeStepOptionsFromConfig({
      claude_context: 'user',
      tools: ['Read', 7, '', 'Bash'],
      mcp_servers: ['khef', null],
      unrelated: true,
    })).toEqual({ context: 'user', tools: ['Read', 'Bash'], mcpServers: ['khef'] });
  });

  it('returns an empty object for missing or invalid config', () => {
    expect(claudeStepOptionsFromConfig(undefined)).toEqual({});
    expect(claudeStepOptionsFromConfig({ claude_context: 'everything', tools: 'Read' })).toEqual({});
    expect(claudeStepOptionsFromConfig({ claude_context: 'tools' })).toEqual({ context: 'tools' });
  });
});

describe('buildMcpConfigJson', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdag-mcp-'));
  const claudeJson = path.join(tmp, 'claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      khef: { command: 'node', args: ['build/index.js'], env: { KHEF_API_URL: 'http://localhost:3201' } },
      other: { type: 'http', url: 'https://example.test' },
    },
    projects: {},
  }));

  it('picks only the named servers from ~/.claude.json', () => {
    const parsed = JSON.parse(buildMcpConfigJson(['khef'], claudeJson));
    expect(Object.keys(parsed.mcpServers)).toEqual(['khef']);
    expect(parsed.mcpServers.khef.env.KHEF_API_URL).toBe('http://localhost:3201');
  });

  it('fails loudly on an unknown server name', () => {
    expect(() => buildMcpConfigJson(['nope'], claudeJson)).toThrow(/MCP server "nope" is not configured/);
  });

  it('fails loudly when the config file is unreadable', () => {
    expect(() => buildMcpConfigJson(['khef'], path.join(tmp, 'missing.json'))).toThrow(/Cannot read MCP servers/);
  });
});
