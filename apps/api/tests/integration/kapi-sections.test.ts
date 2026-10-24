import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { TEST_DATABASE_URL } from '../setup';

process.env.DATABASE_URL = TEST_DATABASE_URL;
import kapiRoutes from '../../src/routes/kapi';

describe('Kapi sections', () => {
  let app: FastifyInstance;
  let collectionId: string;
  let folderId: string;
  let otherFolderId: string;

  beforeAll(async () => {
    app = Fastify();
    app.register(kapiRoutes, { prefix: '/api/kapi' });
    await app.ready();
    const collection = await app.inject({ method: 'POST', url: '/api/kapi/collections', payload: { handle: `sections-${Date.now()}`, name: 'Section test' } });
    expect(collection.statusCode).toBe(201);
    collectionId = collection.json().collection.id;
    for (const handle of ['primary', 'other']) {
      const response = await app.inject({ method: 'POST', url: `/api/kapi/collections/${collectionId}/folders`, payload: { handle, name: handle } });
      expect(response.statusCode).toBe(201);
      if (handle === 'primary') folderId = response.json().folder.id;
      else otherFolderId = response.json().folder.id;
    }
  });

  afterAll(async () => {
    if (collectionId) await app.inject({ method: 'DELETE', url: `/api/kapi/collections/${collectionId}` });
    await app.close();
  });

  it('groups requests within one folder and keeps them after deleting a section', async () => {
    const created = await app.inject({ method: 'POST', url: `/api/kapi/folders/${folderId}/sections`, payload: { name: 'Sessions' } });
    expect(created.statusCode).toBe(201);
    const sectionId = created.json().section.id;
    const listed = await app.inject({ method: 'GET', url: `/api/kapi/folders/${folderId}/sections` });
    expect(listed.json().sections.map((section: { name: string }) => section.name)).toContain('Sessions');

    const request = await app.inject({ method: 'POST', url: `/api/kapi/folders/${folderId}/requests`, payload: { name: 'List sessions', method: 'GET', path: '/sessions', subfolder_id: sectionId } });
    expect(request.statusCode).toBe(201);
    const requestId = request.json().request.id;
    expect(request.json().request.subfolder_id).toBe(sectionId);

    const wrongFolder = await app.inject({ method: 'POST', url: `/api/kapi/folders/${otherFolderId}/requests`, payload: { name: 'Wrong section', method: 'GET', subfolder_id: sectionId } });
    expect(wrongFolder.statusCode).toBe(400);

    const otherSection = await app.inject({ method: 'POST', url: `/api/kapi/folders/${otherFolderId}/sections`, payload: { name: 'Other service' } });
    expect(otherSection.statusCode).toBe(201);
    const wrongMove = await app.inject({ method: 'PATCH', url: `/api/kapi/requests/${requestId}`, payload: { subfolder_id: otherSection.json().section.id } });
    expect(wrongMove.statusCode).toBe(400);

    const renamed = await app.inject({ method: 'PATCH', url: `/api/kapi/sections/${sectionId}`, payload: { name: 'Session API' } });
    expect(renamed.json().section.name).toBe('Session API');

    const deleted = await app.inject({ method: 'DELETE', url: `/api/kapi/sections/${sectionId}` });
    expect(deleted.statusCode).toBe(204);
    const remaining = await app.inject({ method: 'GET', url: `/api/kapi/requests/${requestId}` });
    expect(remaining.json().request.subfolder_id).toBeNull();
  });
});
