import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { setupTestDb, cleanupTestDb, TEST_DATABASE_URL } from '../setup';

// Set env before importing routes so db client uses correct URL
process.env.DATABASE_URL = TEST_DATABASE_URL;

import projectRoutes from '../../src/routes/projects';

describe('Project Integration Tests', () => {
  let app: FastifyInstance;
  let client: Client;

  beforeAll(async () => {
    app = Fastify();
    app.register(projectRoutes, { prefix: '/api/projects' });

    client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
    await app.close();
  });

  beforeEach(async () => {
    await client.query('TRUNCATE projects CASCADE');
    await client.query('DELETE FROM vector_delete_queue');
  });

  describe('Delete Project', () => {
    it('queues every deleted memory for vector cleanup before cascading', async () => {
      const projectRes = await app.inject({
        method: 'POST', url: '/api/projects', payload: { name: 'Delete With Memories' }
      });
      const projectId = JSON.parse(projectRes.payload).project.id as string;
      const typeRes = await client.query('SELECT id FROM memory_types WHERE name = $1', ['decision']);
      const statusRes = await client.query(
        'SELECT id FROM memory_type_statuses WHERE memory_type_id = $1 AND status_value = $2',
        [typeRes.rows[0].id, 'proposed']
      );
      const memories = await client.query(
        `INSERT INTO memories (project_id, content, memory_type_id, status_id, status_updated_at, handle, title)
         VALUES ($1, 'First', $2, $3, NOW(), 'delete-first', 'First'),
                ($1, 'Second', $2, $3, NOW(), 'delete-second', 'Second')
         RETURNING id`,
        [projectId, typeRes.rows[0].id, statusRes.rows[0].id]
      );

      const response = await app.inject({ method: 'DELETE', url: `/api/projects/${projectId}` });
      expect(response.statusCode).toBe(204);
      const remaining = await client.query('SELECT id FROM memories WHERE project_id = $1', [projectId]);
      expect(remaining.rows).toHaveLength(0);
      const queued = await client.query(
        'SELECT memory_id FROM vector_delete_queue WHERE memory_id = ANY($1::uuid[]) ORDER BY memory_id',
        [memories.rows.map((row) => row.id)]
      );
      expect(queued.rows.map((row) => row.memory_id)).toEqual(
        memories.rows.map((row) => row.id).sort()
      );
    });
  });

  describe('List Projects', () => {
    it('should list all projects', async () => {
      // Create test projects
      await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Project A', description: 'First project' }
      });

      await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Project B', description: 'Second project' }
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/projects'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.projects).toHaveLength(2);
    });

    it('should filter projects by name', async () => {
      // Create test projects
      await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'khef', description: 'Main project' }
      });

      await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'other-project', description: 'Other project' }
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/projects?name=khef'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.projects).toHaveLength(1);
      expect(body.projects[0].name).toBe('khef');
    });

    it('should return empty array when name filter matches no projects', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'existing-project' }
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/projects?name=nonexistent'
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.projects).toHaveLength(0);
    });
  });

  describe('Get Project by ID', () => {
    it('should get a project by id', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Test Project', description: 'A test' }
      });

      const projectId = JSON.parse(createRes.payload).project.id;

      const response = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.project.name).toBe('Test Project');
    });

    it('should return 404 for nonexistent project', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/projects/00000000-0000-0000-0000-000000000000'
      });

      expect(response.statusCode).toBe(404);
    });

    it('should find project by handle via query param', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'My Test Project', description: 'A test' }
      });

      const project = JSON.parse(createRes.payload).project;
      expect(project.handle).toBe('my-test-project');

      const res = await app.inject({
        method: 'GET',
        url: '/api/projects?handle=MY-TEST-PROJECT'
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.projects).toHaveLength(1);
      expect(body.projects[0].id).toBe(project.id);
    });

    it('should return 400 when path id is not a UUID', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/projects/khef' });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('Filter by Name Case-Insensitive', () => {
    it('should filter projects by name case-insensitively', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Khef Project', description: 'Main project' }
      });

      // Test uppercase search
      const upperRes = await app.inject({
        method: 'GET',
        url: '/api/projects?name=KHEF PROJECT'
      });
      expect(upperRes.statusCode).toBe(200);
      const upperBody = JSON.parse(upperRes.payload);
      expect(upperBody.projects).toHaveLength(1);
      expect(upperBody.projects[0].name).toBe('Khef Project');

      // Test lowercase search
      const lowerRes = await app.inject({
        method: 'GET',
        url: '/api/projects?name=khef project'
      });
      expect(lowerRes.statusCode).toBe(200);
      const lowerBody = JSON.parse(lowerRes.payload);
      expect(lowerBody.projects).toHaveLength(1);
      expect(lowerBody.projects[0].name).toBe('Khef Project');
    });

    it('should support partial q search across handle/name/display_name', async () => {
      await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Khef Core' } });
      await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Other Project' } });

      const res = await app.inject({ method: 'GET', url: '/api/projects?q=khef' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.payload);
      expect(body.projects.length).toBe(1);
      expect(body.projects[0].handle).toBe('khef-core');
    });
  });

  describe('Update Project Handle', () => {
    async function createProject(name: string, handle: string) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name, handle }
      });
      return JSON.parse(res.payload).project;
    }

    it('should update a project handle', async () => {
      const project = await createProject('Rename Me', 'rename-me');

      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        payload: { handle: 'renamed' }
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.project.handle).toBe('renamed');

      const rows = await client.query('SELECT handle FROM projects WHERE id = $1', [project.id]);
      expect(rows.rows[0].handle).toBe('renamed');
    });

    it('should update handle alongside other fields', async () => {
      const project = await createProject('Combo', 'combo');

      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        payload: { handle: 'combo-two', display_name: 'Combo Two' }
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.project.handle).toBe('combo-two');
      expect(body.project.display_name).toBe('Combo Two');
    });

    it('should reject an invalid handle format', async () => {
      const project = await createProject('Bad Handle', 'bad-handle');

      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        payload: { handle: 'Not A Handle' }
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.payload).error).toContain('Invalid handle format');
    });

    it('should reject a handle already taken by another project', async () => {
      await createProject('First', 'first-project');
      const second = await createProject('Second', 'second-project');

      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${second.id}`,
        payload: { handle: 'first-project' }
      });

      expect(response.statusCode).toBe(409);
    });

    it('should allow patching a project with its own unchanged handle', async () => {
      const project = await createProject('Same', 'same-handle');

      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        payload: { handle: 'same-handle', description: 'updated' }
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.project.handle).toBe('same-handle');
      expect(body.project.description).toBe('updated');
    });

    it('should refuse to rename the reserved user project', async () => {
      const project = await createProject('User', 'user');

      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        payload: { handle: 'not-user' }
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.payload).error).toContain('reserved');
    });

    it('should return 404 when renaming a nonexistent project', async () => {
      const response = await app.inject({
        method: 'PATCH',
        url: '/api/projects/00000000-0000-0000-0000-000000000000',
        payload: { handle: 'ghost' }
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('Project Memory Types', () => {
    it('should list memory types with usage counts for a project', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Memory Types Project' }
      });
      const projectId = JSON.parse(createRes.payload).project.id as string;

      const typeRes = await client.query('SELECT id FROM memory_types WHERE name = $1', ['decision']);
      const memoryTypeId = typeRes.rows[0].id as string;
      const statusRes = await client.query(
        'SELECT id FROM memory_type_statuses WHERE memory_type_id = $1 AND status_value = $2',
        [memoryTypeId, 'proposed']
      );
      const statusId = statusRes.rows[0].id as string;

      await client.query(
        `INSERT INTO memories (project_id, content, memory_type_id, status_id, status_updated_at, handle, title)
         VALUES ($1, $2, $3, $4, NOW(), $5, $6)`,
        [projectId, 'Decision content', memoryTypeId, statusId, 'mem-1', 'Test decision']
      );

      const response = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/memory-types`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.project_id).toBe(projectId);
      const decisionType = body.memory_types.find((t: any) => t.type === 'decision');
      expect(decisionType).toBeDefined();
      expect(decisionType.usage_count).toBe(1);
      expect(decisionType.statuses.length).toBeGreaterThan(0);
    });

    it('should list status usage counts for a project memory type', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Status Usage Project' }
      });
      const project = JSON.parse(createRes.payload).project as { id: string; handle: string };

      const typeRes = await client.query('SELECT id FROM memory_types WHERE name = $1', ['decision']);
      const memoryTypeId = typeRes.rows[0].id as string;
      const statusRes = await client.query(
        'SELECT id, status_value FROM memory_type_statuses WHERE memory_type_id = $1',
        [memoryTypeId]
      );
      const statusIds = statusRes.rows.reduce<Record<string, string>>((acc, row) => {
        acc[row.status_value] = row.id;
        return acc;
      }, {});

      await client.query(
        `INSERT INTO memories (project_id, content, memory_type_id, status_id, status_updated_at, handle, title)
         VALUES ($1, $2, $3, $4, NOW(), $5, $6)`,
        [project.id, 'Decision content 1', memoryTypeId, statusIds.proposed, 'mem-1', 'Test decision 1']
      );
      await client.query(
        `INSERT INTO memories (project_id, content, memory_type_id, status_id, status_updated_at, handle, title)
         VALUES ($1, $2, $3, $4, NOW(), $5, $6)`,
        [project.id, 'Decision content 2', memoryTypeId, statusIds.accepted, 'mem-2', 'Test decision 2']
      );

      const response = await app.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/memory-types/decision/statuses`
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.payload);
      expect(body.project_id).toBe(project.id);
      expect(body.project_handle).toBe(project.handle);
      expect(body.type).toBe('decision');

      const proposed = body.statuses.find((s: any) => s.value === 'proposed');
      const accepted = body.statuses.find((s: any) => s.value === 'accepted');
      expect(proposed).toBeDefined();
      expect(accepted).toBeDefined();
      expect(proposed.usage_count).toBe(1);
      expect(accepted.usage_count).toBe(1);
    });

    it('should return 404 for unknown memory type in project', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Unknown Type Project' }
      });
      const projectId = JSON.parse(createRes.payload).project.id as string;

      const response = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/memory-types/unknown/statuses`
      });

      expect(response.statusCode).toBe(404);
    });

    it('should return 404 for unknown project', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/projects/non-existent-project/memory-types'
      });

      expect(response.statusCode).toBe(404);
    });
  });
});
