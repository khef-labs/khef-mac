#!/usr/bin/env node
// Writes build/tools-manifest.json after `tsc`: the byte size of every MCP tool
// definition as the model receives it (name + description + inputSchema), so
// the API's context-budget endpoint can report the tool-schema share of a
// session's system prompt without importing the server.
//
// Deterministic: modules load in filename order, tools keep their array order,
// and each tool is serialized with JSON.stringify in the module's own key order,
// so the same source yields the same bytes and sha256.
import { createHash } from 'node:crypto';
import { readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const buildDir = resolve(here, '../build');
const toolsDir = join(buildDir, 'tools');

const files = readdirSync(toolsDir).filter((f) => f.endsWith('.js')).sort();
const tools = [];
const hash = createHash('sha256');
let totalBytes = 0;

for (const file of files) {
  const mod = await import(pathToFileURL(join(toolsDir, file)).href);
  const list = Array.isArray(mod.tools) ? mod.tools : [];
  for (const tool of list) {
    const json = JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
    const bytes = Buffer.byteLength(json, 'utf8');
    hash.update(json);
    totalBytes += bytes;
    tools.push({ name: tool.name, module: file, bytes });
  }
}

const manifest = {
  version: 1,
  generated_at: new Date().toISOString(),
  sha256: hash.digest('hex'),
  tool_count: tools.length,
  total_bytes: totalBytes,
  tools,
};

const out = join(buildDir, 'tools-manifest.json');
writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
console.log(`tools-manifest.json: ${tools.length} tools, ${totalBytes.toLocaleString()} bytes, sha256 ${manifest.sha256.slice(0, 12)}`);
