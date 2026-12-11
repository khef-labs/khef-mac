/**
 * kapi routes — built-in API tool, scoped to kapi.collections (independent
 * of public.projects). Mounted at /api/kapi.
 *
 * Collection-scoped lists/creates: /api/kapi/collections/:collectionId/...
 * Id-scoped reads/updates/deletes:  /api/kapi/{folders,requests,scripts,environments,runs}/:id
 */

import {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from 'fastify';
import {
  KapiError,
  createFolder,
  deleteFolder,
  getFolderById,
  listFolders,
  updateFolder,
  type CreateFolderInput,
  type UpdateFolderInput,
} from '../services/kapi/folders';
import {
  createCollection,
  deleteCollection,
  getCollectionById,
  listCollections,
  resolveCollection,
  updateCollection,
  type CreateCollectionInput,
  type UpdateCollectionInput,
} from '../services/kapi/collections';
import {
  createRequest,
  duplicateRequest,
  deleteRequest,
  getRequestById,
  listRequests,
  updateRequest,
  type CreateRequestInput,
  type UpdateRequestInput,
} from '../services/kapi/requests';
import {
  createSubfolder,
  deleteSubfolder,
  listSubfolders,
  renameSubfolder,
} from '../services/kapi/subfolders';
import {
  activateEnvironment,
  createEnvironment,
  deleteEnvVar,
  deleteEnvironment,
  getEnvironmentById,
  listEnvVars,
  listEnvironments,
  reorderEnvironments,
  renameEnvVar,
  updateEnvironment,
  upsertEnvVar,
  type CreateEnvironmentInput,
  type UpdateEnvironmentInput,
  type UpsertEnvVarInput,
} from '../services/kapi/environments';
import {
  getRun,
  listRuns,
  runAdHoc,
  runSavedRequest,
  type AdHocRunInput,
} from '../services/kapi/runner';

function handleError(err: unknown, reply: FastifyReply): FastifyReply {
  if (err instanceof KapiError) {
    return reply.status(err.statusCode).send({ error: err.message });
  }
  throw err;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Build a preHandler that rejects an id-scoped path param that isn't a UUID
 * with a clean 400 before the route body (and any DB call) runs. Without this,
 * a missing/garbage id (e.g. the string "undefined" produced by an MCP client
 * that dropped its argument) reaches `WHERE id = $1` against a `uuid` column
 * and Postgres throws a 500 ("invalid input syntax for type uuid").
 *
 * Centralized here (rather than inline per handler) so new id-scoped routes
 * opt in with a single `preHandler: uuidParam('environment id')` line and the
 * validation can't drift. NOTE: do NOT apply this to collection routes — those
 * accept a handle OR a UUID.
 */
function uuidParam(label = 'id', param = 'id'): preHandlerHookHandler {
  return (request: FastifyRequest, reply: FastifyReply, done) => {
    const value = (request.params as Record<string, string>)[param];
    if (!UUID_RE.test(value)) {
      reply
        .status(400)
        .send({ error: `Invalid ${label}: expected a UUID, got ${JSON.stringify(value)}` });
      return;
    }
    done();
  };
}

/**
 * All kapi routes mount under a single prefix: /api/kapi.
 */
const kapiRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // ---------- Collections ----------
  fastify.get('/collections', async (_request, reply) => {
    try {
      return { collections: await listCollections() };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  fastify.post<{ Body: CreateCollectionInput }>('/collections', async (request, reply) => {
    try {
      const collection = await createCollection(request.body);
      return reply.status(201).send({ collection });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  fastify.get<{ Params: { id: string } }>('/collections/:id', async (request, reply) => {
    try {
      const collection = await resolveCollection(request.params.id);
      if (!collection) return reply.status(404).send({ error: 'Collection not found' });
      return { collection };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  fastify.patch<{ Params: { id: string }; Body: UpdateCollectionInput }>(
    '/collections/:id',
    async (request, reply) => {
      try {
        const target = await resolveCollection(request.params.id);
        if (!target) return reply.status(404).send({ error: 'Collection not found' });
        const collection = await updateCollection(target.id, request.body);
        return { collection };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.delete<{ Params: { id: string } }>('/collections/:id', async (request, reply) => {
    try {
      const target = await resolveCollection(request.params.id);
      if (!target) return reply.status(404).send({ error: 'Collection not found' });
      await deleteCollection(target.id);
      return reply.status(204).send();
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ---------- Collection-scoped: folders ----------
  fastify.get<{ Params: { id: string } }>(
    '/collections/:id/folders',
    async (request, reply) => {
      try {
        const collection = await resolveCollection(request.params.id);
        if (!collection) return reply.status(404).send({ error: 'Collection not found' });
        return { folders: await listFolders(collection.id) };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.post<{
    Params: { id: string };
    Body: Omit<CreateFolderInput, 'collection_id'>;
  }>('/collections/:id/folders', async (request, reply) => {
    try {
      const collection = await resolveCollection(request.params.id);
      if (!collection) return reply.status(404).send({ error: 'Collection not found' });
      const folder = await createFolder({
        ...request.body,
        collection_id: collection.id,
      });
      return reply.status(201).send({ folder });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ---------- Collection-scoped: environments ----------
  fastify.get<{ Params: { id: string } }>(
    '/collections/:id/environments',
    async (request, reply) => {
      try {
        const collection = await resolveCollection(request.params.id);
        if (!collection) return reply.status(404).send({ error: 'Collection not found' });
        return { environments: await listEnvironments(collection.id) };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.post<{
    Params: { id: string };
    Body: Omit<CreateEnvironmentInput, 'collection_id'>;
  }>('/collections/:id/environments', async (request, reply) => {
    try {
      const collection = await resolveCollection(request.params.id);
      if (!collection) return reply.status(404).send({ error: 'Collection not found' });
      const environment = await createEnvironment({
        ...request.body,
        collection_id: collection.id,
      });
      return reply.status(201).send({ environment });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  fastify.put<{
    Params: { id: string };
    Body: { environment_ids: string[] | null };
  }>('/collections/:id/environments/order', async (request, reply) => {
    try {
      const collection = await resolveCollection(request.params.id);
      if (!collection) return reply.status(404).send({ error: 'Collection not found' });
      const { environment_ids: environmentIds } = request.body ?? {};
      if (environmentIds !== null && !Array.isArray(environmentIds)) {
        return reply.status(400).send({ error: 'environment_ids must be an array or null' });
      }
      return {
        environments: await reorderEnvironments(collection.id, environmentIds),
      };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ---------- Collection-scoped: runs (ad-hoc + history) ----------
  fastify.post<{
    Params: { id: string };
    Body: Omit<AdHocRunInput, 'collection_id'>;
  }>('/collections/:id/runs', async (request, reply) => {
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    try {
      const collection = await resolveCollection(request.params.id);
      if (!collection) return reply.status(404).send({ error: 'Collection not found' });
      const run = await runAdHoc({
        ...request.body,
        collection_id: collection.id,
        options: { ...(request.body?.options ?? {}), signal: controller.signal },
      });
      return reply.status(201).send({ run });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  fastify.get<{
    Params: { id: string };
    Querystring: { request_id?: string; limit?: string };
  }>('/collections/:id/runs', async (request, reply) => {
    try {
      const collection = await resolveCollection(request.params.id);
      if (!collection) return reply.status(404).send({ error: 'Collection not found' });
      const runs = await listRuns(collection.id, {
        request_id: request.query.request_id,
        limit: request.query.limit ? parseInt(request.query.limit, 10) : undefined,
      });
      return { runs };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ---------- Folders (id-scoped) ----------
  const folderIdGuard = { preHandler: uuidParam('folder id') };

  fastify.get<{ Params: { id: string } }>(
    '/folders/:id',
    folderIdGuard,
    async (request, reply) => {
      try {
        const folder = await getFolderById(request.params.id);
        if (!folder) return reply.status(404).send({ error: 'Folder not found' });
        return { folder };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.patch<{ Params: { id: string }; Body: UpdateFolderInput }>(
    '/folders/:id',
    folderIdGuard,
    async (request, reply) => {
      try {
        const folder = await updateFolder(request.params.id, request.body);
        return { folder };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.delete<{ Params: { id: string } }>(
    '/folders/:id',
    folderIdGuard,
    async (request, reply) => {
      try {
        await deleteFolder(request.params.id);
        return reply.status(204).send();
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  // ---------- Requests (nested under folder) ----------
  fastify.get<{ Params: { id: string } }>(
    '/folders/:id/sections',
    folderIdGuard,
    async (request, reply) => {
      try {
        const folder = await getFolderById(request.params.id);
        if (!folder) return reply.status(404).send({ error: 'Folder not found' });
        return { sections: await listSubfolders(folder.id) };
      } catch (err) { return handleError(err, reply); }
    }
  );

  fastify.post<{ Params: { id: string }; Body: { name: string } }>(
    '/folders/:id/sections',
    folderIdGuard,
    async (request, reply) => {
      try {
        const folder = await getFolderById(request.params.id);
        if (!folder) return reply.status(404).send({ error: 'Folder not found' });
        return reply.status(201).send({ section: await createSubfolder(folder.id, request.body?.name) });
      } catch (err) { return handleError(err, reply); }
    }
  );

  const sectionIdGuard = { preHandler: uuidParam('section id') };
  fastify.patch<{ Params: { id: string }; Body: { name: string } }>(
    '/sections/:id',
    sectionIdGuard,
    async (request, reply) => {
      try { return { section: await renameSubfolder(request.params.id, request.body?.name) }; }
      catch (err) { return handleError(err, reply); }
    }
  );

  fastify.delete<{ Params: { id: string } }>(
    '/sections/:id',
    sectionIdGuard,
    async (request, reply) => {
      try {
        await deleteSubfolder(request.params.id);
        return reply.status(204).send();
      } catch (err) { return handleError(err, reply); }
    }
  );

  fastify.get<{ Params: { id: string } }>(
    '/folders/:id/requests',
    folderIdGuard,
    async (request, reply) => {
      try {
        const folder = await getFolderById(request.params.id);
        if (!folder) return reply.status(404).send({ error: 'Folder not found' });
        return { requests: await listRequests(folder.id) };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.post<{
    Params: { id: string };
    Body: Omit<CreateRequestInput, 'folder_id'>;
  }>('/folders/:id/requests', folderIdGuard, async (request, reply) => {
    try {
      const folder = await getFolderById(request.params.id);
      if (!folder) return reply.status(404).send({ error: 'Folder not found' });
      const created = await createRequest({ ...request.body, folder_id: folder.id });
      return reply.status(201).send({ request: created });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  const requestIdGuard = { preHandler: uuidParam('request id') };

  fastify.post<{ Params: { id: string } }>('/requests/:id/duplicate', requestIdGuard, async (request, reply) => {
    try { return reply.code(201).send({ request: await duplicateRequest(request.params.id) }); }
    catch (err) { return handleError(err, reply); }
  });


  fastify.get<{ Params: { id: string } }>(
    '/requests/:id',
    requestIdGuard,
    async (request, reply) => {
      try {
        const req = await getRequestById(request.params.id);
        if (!req) return reply.status(404).send({ error: 'Request not found' });
        return { request: req };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.patch<{ Params: { id: string }; Body: UpdateRequestInput }>(
    '/requests/:id',
    requestIdGuard,
    async (request, reply) => {
      try {
        const updated = await updateRequest(request.params.id, request.body);
        return { request: updated };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.delete<{ Params: { id: string } }>(
    '/requests/:id',
    requestIdGuard,
    async (request, reply) => {
      try {
        await deleteRequest(request.params.id);
        return reply.status(204).send();
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  // ---------- Environments (id-scoped) ----------
  const envIdGuard = { preHandler: uuidParam('environment id') };

  fastify.get<{ Params: { id: string } }>(
    '/environments/:id',
    envIdGuard,
    async (request, reply) => {
      try {
        const env = await getEnvironmentById(request.params.id);
        if (!env) return reply.status(404).send({ error: 'Environment not found' });
        return { environment: env };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.patch<{ Params: { id: string }; Body: UpdateEnvironmentInput }>(
    '/environments/:id',
    envIdGuard,
    async (request, reply) => {
      try {
        const environment = await updateEnvironment(request.params.id, request.body);
        return { environment };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.delete<{ Params: { id: string } }>(
    '/environments/:id',
    envIdGuard,
    async (request, reply) => {
      try {
        await deleteEnvironment(request.params.id);
        return reply.status(204).send();
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.post<{ Params: { id: string } }>(
    '/environments/:id/activate',
    envIdGuard,
    async (request, reply) => {
      try {
        const environment = await activateEnvironment(request.params.id);
        return { environment };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  // Env vars
  fastify.get<{ Params: { id: string } }>(
    '/environments/:id/vars',
    envIdGuard,
    async (request, reply) => {
      try {
        const env = await getEnvironmentById(request.params.id);
        if (!env) return reply.status(404).send({ error: 'Environment not found' });
        return { vars: await listEnvVars(env.id) };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.post<{ Params: { id: string }; Body: UpsertEnvVarInput }>(
    '/environments/:id/vars',
    envIdGuard,
    async (request, reply) => {
      try {
        const env = await getEnvironmentById(request.params.id);
        if (!env) return reply.status(404).send({ error: 'Environment not found' });
        const envVar = await upsertEnvVar(env.id, request.body);
        return reply.status(201).send({ var: envVar });
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.delete<{ Params: { id: string; key: string } }>(
    '/environments/:id/vars/:key',
    envIdGuard,
    async (request, reply) => {
      try {
        await deleteEnvVar(request.params.id, request.params.key);
        return reply.status(204).send();
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );

  fastify.patch<{
    Params: { id: string; key: string };
    Body: { new_key: string };
  }>('/environments/:id/vars/:key/rename', envIdGuard, async (request, reply) => {
    try {
      const envVar = await renameEnvVar(
        request.params.id,
        request.params.key,
        request.body?.new_key
      );
      return { var: envVar };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ---------- Runner ----------
  fastify.post<{
    Params: { id: string };
    Body: {
      allow_insecure_tls?: boolean;
      max_redirects?: number;
      timeout_ms?: number;
      environment_id?: string | null;
    };
  }>('/requests/:id/run', requestIdGuard, async (request, reply) => {
    // Abort any in-flight upstream call (and sandbox fetches) when the
    // client disconnects. We listen on reply.raw (ServerResponse), not
    // request.raw — request.raw.close fires at normal end-of-request too.
    // writableEnded is false when the socket dies before reply.send().
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    try {
      const run = await runSavedRequest(request.params.id, {
        ...(request.body ?? {}),
        signal: controller.signal,
      });
      return reply.status(201).send({ run });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  fastify.get<{ Params: { id: string } }>(
    '/runs/:id',
    { preHandler: uuidParam('run id') },
    async (request, reply) => {
      try {
        const run = await getRun(request.params.id);
        if (!run) return reply.status(404).send({ error: 'Run not found' });
        return { run };
      } catch (err) {
        return handleError(err, reply);
      }
    }
  );
};

export default kapiRoutes;
