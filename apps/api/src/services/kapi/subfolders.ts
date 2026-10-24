import { query, querySingle } from '../../db/client';
import { KapiError } from './folders';

export interface KapiSubfolder {
  id: string;
  folder_id: string;
  parent_id: string | null;
  name: string;
  order_index: number;
  created_at: string;
  updated_at: string;
}

export async function listSubfolders(folderId: string): Promise<KapiSubfolder[]> {
  return query<KapiSubfolder>(
    `SELECT * FROM kapi.subfolders WHERE folder_id = $1
     ORDER BY order_index, LOWER(name), name, id`,
    [folderId]
  );
}

export async function getSubfolderById(id: string): Promise<KapiSubfolder | null> {
  return querySingle<KapiSubfolder>('SELECT * FROM kapi.subfolders WHERE id = $1', [id]);
}

export async function createSubfolder(folderId: string, name: string): Promise<KapiSubfolder> {
  const trimmed = name?.trim();
  if (!trimmed) throw new KapiError(400, 'Section name is required');
  if (trimmed.length > 200) throw new KapiError(400, 'Section name is too long');
  const row = await querySingle<KapiSubfolder>(
    `INSERT INTO kapi.subfolders (folder_id, name, order_index)
     VALUES ($1, $2, COALESCE((SELECT MAX(order_index) + 1 FROM kapi.subfolders WHERE folder_id = $1 AND parent_id IS NULL), 0))
     RETURNING *`,
    [folderId, trimmed]
  );
  if (!row) throw new KapiError(500, 'Failed to create section');
  return row;
}

export async function renameSubfolder(id: string, name: string): Promise<KapiSubfolder> {
  const trimmed = name?.trim();
  if (!trimmed) throw new KapiError(400, 'Section name is required');
  if (trimmed.length > 200) throw new KapiError(400, 'Section name is too long');
  const row = await querySingle<KapiSubfolder>(
    'UPDATE kapi.subfolders SET name = $2 WHERE id = $1 RETURNING *',
    [id, trimmed]
  );
  if (!row) throw new KapiError(404, 'Section not found');
  return row;
}

export async function deleteSubfolder(id: string): Promise<void> {
  const rows = await query<{ id: string }>('DELETE FROM kapi.subfolders WHERE id = $1 RETURNING id', [id]);
  if (rows.length === 0) throw new KapiError(404, 'Section not found');
}

export async function assertSubfolderInFolder(subfolderId: string, folderId: string): Promise<void> {
  const section = await getSubfolderById(subfolderId);
  if (!section || section.folder_id !== folderId) {
    throw new KapiError(400, 'Section does not belong to this folder');
  }
}
