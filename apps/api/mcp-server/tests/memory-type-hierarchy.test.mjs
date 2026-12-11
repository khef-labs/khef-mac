import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMemoryTypes } from '../build/formatters/memory-types.js';
import { init, refresh } from '../build/type-registry.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getTools, handleTool } from '../build/tools/memories.js';

const entries = [
  { type: 'project-note' },
  { type: 'google-doc' },
  { type: 'report', parent_type: 'google-doc' },
  { type: 'reference' },
  { type: 'reference', parent_type: 'google-doc' },
];

test('catalog labels nested types using the API parent_type field', () => {
  const text = formatMemoryTypes({ memory_types: entries });
  assert.match(text, /\*\*report\*\*.*child of google-doc; requires parent_type='google-doc'/);
  assert.match(text, /\*\*project-note\*\*.*standalone/);
  assert.match(text, /\*\*reference\*\*.*standalone/);
  assert.match(text, /\*\*reference\*\*.*child of google-doc/);
});

test('create and update schemas retain hierarchy beside their deduplicated type enum', async () => {
  let types = entries;
  const notifications = [];
  await init({ listMemoryTypes: async () => ({memory_types: types}) }, {
    notification: async message => notifications.push(message),
  });
  for (const name of ['create_memory', 'update_memory']) {
    const schema = getTools().find(t => t.name === name).inputSchema.properties;
    assert(schema.type.enum.includes('report'));
    assert.equal(schema.type.enum.filter(t => t === 'reference').length, 1);
    assert.match(schema.type.description, /google-doc > report/);
    assert.match(schema.type.description, /standalone type only \(404 if absent\)/);
    assert.match(schema.parent_type.description, /Required for every nested type/);
  }
  types = [{type: 'project-note'}, {type: 'finding', parent_type: 'audit'}];
  await refresh();
  const schema = getTools().find(t => t.name === 'create_memory').inputSchema.properties.type;
  assert.match(schema.description, /audit > finding/);
  assert.doesNotMatch(schema.description, /google-doc > report/);
  assert(!schema.enum.includes('report'));
  assert.equal(notifications[0].method, 'notifications/tools/list_changed');
});

test('file-based creation supports an explicit nested selection', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'khef-type-selection-'));
  try {
    const file = path.join(directory, 'report.md');
    await writeFile(file, 'Audit content');
    let args;
    await handleTool('create_memory_from_file', {
      project_id: 'khef', handle: 'audit', title: 'Audit', file_path: file,
      type: 'report', parent_type: 'google-doc',
    }, {createMemory: async (...values) => {args = values; return {memory:{id:'fixture'}};}}, {});
    assert.equal(args[3], 'Audit content');
    assert.equal(args[4], 'report');
    assert.equal(args[7], 'google-doc');
    const schema = getTools().find(t => t.name === 'create_memory_from_file').inputSchema.properties;
    assert(schema.parent_type);
  } finally {await rm(directory, {recursive:true,force:true});}
});
