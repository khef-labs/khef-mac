import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { resolve } from 'path';
import { PoolClient } from 'pg';
import { getClient } from '../db/client';
import { parseFrontmatter } from './assistant-commands';

const hash = (content: string) => createHash('sha256').update(content).digest('hex');
const expandPath = (value: string) => resolve(value.replace(/^~(?=\/)/, homedir()));

export class AssistantPromptSyncConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantPromptSyncConflict';
  }
}

/** Reconcile existing catalog copies, without importing unrelated local files. */
export async function syncAssistantPromptCopies(
  assistantHandle: string,
  installedFiles: string[],
  suppliedClient?: PoolClient,
): Promise<Array<{ id: string; action: 'updated' | 'unchanged' }>> {
  const files = new Set(installedFiles.map(expandPath));
  if (files.size === 0) return [];
  const client = suppliedClient ?? await getClient();
  const results: Array<{ id: string; action: 'updated' | 'unchanged' }> = [];
  try {
    const links = await client.query<{ prompt_id: string; assistant_id: string; source_path: string }>(
      `SELECT ap.prompt_id, ap.assistant_id, ap.source_path
         FROM assistant_prompts ap JOIN assistants a ON a.id = ap.assistant_id
        WHERE a.handle = $1 AND ap.source_path IS NOT NULL
        ORDER BY ap.prompt_id`, [assistantHandle],
    );
    for (const link of links.rows) {
      if (!files.has(expandPath(link.source_path))) continue;
      await client.query('BEGIN');
      try {
        // Lock before reading the prior content and assigning its snapshot number.
        const current = await client.query<{
          id: string; content: string; title: string; description: string | null;
        }>(`SELECT id, content, title, description FROM prompts WHERE id = $1 FOR UPDATE`, [link.prompt_id]);
        if (current.rows.length === 0) {
          await client.query('COMMIT');
          continue;
        }
        const prior = current.rows[0];
        // Always lock the parent first, then its links, to avoid deadlocks between
        // two assistants reconciling the same shared prompt.
        const owners = await client.query<{ assistant_id: string; source_path: string | null }>(
          `SELECT assistant_id, source_path FROM assistant_prompts
            WHERE prompt_id = $1 ORDER BY assistant_id FOR UPDATE`, [prior.id],
        );
        if (!owners.rows.some(owner => owner.assistant_id === link.assistant_id && owner.source_path === link.source_path)) {
          await client.query('COMMIT');
          continue;
        }
        // Read only after obtaining the lock: an older waiter must not restore
        // content read before a newer sync committed.
        const raw = readFileSync(expandPath(link.source_path), 'utf8');
        const { frontmatter, body } = parseFrontmatter(raw);
        const title = frontmatter.name || prior.title;
        const description = frontmatter.description || null;
        for (const owner of owners.rows) {
          if (owner.assistant_id === link.assistant_id) continue;
          if (!owner.source_path) {
            throw new AssistantPromptSyncConflict(`Prompt ${prior.id} is shared with an unlinked assistant; select a canonical source or separate the prompt copies before syncing.`);
          }
          const other = parseFrontmatter(readFileSync(expandPath(owner.source_path), 'utf8'));
          if (other.body !== body || (other.frontmatter.name || prior.title) !== title ||
              (other.frontmatter.description || null) !== description) {
            throw new AssistantPromptSyncConflict(`Prompt ${prior.id} has divergent linked files: ${link.source_path} and ${owner.source_path}. Run npm run commands:sync from the repository root to install both assistants before reconciling. If the files still differ, separate their catalog entries before retrying.`);
          }
        }
        const changed = prior.content !== body || prior.title !== title || prior.description !== description;
        if (prior.content !== body) {
          await client.query(
            `INSERT INTO prompt_snapshots (prompt_id, snapshot_number, content, content_hash, source)
             SELECT $1, COALESCE(MAX(snapshot_number), 0) + 1, $2, $3, 'pre-sync'
               FROM prompt_snapshots WHERE prompt_id = $1`,
            [prior.id, prior.content, hash(prior.content)],
          );
        }
        if (changed) {
          await client.query(
            `UPDATE prompts SET content = $2, title = $3, description = $4, updated_at = NOW()
              WHERE id = $1`, [prior.id, body, title, description],
          );
        }
        await client.query(
          `UPDATE assistant_prompts SET file_hash = $3, updated_at = NOW()
            WHERE prompt_id = $1 AND assistant_id = $2 AND file_hash IS DISTINCT FROM $3`,
          [prior.id, link.assistant_id, hash(raw)],
        );
        await client.query('COMMIT');
        results.push({ id: prior.id, action: changed ? 'updated' : 'unchanged' });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return results;
  } finally {
    if (!suppliedClient) client.release();
  }
}
