import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { KhefClient } from '../clients/khef-client.js';

const mimeTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.csv': 'text/csv', '.txt': 'text/plain',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export const tools: Tool[] = [{
  name: 'upload_file',
  description: 'Upload a local image, screenshot, photo, attachment or other file from disk to Khef project file storage. Returns a Khef-hosted URL and ready-to-paste Markdown for embedding the image or linking the attachment in a memory. Use this for image/file uploads instead of create_memory_from_file, which reads text. Supports PNG, JPEG, GIF, WebP, PDF, text/CSV, Office, audio and video; convert HEIC to PNG first. Reads a path on the machine running the MCP server. Uploads only; use update_memory or update_memory_section to insert the returned Markdown.',
  inputSchema: {
    type: 'object',
    properties: {
      project_id: { type: 'string', description: 'Destination project handle, name or UUID (for example khef).' },
      file_path: { type: 'string', description: 'Absolute local path to the image, screenshot or attachment to upload.' },
      mime_type: { type: 'string', description: 'Optional supported MIME type for extensionless files; otherwise inferred from the filename.' },
    },
    required: ['project_id', 'file_path'],
  },
}];

export async function handleTool(name: string, args: Record<string, unknown>, client: KhefClient, _dbClient?: unknown) {
  if (name !== 'upload_file') return null;
  if (typeof args.project_id !== 'string' || !args.project_id.trim()) throw new Error('project_id is required');
  if (typeof args.file_path !== 'string' || !path.isAbsolute(args.file_path)) throw new Error('file_path must be an absolute local file path');
  const filePath = args.file_path;
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('file_path must identify a regular file');
  if (!info.size) throw new Error('Cannot upload an empty file');
  if (info.size > 500 * 1024 * 1024) throw new Error('File exceeds the API hard limit of 500MB; the configured project upload limit may be lower');
  const mime = args.mime_type === undefined ? mimeTypes[path.extname(filePath).toLowerCase()] : args.mime_type;
  if (typeof mime !== 'string' || !Object.values(mimeTypes).includes(mime)) {
    throw new Error('Unsupported file type. Images must be PNG, JPEG, GIF or WebP; convert HEIC to PNG before uploading. For extensionless files provide a supported mime_type.');
  }
  const filename = path.basename(filePath);
  const file = await openAsBlob(filePath, { type: mime });
  const uploaded = await client.uploadFile(args.project_id, file, filename);
  const label = filename.replace(/[\\\[\]\r\n]/g, ' ').trim();
  const markdown = `${mime.startsWith('image/') ? '!' : ''}[${label}](<${uploaded.url}>)`;
  return { content: [{ type: 'text' as const, text: JSON.stringify({ ...uploaded, markdown }, null, 2) }] };
}
