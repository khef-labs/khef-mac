import { FastifyPluginAsync } from 'fastify';
import { homedir } from 'os';
import { existsSync } from 'fs';
import { query, querySingle } from '../db/client';
import {
  syncProjectRules,
  syncUserRules,
  syncSingleRule,
  RuleMemory,
  SyncResultItem,
} from '../services/rules-sync';

/**
 * Expand tilde to home directory
 */
function expandTilde(path: string): string {
  if (path.startsWith('~/')) {
    return homedir() + path.slice(1);
  }
  if (path === '~') {
    return homedir();
  }
  return path;
}

interface ProjectRow {
  id: string;
  handle: string;
  name: string;
  path: string | null;
}

interface MemoryRow {
  id: string;
  handle: string;
  title: string;
  content: string;
}

// Metadata predicates selecting which assistant-rule memories sync to each agent surface.
// Static SQL fragments (no user input) — safe to interpolate.
// Claude: opt-out (sync_to_claude defaults true). Codex: opt-in (sync_to_codex defaults false).
const CLAUDE_RULE_PREDICATE = `COALESCE(
  (SELECT mm.value FROM memory_metadata mm
   JOIN metadata md ON md.id = mm.metadata_id
   WHERE mm.memory_id = m.id AND md.entity_type = 'memory' AND md.field = 'sync_to_claude'
   LIMIT 1),
  'true'
) <> 'false'`;

const CODEX_RULE_PREDICATE = `COALESCE(
  (SELECT mm.value FROM memory_metadata mm
   JOIN metadata md ON md.id = mm.metadata_id
   WHERE mm.memory_id = m.id AND md.entity_type = 'memory' AND md.field = 'sync_to_codex'
   LIMIT 1),
  'false'
) = 'true'`;

// Fetch sync-eligible assistant-rule memories for a project + surface predicate.
// Excludes deprecated rules. array_agg returns {NULL} on LEFT JOIN with no chunks, so
// array_remove strips NULLs before deciding whether to use chunk content or m.content.
async function fetchRulesForSurface(projectId: string, predicate: string): Promise<RuleMemory[]> {
  const memories = await query<MemoryRow>(
    `SELECT m.id, m.handle, m.title,
            CASE WHEN array_length(array_remove(array_agg(mc.content ORDER BY mc.chunk_index), NULL), 1) > 0
                 THEN array_to_string(array_agg(mc.content ORDER BY mc.chunk_index), '')
                 ELSE m.content
            END AS content
     FROM memories m
     LEFT JOIN memory_chunks mc ON mc.memory_id = m.id
     JOIN memory_types mt ON mt.id = m.memory_type_id
     JOIN memory_type_statuses mts ON m.status_id = mts.id
     WHERE m.project_id = $1
       AND mt.name = 'assistant-rule'
       AND mts.status_value <> 'deprecated'
       AND ${predicate}
     GROUP BY m.id, m.handle, m.title, m.content`,
    [projectId]
  );
  return memories.map((m) => ({ handle: m.handle, title: m.title, content: m.content || '' }));
}

interface SyncBody {
  location?: string;
}

interface SyncParams {
  projectHandle: string;
}

const rulesRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * POST /api/rules/sync/project/:projectHandle
   * Sync assistant-rule memories to config files
   *
   * For regular projects: requires `location` in request body (target directory)
   * For "user" project: syncs to ~/.claude/ and ~/.codex/
   *
   * Response:
   * {
   *   status: "success",
   *   project: "khef",
   *   results: [
   *     { agent: "claude", target: "/path/to/CLAUDE.local.md", action: "updated" }
   *   ]
   * }
   */
  fastify.post<{ Params: SyncParams; Body: SyncBody }>(
    '/sync/project/:projectHandle',
    async (request, reply) => {
      const { projectHandle } = request.params;
      const { location } = request.body || {};

      // Resolve project by handle, UUID, or name (matches resolution elsewhere).
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectHandle);
      const project = await querySingle<ProjectRow>(
        `SELECT id, handle, name, path FROM projects
         WHERE handle = $1 OR LOWER(name) = LOWER($1)${isUuid ? ' OR id = $1::uuid' : ''}
         LIMIT 1`,
        [projectHandle]
      );

      if (!project) {
        return reply.status(404).send({
          error: 'Project not found',
          message: `No project with handle "${projectHandle}" exists`,
        });
      }

      // Claude uses an opt-out filter (sync_to_claude); Codex uses an opt-in filter
      // (sync_to_codex). The two surfaces get independently filtered rule lists.
      const claudeRules = await fetchRulesForSurface(project.id, CLAUDE_RULE_PREDICATE);
      const codexRules = await fetchRulesForSurface(project.id, CODEX_RULE_PREDICATE);

      let results: SyncResultItem[];

      if (project.handle === 'user') {
        // User project: sync to home directories
        results = syncUserRules(claudeRules, codexRules);
      } else {
        // Regular project: use location from request or project.path
        const targetPath = location || project.path;
        if (!targetPath) {
          return reply.status(400).send({
            error: 'Location required',
            message:
              'No project path configured. Either provide "location" in the request body or set the project path via PATCH /api/projects/:id.',
          });
        }

        // Expand tilde and validate path exists
        const expandedLocation = expandTilde(targetPath);
        if (!existsSync(expandedLocation)) {
          return reply.status(400).send({
            error: 'Invalid location',
            message: `Directory does not exist: ${targetPath}${targetPath !== expandedLocation ? ` (expanded to ${expandedLocation})` : ''}`,
          });
        }

        results = syncProjectRules(claudeRules, codexRules, expandedLocation, projectHandle);
      }

      return {
        status: 'success',
        project: projectHandle,
        rulesCount: claudeRules.length,
        codexRulesCount: codexRules.length,
        results,
      };
    }
  );

  /**
   * POST /api/rules/sync/memory/:memoryId
   * Sync a single assistant-rule memory.
   *
   * Resolves the memory's project, re-fetches the project's full eligible rule
   * set per surface (so the manifest stays accurate and renames/opt-outs are
   * reflected), then writes per-handle files + manifest.
   *
   * 404 if the memory isn't found or isn't an `assistant-rule`.
   */
  fastify.post<{ Params: { memoryId: string }; Body: SyncBody }>(
    '/sync/memory/:memoryId',
    async (request, reply) => {
      const { memoryId } = request.params;
      const { location } = request.body || {};

      const memoryRow = await querySingle<{
        id: string;
        handle: string;
        title: string;
        project_id: string;
        type_name: string;
        status_value: string;
      }>(
        `SELECT m.id, m.handle, m.title, m.project_id,
                mt.name AS type_name,
                mts.status_value
         FROM memories m
         JOIN memory_types mt ON mt.id = m.memory_type_id
         JOIN memory_type_statuses mts ON m.status_id = mts.id
         WHERE m.id = $1::uuid
         LIMIT 1`,
        [memoryId],
      );

      if (!memoryRow) {
        return reply.status(404).send({
          error: 'Memory not found',
          message: `No memory with ID ${memoryId}`,
        });
      }
      if (memoryRow.type_name !== 'assistant-rule') {
        return reply.status(400).send({
          error: 'Wrong memory type',
          message: `Memory ${memoryId} is type "${memoryRow.type_name}" — per-memory rules sync only applies to assistant-rule.`,
        });
      }

      const project = await querySingle<ProjectRow>(
        `SELECT id, handle, name, path FROM projects WHERE id = $1::uuid LIMIT 1`,
        [memoryRow.project_id],
      );
      if (!project) {
        return reply.status(404).send({
          error: 'Project not found',
          message: `Memory ${memoryId} references project ${memoryRow.project_id} which does not exist`,
        });
      }

      // Re-fetch the full eligible rule set for both surfaces. We need the
      // full set anyway to rebuild the manifest + Codex inline block; the
      // single-rule "savings" are on disk (one file write instead of N),
      // not in the read path.
      const claudeRules = await fetchRulesForSurface(project.id, CLAUDE_RULE_PREDICATE);
      const codexRules = await fetchRulesForSurface(project.id, CODEX_RULE_PREDICATE);

      const targetRule = claudeRules.find((r) => r.handle === memoryRow.handle)
        || codexRules.find((r) => r.handle === memoryRow.handle)
        || { handle: memoryRow.handle, title: memoryRow.title, content: '' };

      const syncToClaude = claudeRules.some((r) => r.handle === memoryRow.handle);
      const syncToCodex = codexRules.some((r) => r.handle === memoryRow.handle);

      let results: SyncResultItem[];

      if (project.handle === 'user') {
        results = syncSingleRule({
          rule: targetRule,
          syncToClaude,
          syncToCodex,
          scope: 'user',
          projectHandle: project.handle,
          allClaudeRules: claudeRules,
          allCodexRules: codexRules,
        });
      } else {
        const targetPath = location || project.path;
        if (!targetPath) {
          return reply.status(400).send({
            error: 'Location required',
            message:
              'No project path configured. Either provide "location" in the request body or set the project path via PATCH /api/projects/:id.',
          });
        }
        const expandedLocation = expandTilde(targetPath);
        if (!existsSync(expandedLocation)) {
          return reply.status(400).send({
            error: 'Invalid location',
            message: `Directory does not exist: ${targetPath}${targetPath !== expandedLocation ? ` (expanded to ${expandedLocation})` : ''}`,
          });
        }
        results = syncSingleRule({
          rule: targetRule,
          syncToClaude,
          syncToCodex,
          scope: 'project',
          projectHandle: project.handle,
          location: expandedLocation,
          allClaudeRules: claudeRules,
          allCodexRules: codexRules,
        });
      }

      // Per-agent action summaries for the UI toast. Claude's "rule action" is
      // the action on this rule's per-handle file (or 'unchanged' when the rule
      // is Claude-eligible but the file was already up to date, or 'removed'
      // when the rule isn't Claude-eligible — the orphan cleanup deleted any
      // stale file). Codex doesn't have per-rule files (its output is a single
      // AGENTS block), so we report the action on that aggregate file instead.
      const ruleFileResults = results.filter(
        (r) => r.agent === 'claude' && r.target.endsWith(`/${memoryRow.handle}.md`),
      );
      const manifestResults = results.filter(
        (r) => r.agent === 'claude' && r.target.endsWith('/_index.md'),
      );
      const codexResults = results.filter((r) => r.agent === 'codex');

      const claudeAction = ruleFileResults.length > 0
        ? ruleFileResults[0].action
        : (syncToClaude ? 'unchanged' : 'removed');

      // Codex side: prefer the most informative action across whatever files
      // changed (AGENTS.override.md for projects, AGENTS.md for user scope).
      // Priority: created > updated > removed > unchanged.
      const codexPriority: Record<string, number> = { created: 4, updated: 3, removed: 2, unchanged: 1 };
      const codexAction = codexResults.length > 0
        ? codexResults
            .map((r) => r.action)
            .sort((a, b) => (codexPriority[b] ?? 0) - (codexPriority[a] ?? 0))[0]
        : 'unchanged';

      return {
        status: 'success',
        memory_id: memoryId,
        handle: memoryRow.handle,
        project: project.handle,
        sync_to_claude: syncToClaude,
        sync_to_codex: syncToCodex,
        // Legacy field — keep as Claude's action for now to avoid breaking older clients.
        rule_action: claudeAction,
        manifest_action: manifestResults.length > 0 ? manifestResults[0].action : 'unchanged',
        claude_action: claudeAction,
        codex_action: codexAction,
        results,
      };
    },
  );
};

export default rulesRoutes;
