import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KhefClient } from '../build/clients/khef-client.js';
import { tools, handleTool } from '../build/tools/files.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const projectId = '01900000-0000-7000-8000-000000000001';

test('uploads local image bytes as multipart and returns usable image Markdown', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'khef-upload-'));
  const filename = 'screen shot.PNG';
  const bytes = Buffer.from('89504e470d0a1a0a000102030405', 'hex');
  const calls = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ url: request.url, headers: request.headers, body: Buffer.concat(chunks) });
    response.setHeader('content-type', 'application/json');
    if (request.url.startsWith('/api/projects?')) return response.end(JSON.stringify({ projects: [{ id: projectId }] }));
    response.end(JSON.stringify({ id: 'uploaded', url: '/api/files/uploaded', filename, mime_type: 'image/png', project_id: projectId }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await writeFile(path.join(directory, filename), bytes);
    const base = `http://127.0.0.1:${server.address().port}`;
    const result = await handleTool('upload_file', { project_id: 'khef', file_path: path.join(directory, filename) }, new KhefClient(base));
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.url, `${base}/api/files/uploaded`);
    assert.equal(data.relative_url, '/api/files/uploaded');
    assert.equal(data.markdown, `![${filename}](<${base}/api/files/uploaded>)`);
    assert.match(calls[0].url, /handle=khef/);
    assert.equal(calls[1].url, `/api/projects/${projectId}/files`);
    assert.match(calls[1].headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.ok(calls[1].body.includes(bytes));
    assert.match(calls[1].body.toString(), /filename="screen shot.PNG"/);
    assert.match(calls[1].body.toString(), /Content-Type: image\/png/);
    assert.match(tools[0].description, /image, screenshot, photo, attachment/);
    assert.match(tools[0].description, /create_memory_from_file/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('validates local files, infers attachment links, and propagates upload errors', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'khef-upload-validation-'));
  const calls = [];
  const client = { uploadFile: async (...args) => { calls.push(args); return { url: 'http://localhost:3201/api/files/pdf' }; } };
  try {
    const file = path.join(directory, 'document');
    await writeFile(file, 'PDF bytes');
    await assert.rejects(handleTool('upload_file', { project_id: 'khef', file_path: 'relative.png' }, client), /absolute/);
    await assert.rejects(handleTool('upload_file', { project_id: 'khef', file_path: directory }, client), /regular file/);
    await assert.rejects(handleTool('upload_file', { project_id: 'khef', file_path: path.join(directory, 'missing.png') }, client), /ENOENT/);
    await assert.rejects(handleTool('upload_file', { project_id: 'khef', file_path: file }, client), /Unsupported/);
    assert.equal(calls.length, 0);
    const result = await handleTool('upload_file', { project_id: 'khef', file_path: file, mime_type: 'application/pdf' }, client);
    assert.equal(JSON.parse(result.content[0].text).markdown, '[document](<http://localhost:3201/api/files/pdf>)');
    assert.equal(calls[0][1].type, 'application/pdf');
    assert.equal(await handleTool('unrelated', {}, client), null);
    await assert.rejects(handleTool('upload_file', { project_id: 'khef', file_path: file, mime_type: 'application/pdf' }, { uploadFile: async () => { throw Error('API request failed: 413'); } }), /413/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a fresh MCP session discovers and calls upload_file over stdio', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'khef-upload-stdio-'));
  let uploadCount = 0;
  let rejectUpload = false;
  const server = createServer(async (request, response) => {
    for await (const chunk of request) { /* consume multipart data */ }
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET') return response.end(JSON.stringify({ types: [] }));
    uploadCount++;
    if (rejectUpload) { response.statusCode = 413; return response.end(JSON.stringify({ error: 'Too large' })); }
    response.end(JSON.stringify({ id: 'stdio-file', url: '/api/files/stdio-file', mime_type: 'image/png' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../build/index.js', import.meta.url))],
    env: { ...process.env, KHEF_API_URL: `http://127.0.0.1:${server.address().port}` },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'upload-file-regression', version: '1.0.0' });
  try {
    await writeFile(path.join(directory, 'image.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    await client.connect(transport);
    const inventory = await client.listTools();
    const upload = inventory.tools.find(tool => tool.name === 'upload_file');
    assert.ok(upload);
    assert.match(upload.description, /screenshot/);
    const args = { project_id: projectId, file_path: path.join(directory, 'image.png') };
    const result = await client.callTool({ name: 'upload_file', arguments: args });
    assert.ok(!result.isError);
    assert.match(JSON.parse(result.content[0].text).markdown, /^!\[image.png\]/);
    rejectUpload = true;
    const failure = await client.callTool({ name: 'upload_file', arguments: args });
    assert.equal(failure.isError, true);
    assert.match(failure.content[0].text, /413/);
    assert.equal(uploadCount, 2); // no automatic retry of failed uploads
  } finally {
    await client.close();
    await transport.close();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
