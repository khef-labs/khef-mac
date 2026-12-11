import { querySingle } from '../../src/db/client';
import googleRoutes from '../../src/routes/google';
import { reconcileGoogleComments } from '../../src/services/google-comments';
import { listCommentThreads } from '../../src/services/comment-pages';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as googleService from '../../src/services/google';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;

import projectRoutes from '../../src/routes/projects';
import projectMemoryRoutes from '../../src/routes/project-memories';
import memoryRoutes from '../../src/routes/memories';
import commentRoutes from '../../src/routes/comments';

describe('Comments Integration Tests', () => {
  let app: FastifyInstance;
  let client: Client;
  let projectId: string;
  let memoryId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });
    app.register(projectMemoryRoutes, { prefix: '/api/projects/:projectId/memories' });
    app.register(memoryRoutes, { prefix: '/api/memories' });
    app.register(googleRoutes, { prefix: '/api/google' });
    app.register(commentRoutes, { prefix: '/api/memories/:memoryId/comments' });

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');

    const projRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Comment Test Project' }
    });
    projectId = JSON.parse(projRes.payload).project.id;

    const memRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/memories?compact=false`,
      payload: {
        handle: 'test-memory',
        title: 'Test Memory',
        content: 'The quick brown fox jumps over the lazy dog. The quick brown fox runs fast.',
        type: 'user-note'
      }
    });
    memoryId = JSON.parse(memRes.payload).memory.id;
  });

  describe('Create Comment', () => {
    it('should create an unanchored comment', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'This is a general comment' }
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      expect(body.comment.id).toBeDefined();
      expect(body.comment.entity_type).toBe('memory');
      expect(body.comment.entity_id).toBe(memoryId);
      expect(body.comment.content).toBe('This is a general comment');
      expect(body.comment.anchor_text).toBeNull();
      expect(body.comment.anchor_prefix).toBeNull();
      expect(body.comment.anchor_suffix).toBeNull();
      expect(body.comment.status).toBe('active');
      expect(body.comment.created_at).toBeDefined();
      expect(body.comment.updated_at).toBeDefined();
    });

    it('should create an anchored comment with prefix/suffix', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: {
          content: 'Nice phrase!',
          anchor_text: 'quick brown fox',
          anchor_prefix: 'The ',
          anchor_suffix: ' jumps over'
        }
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      expect(body.comment.anchor_text).toBe('quick brown fox');
      expect(body.comment.anchor_prefix).toBe('The ');
      expect(body.comment.anchor_suffix).toBe(' jumps over');
    });

    it('should cap an over-long anchor_text to the column width (no 22001)', async () => {
      const longAnchor = 'z'.repeat(900);
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'anchored to a long passage', anchor_text: longAnchor }
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      expect(body.comment.anchor_text).toHaveLength(500);
      expect(body.comment.anchor_text).toBe('z'.repeat(500));
    });

    it('should reject empty content', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: '' }
      });
      expect(res.statusCode).toBe(400);
    });

    it('should reject missing content', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: {}
      });
      expect(res.statusCode).toBe(400);
    });

    it('should reject content over 5000 characters', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'x'.repeat(5001) }
      });
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 for non-existent memory', async () => {
      const fakeId = '019c0000-0000-7000-8000-000000000000';
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${fakeId}/comments`,
        payload: { content: 'orphan comment' }
      });
      expect(res.statusCode).toBe(404);
    });

    it('should trim whitespace from content', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: '  trimmed  ' }
      });
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.payload);
      expect(body.comment.content).toBe('trimmed');
    });
  });

  describe('List Comments', () => {
    it('should list comments in chronological order by default', async () => {
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'first' } });
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'second' } });
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'third' } });

      const res = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments` });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.comments).toHaveLength(3);
      expect(body.comments[0].content).toBe('first');
      expect(body.comments[2].content).toBe('third');
    });

    it('should support descending order', async () => {
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'first' } });
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'second' } });

      const res = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments?order=desc` });
      const body = JSON.parse(res.payload);
      expect(body.comments[0].content).toBe('second');
      expect(body.comments[1].content).toBe('first');
    });

    it('should paginate comments', async () => {
      for (let i = 1; i <= 5; i++) {
        await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: `comment ${i}` } });
      }

      const res = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments?limit=2&offset=0` });
      const body = JSON.parse(res.payload);
      expect(body.comments).toHaveLength(2);
      expect(body.pagination.total_count).toBe(5);
      expect(body.pagination.has_more).toBe(true);
      expect(body.pagination.limit).toBe(2);
      expect(body.pagination.offset).toBe(0);

      const res2 = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments?limit=2&offset=4` });
      const body2 = JSON.parse(res2.payload);
      expect(body2.comments).toHaveLength(1);
      expect(body2.pagination.has_more).toBe(false);
    });

    it('should return empty list for memory with no comments', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments` });
      const body = JSON.parse(res.payload);
      expect(body.comments).toHaveLength(0);
      expect(body.pagination.total_count).toBe(0);
    });

    it('should return 404 for non-existent memory', async () => {
      const fakeId = '019c0000-0000-7000-8000-000000000000';
      const res = await app.inject({ method: 'GET', url: `/api/memories/${fakeId}/comments` });
      expect(res.statusCode).toBe(404);
    });

    it('should filter by status', async () => {
      const res1 = await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'active one' } });
      const activeId = JSON.parse(res1.payload).comment.id;

      const res2 = await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'will be orphaned' } });
      const orphanId = JSON.parse(res2.payload).comment.id;

      // Mark one as orphaned
      await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${orphanId}`,
        payload: { status: 'orphaned' }
      });

      const activeRes = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments?status=active` });
      const activeBody = JSON.parse(activeRes.payload);
      expect(activeBody.comments).toHaveLength(1);
      expect(activeBody.comments[0].id).toBe(activeId);

      const orphanRes = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments?status=orphaned` });
      const orphanBody = JSON.parse(orphanRes.payload);
      expect(orphanBody.comments).toHaveLength(1);
      expect(orphanBody.comments[0].id).toBe(orphanId);
    });
  });

  describe('Update Comment', () => {
    it('should update comment content', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'original' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${commentId}`,
        payload: { content: 'updated' }
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.comment.content).toBe('updated');
    });

    it('should update anchor fields', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'anchored', anchor_text: 'old text' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${commentId}`,
        payload: { anchor_text: 'new text', anchor_prefix: 'pre', anchor_suffix: 'suf' }
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.comment.anchor_text).toBe('new text');
      expect(body.comment.anchor_prefix).toBe('pre');
      expect(body.comment.anchor_suffix).toBe('suf');
    });

    it('should cap an over-long anchor_text on update (no 22001)', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'anchored', anchor_text: 'short' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${commentId}`,
        payload: { anchor_text: 'q'.repeat(900) }
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.comment.anchor_text).toHaveLength(500);
      expect(body.comment.anchor_text).toBe('q'.repeat(500));
    });

    it('should update status', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'will resolve' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${commentId}`,
        payload: { status: 'resolved' }
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload).comment.status).toBe('resolved');
    });

    it('should reject invalid status', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'test' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${commentId}`,
        payload: { status: 'invalid' }
      });
      expect(res.statusCode).toBe(400);
    });

    it('should reject empty update', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'test' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${commentId}`,
        payload: {}
      });
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 for non-existent comment', async () => {
      const fakeId = '019c0000-0000-7000-8000-000000000000';
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${fakeId}`,
        payload: { content: 'nope' }
      });
      expect(res.statusCode).toBe(404);
    });

    it('should not update comment scoped to different memory', async () => {
      // Create a second memory
      const mem2Res = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/memories?compact=false`,
        payload: { handle: 'other-memory', title: 'Other Memory', content: 'other content', type: 'user-note' }
      });
      const memory2Id = JSON.parse(mem2Res.payload).memory.id;

      // Create comment on first memory
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'belongs to memory 1' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      // Try to update via second memory's scope
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memory2Id}/comments/${commentId}`,
        payload: { content: 'hijack attempt' }
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('Delete Comment', () => {
    it('should delete a comment', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'to be deleted' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${memoryId}/comments/${commentId}`
      });
      expect(res.statusCode).toBe(204);

      // Verify it's gone
      const listRes = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments` });
      expect(JSON.parse(listRes.payload).comments).toHaveLength(0);
    });

    it('should return 404 for non-existent comment', async () => {
      const fakeId = '019c0000-0000-7000-8000-000000000000';
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${memoryId}/comments/${fakeId}`
      });
      expect(res.statusCode).toBe(404);
    });

    it('should delete resolved comments for a memory', async () => {
      const activeRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'active' }
      });
      const resolvedRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'resolved' }
      });
      const resolvedId = JSON.parse(resolvedRes.payload).comment.id;

      await app.inject({
        method: 'PATCH',
        url: `/api/memories/${memoryId}/comments/${resolvedId}`,
        payload: { status: 'resolved' }
      });

      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${memoryId}/comments?status=resolved`
      });
      expect(delRes.statusCode).toBe(200);
      expect(JSON.parse(delRes.payload).deleted_count).toBe(1);

      const listRes = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments` });
      const listBody = JSON.parse(listRes.payload);
      expect(listBody.comments).toHaveLength(1);
      expect(listBody.comments[0].content).toBe('active');
    });

    it('should delete all comments when confirm=true', async () => {
      await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'comment 1' }
      });
      await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'comment 2' }
      });

      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${memoryId}/comments?confirm=true`
      });
      expect(delRes.statusCode).toBe(200);
      expect(JSON.parse(delRes.payload).deleted_count).toBe(2);

      const listRes = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments` });
      expect(JSON.parse(listRes.payload).comments).toHaveLength(0);
    });

    it('should reject delete without status or confirm', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${memoryId}/comments`
      });
      expect(res.statusCode).toBe(400);
    });

    it('should reject invalid status on bulk delete', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${memoryId}/comments?status=invalid`
      });
      expect(res.statusCode).toBe(400);
    });

    it('should return 404 for non-existent memory on bulk delete', async () => {
      const fakeId = '019c0000-0000-7000-8000-000000000000';
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/memories/${fakeId}/comments?status=resolved`
      });
      expect(res.statusCode).toBe(404);
    });

    it('should cascade delete when memory is deleted', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/memories/${memoryId}/comments`,
        payload: { content: 'will cascade' }
      });
      const commentId = JSON.parse(createRes.payload).comment.id;

      // Delete the memory
      await app.inject({
        method: 'DELETE',
        url: `/api/projects/${projectId}/memories/${memoryId}`
      });

      // Verify comment is gone from DB
      const result = await client.query('SELECT id FROM comments WHERE id = $1', [commentId]);
      expect(result.rows).toHaveLength(0);
    });
  });

  describe('Include comments on memory GET', () => {
    it('should not include comments by default (global)', async () => {
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'a comment' } });

      const res = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}` });
      const body = JSON.parse(res.payload);
      expect(body.memory.comments).toBeUndefined();
    });

    it('should include comments when comments=true (global)', async () => {
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'first' } });
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'second' } });

      const res = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}?comments=true` });
      const body = JSON.parse(res.payload);
      expect(body.memory.comments).toHaveLength(2);
      expect(body.memory.comments[0].content).toBe('first');
      expect(body.memory.comments[1].content).toBe('second');
    });

    it('should not include comments by default (project-scoped)', async () => {
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'a comment' } });

      const res = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/memories/${memoryId}` });
      const body = JSON.parse(res.payload);
      expect(body.memory.comments).toBeUndefined();
    });

    it('should include comments when comments=true (project-scoped)', async () => {
      await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/comments`, payload: { content: 'anchored', anchor_text: 'quick brown fox' } });

      const res = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/memories/${memoryId}?comments=true` });
      const body = JSON.parse(res.payload);
      expect(body.memory.comments).toHaveLength(1);
      expect(body.memory.comments[0].anchor_text).toBe('quick brown fox');
    });
  });
  describe('Complete comment histories', () => {
    it('pages more than 100 parents and large threads independently with stable cursors', async () => {
      const parents = await client.query(`INSERT INTO comments(entity_type,entity_id,content,created_at)
        SELECT 'memory',$1,'parent ' || n,'2026-01-01'::timestamptz FROM generate_series(1,105) n RETURNING id`, [memoryId]);
      const parent = parents.rows.map(row => row.id).sort()[0];
      await client.query(`INSERT INTO comments(entity_type,entity_id,content,parent_comment_id)
        SELECT 'memory',$1,'reply ' || n,$2 FROM generate_series(1,47) n`, [memoryId, parent]);
      let page = await listCommentThreads('memory', memoryId, {});
      expect(page.total_count).toBe(105);
      expect(page.comments.filter(row => !row.parent_comment_id)).toHaveLength(20);
      expect(page.comments.filter(row => row.parent_comment_id)).toHaveLength(20);
      const ids = page.comments.filter(row => !row.parent_comment_id).map(row => row.id);
      while (page.next_cursor) {
        page = await listCommentThreads('memory', memoryId, { after: page.next_cursor });
        ids.push(...page.comments.filter(row => !row.parent_comment_id).map(row => row.id));
      }
      expect(new Set(ids).size).toBe(105);
      let replyPage = await listCommentThreads('memory', memoryId, { parent_id: parent });
      const replyIds = replyPage.comments.map(row => row.id);
      while (replyPage.next_cursor) {
        replyPage = await listCommentThreads('memory', memoryId, { parent_id: parent, after: replyPage.next_cursor });
        replyIds.push(...replyPage.comments.map(row => row.id));
      }
      expect(new Set(replyIds).size).toBe(47);
      const linked = await listCommentThreads('memory', memoryId, { target_id: replyIds[46] });
      expect(linked.comments.some(row => row.id === parent)).toBe(true);
      expect(linked.comments.some(row => row.id === replyIds[46])).toBe(true);
      // The legacy row API still has its original default page size.
      const legacy = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments` });
      expect(legacy.json().comments).toHaveLength(20);
      const routed = await app.inject({ method: 'GET', url: `/api/memories/${memoryId}/comments?view=threads` });
      expect(routed.json().total_count).toBe(105);
    });

    it('keeps resolved parents with active replies reachable and separates entity types', async () => {
      const parent = await client.query(`INSERT INTO comments(entity_type,entity_id,content,status)
        VALUES ('memory',$1,'resolved parent','resolved') RETURNING id`, [memoryId]);
      await client.query(`INSERT INTO comments(entity_type,entity_id,content,parent_comment_id)
        VALUES ('memory',$1,'active reply',$2)`, [memoryId, parent.rows[0].id]);
      await client.query(`INSERT INTO comments(entity_type,entity_id,content) VALUES ('plan',$1,'plan parent')`, [memoryId]);
      const memory = await listCommentThreads('memory', memoryId, {});
      expect(memory.comments.map(row => row.content)).toEqual(['resolved parent', 'active reply']);
      expect(memory.resolved_threads).toBe(1);
      const plan = await listCommentThreads('plan', memoryId, {});
      expect(plan.comments.map(row => row.content)).toEqual(['plan parent']);
    });

    it('adopts legacy parents without changing IDs or deleting local replies, then syncs remote changes', async () => {
      const remote = { id: 'remote-parent', author: 'Remote Author', createdTime: '', content: 'remote text', quotedText: 'quick', resolved: false,
        replies: [{ id: 'reply', author: 'Responder', createdTime: '', content: 'remote reply' }] };
      const legacy = await client.query(`INSERT INTO comments(entity_type,entity_id,content,author)
        VALUES ('memory',$1,'remote text','Remote Author') RETURNING id`, [memoryId]);
      const id = legacy.rows[0].id;
      await client.query(`INSERT INTO comments(entity_type,entity_id,content,parent_comment_id) VALUES ('memory',$1,'local reply',$2)`, [memoryId,id]);
      const sync = async (rows: any[]) => {
        await client.query('BEGIN');
        try { await reconcileGoogleComments(client as any,memoryId,'doc','quick is unique',rows); await client.query('COMMIT'); }
        catch (error) { await client.query('ROLLBACK'); throw error; }
      };
      await sync([remote]);
      await sync([remote]);
      const mappings = await client.query('SELECT comment_id FROM google_comment_sources WHERE memory_id=$1', [memoryId]);
      expect(mappings.rows).toHaveLength(2);
      expect(mappings.rows.some(row => row.comment_id === id)).toBe(true);
      await sync([{ ...remote, content: 'changed remote text', resolved: true }]);
      expect((await client.query('SELECT content,status FROM comments WHERE id=$1',[id])).rows[0]).toEqual({content:'changed remote text',status:'resolved'});
      await client.query("UPDATE comments SET content='local edit' WHERE id=$1",[id]);
      await sync([{ ...remote, content: 'another remote edit', resolved: false }]);
      expect((await client.query('SELECT content,status FROM comments WHERE id=$1',[id])).rows[0]).toEqual({content:'local edit',status:'active'});
      await sync([]);
      expect((await client.query('SELECT content FROM comments WHERE parent_comment_id=$1',[id])).rows.map(row => row.content)).toContain('local reply');
      await expect(sync([{ ...remote, content: 'x'.repeat(5001) }])).rejects.toThrow('5000');
      expect((await client.query('SELECT content FROM comments WHERE id=$1',[id])).rows[0].content).toBe('local edit');
    });
  });

  describe('Google sync safety', () => {
    const remote = { id: 'parent', author: 'A'.repeat(80), createdTime: '', content: 'original', quotedText: 'unique', resolved: false, replies: [] };
    async function transaction(rows: any[], content = 'a unique phrase', matches: Record<string,string> = {}, preferRemoteStatus = false) {
      await client.query('BEGIN');
      try { await reconcileGoogleComments(client as any, memoryId, 'doc', content, rows, matches, preferRemoteStatus); await client.query('COMMIT'); }
      catch (error) { await client.query('ROLLBACK'); throw error; }
    }
    it('initializes a resolved legacy parent during adoption and still honors later local status changes', async () => {
      const legacy = await client.query(`INSERT INTO comments(entity_type,entity_id,author,content,status)
        VALUES ('memory',$1,$2,'original','active') RETURNING id`, [memoryId, remote.author.slice(0,50)]);
      const id = legacy.rows[0].id;
      await transaction([{ ...remote, resolved: true }]);
      expect((await client.query('SELECT status FROM comments WHERE id=$1',[id])).rows[0].status).toBe('resolved');
      await client.query("UPDATE comments SET status='active' WHERE id=$1",[id]);
      await transaction([{ ...remote, resolved: true }]);
      expect((await client.query('SELECT status FROM comments WHERE id=$1',[id])).rows[0].status).toBe('active');
    });
    it('can explicitly repair an already-poisoned status baseline without overwriting local content', async () => {
      await transaction([{ ...remote, resolved: true }]);
      const id = (await client.query('SELECT id FROM comments WHERE entity_id=$1',[memoryId])).rows[0].id;
      // This is indistinguishable from a local reopen, so ordinary sync must preserve it.
      await client.query("UPDATE comments SET status='active',content='local content' WHERE id=$1",[id]);
      await transaction([{ ...remote, resolved: true }]);
      expect((await client.query('SELECT status FROM comments WHERE id=$1',[id])).rows[0].status).toBe('active');
      await client.query(`INSERT INTO memory_metadata(memory_id,metadata_id,value)
        SELECT $1,id,CASE field WHEN 'external-source-type' THEN 'google-doc' WHEN 'external-source-id' THEN 'doc' ELSE 'https://docs.google.com/document/d/doc/edit' END
        FROM metadata WHERE entity_type='memory' AND field IN ('external-source-type','external-source-id','external-source-url')`, [memoryId]);
      vi.spyOn(googleService, 'checkGoogleStatus').mockResolvedValue({ available: true });
      vi.spyOn(googleService, 'fetchGoogleDoc').mockResolvedValue({ id: 'doc', title: 'Remote title', content: 'a unique phrase', url: 'https://example.com' });
      vi.spyOn(googleService, 'fetchDocComments').mockResolvedValue([{ ...remote, resolved: true }]);
      vi.spyOn(googleService, 'localizeDocImages').mockResolvedValue('a unique phrase');
      const invalid = await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/sync-external`, payload: { prefer_remote_status: 'true' } });
      expect(invalid.statusCode).toBe(400);
      const repair = await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/sync-external`, payload: { prefer_remote_status: true } });
      expect(repair.statusCode, repair.payload).toBe(200);
      expect((await client.query('SELECT status,content FROM comments WHERE id=$1',[id])).rows[0]).toEqual({status:'resolved',content:'local content'});
    });
    it('requires review for ambiguous legacy imports and accepts an explicit mapping without duplication', async () => {
      const ids = await client.query(`INSERT INTO comments(entity_type,entity_id,author,content)
        VALUES ('memory',$1,$2,'original'),('memory',$1,$2,'original') RETURNING id`,[memoryId, remote.author.slice(0,50)]);
      await expect(transaction([remote])).rejects.toThrow('Ambiguous');
      expect((await client.query('SELECT * FROM google_comment_sources')).rows).toHaveLength(0);
      await transaction([remote], 'a unique phrase', { 'comment/parent': ids.rows[1].id });
      expect((await client.query('SELECT comment_id FROM google_comment_sources')).rows[0].comment_id).toBe(ids.rows[1].id);
      expect((await client.query('SELECT * FROM comments WHERE entity_id=$1',[memoryId])).rows).toHaveLength(2);
    });
    it('keeps resolution separate from ambiguous anchors and revalidates changing quotes', async () => {
      await transaction([remote]);
      await transaction([{ ...remote, resolved: true }], 'unique appears twice: unique');
      let stored = (await client.query('SELECT status,anchor_valid,anchor_text FROM comments WHERE entity_id=$1',[memoryId])).rows[0];
      expect(stored).toEqual({ status: 'resolved', anchor_valid: false, anchor_text: 'unique' });
      await transaction([{ ...remote, resolved: false }], 'unique is here');
      stored = (await client.query('SELECT status,anchor_valid FROM comments WHERE entity_id=$1',[memoryId])).rows[0];
      expect(stored).toEqual({ status: 'active', anchor_valid: true });
    });
    it('does not highlight a long quote whose suffix no longer matches', async () => {
      const quote = 'a'.repeat(500) + 'missing suffix';
      await transaction([{ ...remote, quotedText: quote }], 'a'.repeat(500) + 'changed suffix');
      expect((await client.query('SELECT anchor_valid FROM comments WHERE entity_id=$1',[memoryId])).rows[0].anchor_valid).toBe(false);
    });
    it('rolls back earlier rows when a later remote reply is oversized', async () => {
      await expect(transaction([{ ...remote, replies: [{ id: 'huge', author: 'Other', createdTime: '', content: 'x'.repeat(5001) }] }])).rejects.toThrow('5000');
      expect((await client.query('SELECT * FROM comments WHERE entity_id=$1',[memoryId])).rows).toHaveLength(0);
      expect((await client.query('SELECT * FROM google_comment_sources')).rows).toHaveLength(0);
    });
    it('imports every fetched comment and rolls back the memory if reconciliation fails', async () => {
      vi.spyOn(googleService, 'checkGoogleStatus').mockResolvedValue({ available: true });
      vi.spyOn(googleService, 'fetchGoogleDoc').mockResolvedValue({ id: 'doc', title: 'Imported history', content: 'unique quote', url: 'https://example.com' });
      vi.spyOn(googleService, 'localizeDocImages').mockResolvedValue('unique quote');
      const comments = vi.spyOn(googleService, 'fetchDocComments').mockResolvedValue(
        Array.from({ length: 27 }, (_, index) => ({ ...remote, id: String(index), content: `Remote ${index}` })));
      const imported = await app.inject({ method: 'POST', url: '/api/google/docs/abcdefghijklmnopqrstuvwxyz123456/import', payload: { doc_id: 'doc', project_id: projectId, handle: 'complete-google-history' } });
      expect(imported.statusCode, imported.payload).toBe(200);
      const stored = await client.query('SELECT COUNT(*) AS count FROM google_comment_sources');
      expect(Number(stored.rows[0].count)).toBe(27);
      comments.mockResolvedValue([{ ...remote, replies: [{ id: 'huge', author: 'Other', content: 'x'.repeat(5001), createdTime: '' }] }]);
      const failed = await app.inject({ method: 'POST', url: '/api/google/docs/abcdefghijklmnopqrstuvwxyz123456/import', payload: { doc_id: 'doc', project_id: projectId, handle: 'failed-google-history' } });
      expect(failed.statusCode).toBe(422);
      expect((await client.query("SELECT id FROM memories WHERE handle='failed-google-history'")).rows).toHaveLength(0);
    });
    it('leaves pool capacity for helpers when distinct memories sync together', async () => {
      const ids = [memoryId];
      for (let index = 0; index < 3; index++) {
        const result = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/memories?compact=false`, payload: { handle: `concurrent-${index}`, title: `Concurrent ${index}`, content: 'before', type: 'user-note' } });
        ids.push(result.json().memory.id);
      }
      for (const id of ids) await client.query(`INSERT INTO memory_metadata(memory_id,metadata_id,value)
        SELECT $1,id,CASE field WHEN 'external-source-type' THEN 'google-doc' WHEN 'external-source-id' THEN 'doc' ELSE 'https://docs.google.com/document/d/doc/edit' END
        FROM metadata WHERE entity_type='memory' AND field IN ('external-source-type','external-source-id','external-source-url')`, [id]);
      vi.spyOn(googleService, 'checkGoogleStatus').mockResolvedValue({ available: true });
      let unblock!: () => void;
      let allStarted!: () => void;
      let started = 0;
      const entered = new Promise<void>(resolve => { allStarted = resolve; });
      const gate = new Promise<void>(resolve => { unblock = resolve; });
      vi.spyOn(googleService, 'fetchGoogleDoc').mockImplementation(async () => {
        if (++started === 4) allStarted();
        await gate; return { id: 'doc', title: 'Remote', content: 'remote', url: 'https://example.com' };
      });
      vi.spyOn(googleService, 'fetchDocComments').mockResolvedValue([]);
      const localization = vi.spyOn(googleService, 'localizeDocImages').mockImplementation(async () => {
        expect((await querySingle<{ value: number }>('SELECT 1 AS value'))?.value).toBe(1);
        return 'remote';
      });
      const requests = ids.map(id => app.inject({ method: 'POST', url: `/api/memories/${id}/sync-external`, payload: {} }).then(result => result));
      await entered;
      try {
        const rejected = await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/sync-external`, payload: {} });
        expect(rejected.statusCode).toBe(429);
      } finally { unblock(); }
      expect((await Promise.all(requests)).every(result => result.statusCode === 200)).toBe(true);
      expect(localization).toHaveBeenCalledTimes(4);
    });
    it('rejects overlapping syncs before fetching and preserves content on fetch failure', async () => {
      await client.query(`INSERT INTO memory_metadata(memory_id,metadata_id,value)
        SELECT $1,id,CASE field WHEN 'external-source-type' THEN 'google-doc' WHEN 'external-source-id' THEN 'doc' ELSE 'https://docs.google.com/document/d/doc/edit' END
        FROM metadata WHERE entity_type='memory' AND field IN ('external-source-type','external-source-id','external-source-url')`, [memoryId]);
      vi.spyOn(googleService, 'checkGoogleStatus').mockResolvedValue({ available: true });
      let unblock!: () => void;
      let started!: () => void;
      const entered = new Promise<void>(resolve => { started = resolve; });
      const gate = new Promise<void>(resolve => { unblock = resolve; });
      const fetch = vi.spyOn(googleService, 'fetchGoogleDoc').mockImplementation(async () => {
        started(); await gate; return { id: 'doc', title: 'Remote title', content: 'remote document', url: 'https://example.com' };
      });
      vi.spyOn(googleService, 'fetchDocComments').mockResolvedValue([]);
      vi.spyOn(googleService, 'localizeDocImages').mockResolvedValue('remote document');
      const first = app.inject({ method: 'POST', url: `/api/memories/${memoryId}/sync-external`, payload: {} }).then(result => result);
      await entered;
      try {
        const others = await Promise.all(Array.from({length: 22}, () => app.inject({ method: 'POST', url: `/api/memories/${memoryId}/sync-external`, payload: {} })));
        expect(others.every(result => [409,429].includes(result.statusCode))).toBe(true);
      } finally { unblock(); }
      expect((await first).statusCode).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      vi.mocked(googleService.fetchDocComments).mockRejectedValue(new Error('Failed to fetch comments: later page'));
      const failed = await app.inject({ method: 'POST', url: `/api/memories/${memoryId}/sync-external`, payload: {} });
      expect(failed.statusCode).toBe(502);
      expect((await client.query('SELECT content FROM memories WHERE id=$1',[memoryId])).rows[0].content).toBe('remote document');
    });
  });

});
