import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { KhefClient } from '../clients/khef-client.js';
import type { DbClient } from '../clients/db-client.js';
import type { ToolResult } from '../types.js';

const appSchema = { type: 'object', properties: {
  id: { type: 'string', description: 'Stable lowercase kebab-case app ID.' },
  name: { type: 'string' }, description: { type: 'string' }, executable: { type: 'string' },
  args: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' },
  url: { type: 'string' }, health: { type: 'string' }, env: { type: 'array', items: { type: 'string' } },
  capture_logs: { type: 'boolean' }, inherit_theme: { type: 'boolean', description: 'Pass Khef theme in the opened app URL.' },
}, required: ['id', 'name', 'executable', 'cwd'] };

export const tools: Tool[] = [
  { name: 'list_local_apps', description: 'List machine-local registered apps and observed status.', inputSchema: { type: 'object', properties: {} } },
  { name: 'control_local_app', description: 'Start, stop, or restart a registered local app on this machine.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, action: { type: 'string', enum: ['start', 'stop', 'restart'] } }, required: ['id', 'action'] } },
  { name: 'register_local_app', description: 'Register a local app using an executable, argv, and working directory. Does not start it.', inputSchema: { type: 'object', properties: { app: appSchema }, required: ['app'] } },
  { name: 'update_local_app', description: 'Replace an existing local app definition. Provide the full definition including its existing ID.', inputSchema: { type: 'object', properties: { app: appSchema }, required: ['app'] } },
];

export async function handleTool(name: string, args: Record<string, unknown>, _client: KhefClient, _db: DbClient): Promise<ToolResult | null> {
  if (!['list_local_apps', 'control_local_app', 'register_local_app', 'update_local_app'].includes(name)) return null;
  const directory = path.resolve(process.env.KHEF_LOCAL_APPS_DIR || path.join(os.homedir(), '.khef', 'local-apps'));
  const token = (await readFile(path.join(directory, 'agent-token'), 'utf8')).trim();
  const base = process.env.KHEF_API_URL || 'http://localhost:3201';
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) throw new Error('Local app control requires a loopback Khef API URL');
  const endpoint = name === 'list_local_apps' ? '/list' : name === 'control_local_app' ? `/${encodeURIComponent(String(args.id))}/${encodeURIComponent(String(args.action))}` : '/register';
  const body = name === 'register_local_app' || name === 'update_local_app' ? { app: args.app, update: name === 'update_local_app' } : {};
  const response = await fetch(`${base.replace(/\/$/, '')}/api/local-apps${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const data = await response.json();
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], ...(response.ok ? {} : { isError: true }) };
}
