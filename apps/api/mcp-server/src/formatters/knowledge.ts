/**
 * Text formatters for knowledge and agent rules responses.
 * Renders commands, context, patterns, and rules as organized markdown sections.
 */

function truncate(s: string, maxLen: number): string {
  if (!s) return '';
  const clean = s.replace(/\n/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.substring(0, maxLen - 3) + '...';
}

function formatDate(dateStr: string | undefined): string {
  if (!dateStr) return '';
  return dateStr.substring(0, 10);
}

export function formatAgentRules(data: any, projectId?: string): string {
  const lines: string[] = [];
  const memories = data.memories || data.results || [];
  const total = data.pagination?.total_count ?? memories.length;
  const project = projectId || 'unknown';

  lines.push(`# Agent Rules: ${project} (${total} rules)`);
  lines.push('');

  if (memories.length === 0) {
    lines.push('No rules found.');
    return lines.join('\n');
  }

  for (let i = 0; i < memories.length; i++) {
    const m = memories[i];
    const status = m.status || m.status_value || 'active';
    const handle = m.handle || '';
    const updated = formatDate(m.updated_at);

    const id = m.id || '';
    lines.push(`${i + 1}. ${m.title} (${status})`);
    lines.push(`   ID: ${id} | Handle: ${handle} | Updated: ${updated}`);

    if (m.content_excerpt || m.content) {
      lines.push(`   ${truncate(m.content_excerpt || m.content, 150)}`);
    }

    if (i < memories.length - 1) lines.push('');
  }

  return lines.join('\n').trimEnd();
}

export function formatProjectKnowledge(data: any): string {
  const lines: string[] = [];
  const projectName = data.project?.name || data.project?.handle || 'Unknown';

  lines.push(`# Knowledge: ${projectName}`);
  lines.push('');

  // Commands
  const commandEntries = data.commands || [];
  if (commandEntries.length > 0) {
    lines.push(`## Commands (${commandEntries.length} entries)`);
    lines.push('');
    for (const entry of commandEntries) {
      const entryId = entry.id ? ` (${entry.id})` : '';
      lines.push(`### ${entry.title}${entryId}`);
      lines.push(entry.content || '(empty)');
      lines.push('');
    }
  }

  // Context entries
  const contextEntries = data.context || [];
  if (contextEntries.length > 0) {
    lines.push(`## Context (${contextEntries.length} entries)`);
    lines.push('');
    for (const entry of contextEntries) {
      const entryId = entry.id ? ` (${entry.id})` : '';
      lines.push(`### ${entry.title}${entryId}`);
      lines.push(entry.content || '(empty)');
      lines.push('');
    }
  }

  // Pattern entries
  const patternEntries = data.patterns || [];
  if (patternEntries.length > 0) {
    lines.push(`## Patterns (${patternEntries.length} entries)`);
    lines.push('');
    for (const entry of patternEntries) {
      const entryId = entry.id ? ` (${entry.id})` : '';
      lines.push(`### ${entry.title}${entryId}`);
      lines.push(entry.content || '(empty)');
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd();
}

/**
 * Condense candidates: knowledge memories at or above a size threshold.
 *
 * The rows carry the three facts that decide what can be done with each one:
 * seed-backed memories must be edited on disk (an API write is reverted by the
 * next db:seed:sync), a memory that already has a `-brief` companion is done,
 * and one already out of Claude's auto-import is no longer costing context.
 */
export function formatLongKnowledgeMemories(
  data: any,
  opts: {
    projectHandle: string;
    minLength: number;
    includeBriefs: boolean;
    /** Every knowledge handle in the project, not just the ones over the
     *  threshold — a brief is always well under it, so the filtered set can
     *  never reveal that one exists. */
    existingHandles?: string[];
  }
): string {
  const all: any[] = data?.memories || [];
  const rows = opts.includeBriefs
    ? all
    : all.filter((m) => !String(m.handle || '').endsWith('-brief'));

  // A source whose brief already exists is not a candidate. Falls back to the
  // result set only when the caller could not supply the full handle list.
  const handles = new Set(
    opts.existingHandles && opts.existingHandles.length > 0
      ? opts.existingHandles
      : all.map((m) => String(m.handle || ''))
  );

  /**
   * Does a brief exist for this source?
   *
   * The knowledge endpoints force a `ctx-` prefix on context and `pattern-` on
   * patterns, so a source stored WITHOUT that prefix (e.g.
   * `how-session-summary-works`) gets a brief at `ctx-how-session-summary-works-brief`,
   * not `how-session-summary-works-brief`. Check the forced-prefix form too or
   * the common case reads as "no brief".
   */
  const hasBrief = (handle: string, type: string): boolean => {
    if (handles.has(`${handle}-brief`)) return true;
    const prefix = type === 'pattern' ? 'pattern-' : type === 'context' ? 'ctx-' : '';
    if (!prefix || handle.startsWith(prefix)) return false;
    return handles.has(`${prefix}${handle}-brief`);
  };

  const lines: string[] = [];
  lines.push(`# Long knowledge memories — ${opts.projectHandle}`);
  lines.push('');
  lines.push(
    `Threshold: ${opts.minLength.toLocaleString()} chars. ${rows.length} ${rows.length === 1 ? 'memory' : 'memories'} at or above it.`
  );
  lines.push('');

  if (rows.length === 0) {
    lines.push('No knowledge memories are large enough to need a brief.');
    return lines.join('\n');
  }

  rows.sort((a, b) => (b.content_length || 0) - (a.content_length || 0));

  const total = rows.reduce((sum, m) => sum + (m.content_length || 0), 0);
  const syncedTotal = rows
    .filter((m) => m.synced_claude)
    .reduce((sum, m) => sum + (m.content_length || 0), 0);

  lines.push('| Chars | Handle | Type | Notes |');
  lines.push('|---|---|---|---|');
  for (const m of rows) {
    const notes: string[] = [];
    if (m.is_seeded) notes.push('seed-backed — edit the seed file');
    if (hasBrief(String(m.handle || ''), String(m.type || ''))) notes.push('brief exists');
    if (!m.synced_claude) notes.push('not auto-imported');
    lines.push(
      `| ${(m.content_length || 0).toLocaleString()} | \`${m.handle}\` | ${m.type || '?'} | ${notes.join('; ') || '—'} |`
    );
  }
  lines.push('');
  lines.push(
    `Total: ${total.toLocaleString()} chars, of which ${syncedTotal.toLocaleString()} still ride along in every session's context.`
  );

  const actionable = rows.filter(
    (m) => !m.is_seeded && !hasBrief(String(m.handle || ''), String(m.type || '')) && m.synced_claude
  );
  if (actionable.length > 0) {
    lines.push('');
    lines.push(
      `${actionable.length} can be condensed now: ${actionable.map((m) => `\`${m.handle}\``).join(', ')}.`
    );
    lines.push(
      'Run the condense-knowledge kdag job, or write each brief by hand: create the brief, relate it to the source, then set sync_to_claude: false on the source.'
    );
  }

  const pagination = data?.pagination;
  if (pagination?.has_more) {
    lines.push('');
    lines.push(`More rows exist (${pagination.total_count} total) — raise limit to see them.`);
  }

  return lines.join('\n');
}
