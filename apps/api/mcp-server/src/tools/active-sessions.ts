import { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { KhefClient } from "../clients/khef-client.js";
import type { DbClient } from "../clients/db-client.js";
import type { ToolResult } from "../types.js";
import { formatActiveSessionsList, formatCurrentSession } from "../formatters/active-sessions.js";
import {
  callerSessionIdProperty,
  getCallerSessionId,
  resolveCurrentSession,
} from "../lib/current-session.js";

function formatAssumeIdentityError(err: unknown): string {
  const message = String((err as any)?.message ?? err);
  const jsonStart = message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const body = JSON.parse(message.slice(jsonStart));
      if (body?.code === "active_previous_holder") {
        const previous = body.previous_holder?.session_id;
        return [
          body.error,
          previous ? `Previous holder: ${previous}` : null,
          "Rerun with confirm_active_previous=true to assume anyway.",
        ].filter(Boolean).join("\n");
      }
      if (body?.error) return body.error;
    } catch {
      // Fall through to the raw client error message.
    }
  }
  return message;
}

function formatTimestamp(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function getErrorMessage(err: unknown): string {
  return String((err as any)?.message ?? err);
}

function appendInheritedSummary(lines: string[], data: any, err: unknown, counts: any): void {
  const summary = data?.summary;
  if (summary?.content) {
    lines.push("");
    lines.push("## Latest Inherited Summary");
    if (summary.source_session_id) {
      lines.push(`Source session: ${summary.source_session_id}${summary.source_session_nickname ? ` (${summary.source_session_nickname})` : ""}`);
    }
    if (summary.id) lines.push(`Snapshot: ${summary.id}`);
    const generatedAt = formatTimestamp(summary.created_at);
    if (generatedAt) lines.push(`Generated: ${generatedAt}`);
    lines.push("");
    lines.push(summary.content);
    return;
  }

  if (err && (counts?.summaries ?? 0) > 0) {
    lines.push("");
    lines.push(`Latest inherited summary: unavailable (${getErrorMessage(err)})`);
  }
}

export const tools: Tool[] = [
  {
  name: "list_active_sessions",
  description:
    "List active Claude Code sessions detected by the background scanner. Uses three-tier detection: PID liveness from heartbeat hook, fuser on task dirs, and JSONL mtime heuristic. Returns active sessions with project and transcript metadata.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
},

  {
  name: "get_current_session",
  description:
    "Look up the current session, or a specific session by its session id. If session_id is omitted, resolves from KHEF_SESSION_ID, the calling MCP process ancestry, or the iTerm2 terminal session ID.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: {
        type: "string",
        description: "Optional session file UUID. Omit to resolve the current session automatically.",
      },
      caller_session_id: callerSessionIdProperty,
    },
    required: [],
  },
},

  {
  name: "list_nicknames",
  description:
    "List nicknames of all active sessions with their project and session ID. Quick way to see who's online without full session details.",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
  },
},

  {
  name: "claim_nickname",
  description:
    "Claim a specific nickname for this session. Used when two sessions intentionally share a name (e.g., for cross-session broadcast messaging, or to tag a fresh session as a continuation of a previous one for human readability). Multiple active sessions can hold the same nickname — the `sessions.nickname` index is non-unique.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: {
        type: "string",
        description: "Optional current session ID. Omit to resolve from KHEF_SESSION_ID, the calling MCP process ancestry, or the iTerm2 terminal session ID.",
      },
      nickname: {
        type: "string",
        description: "The nickname to claim (e.g., 'dulci', 'ridge')",
      },
      caller_session_id: callerSessionIdProperty,
    },
    required: ["nickname"],
  },
},

  {
  name: "assume_session_identity",
  description:
    "Make the current or specified physical session the active holder of a named session identity. This is the reversible handoff path for a fresh session to become the new holder of a name like 'hana'. By default, the response also includes the latest inherited session summary for the identity.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "Named session identity to assume (e.g., 'hana')",
      },
      session_id: {
        type: "string",
        description: "Optional session file UUID. Omit to resolve the current session automatically.",
      },
      confirm_active_previous: {
        type: "boolean",
        description: "Set true to assume the identity even if the previous holder is still active.",
      },
      include_inherited_summary: {
        type: "boolean",
        description: "Set false to skip reading the latest inherited summary after the identity is assumed. Defaults to true.",
      },
      caller_session_id: callerSessionIdProperty,
    },
    required: ["name"],
  },
},

  {
  name: "get_nickname",
  description:
    "Get the current session's named identity when it is the active holder, otherwise its assigned nickname. Accepts a specific session ID or resolves the calling session.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: {
        type: "string",
        description: "Optional session file UUID. Omit to resolve the current session automatically.",
      },
      caller_session_id: callerSessionIdProperty,
    },
    required: [],
  },
},
];

export async function handleTool(
  name: string, args: Record<string, unknown>, client: KhefClient, _dbClient: DbClient
): Promise<ToolResult | null> {
  switch (name) {
    case "list_active_sessions": {
      const result = await client.scanActiveSessions();
      const sessions = result?.sessions || [];
      // Enrich with live message counts from Redis
      const counts = await Promise.all(
        sessions.map((s: any) =>
          client.countLiveMessages(s.id).then((r: any) => r.count ?? 0).catch(() => 0)
        )
      );
      for (let i = 0; i < sessions.length; i++) {
        sessions[i].live_message_count = counts[i];
      }
      return {
        content: [{ type: "text", text: formatActiveSessionsList(result) }],
      };
    }

    case "get_current_session": {
      const result = args.session_id
        ? await client.getActiveSessionBySessionId(args.session_id as string)
        : { session: (await resolveCurrentSession(client, getCallerSessionId(args))).session };
      return {
        content: [{ type: "text", text: formatCurrentSession(result) }],
      };
    }

    case "list_nicknames": {
      const result = await client.scanActiveSessions();
      const sessions = result?.sessions || [];
      if (sessions.length === 0) {
        return { content: [{ type: "text", text: "No active sessions." }] };
      }
      // Group by nickname to show shared names
      const byNickname = new Map<string, any[]>();
      for (const s of sessions) {
        const name = s.nickname || '(none)';
        if (!byNickname.has(name)) byNickname.set(name, []);
        byNickname.get(name)!.push(s);
      }
      const lines: string[] = [];
      for (const [name, group] of byNickname) {
        if (group.length > 1) {
          lines.push(`- **${name}** (${group.length} sessions)`);
          for (const s of group) {
            const project = s.project?.handle || 'no project';
            lines.push(`  - [${project}] ${s.id}`);
          }
        } else {
          const s = group[0];
          const project = s.project?.handle || 'no project';
          lines.push(`- **${name}** [${project}] ${s.id}`);
        }
      }
      return {
        content: [{ type: "text", text: `# Active Nicknames (${sessions.length})\n\n${lines.join('\n')}` }],
      };
    }

    case "claim_nickname": {
      const sessionId = args.session_id
        ? args.session_id as string
        : (await resolveCurrentSession(client, getCallerSessionId(args))).session?.id;
      if (!sessionId) {
        return {
          content: [{ type: "text", text: "Could not resolve the current session. Provide session_id explicitly or make sure the session heartbeat is registered." }],
          isError: true,
        };
      }
      const result = await client.claimNickname(
        sessionId,
        args.nickname as string
      );
      const nickname = result?.nickname;
      return {
        content: [{ type: "text", text: nickname ? `Nickname claimed: **${nickname}**` : 'Failed to claim nickname — session may not be registered yet.' }],
      };
    }

    case "assume_session_identity": {
      const sessionId = args.session_id
        ? args.session_id as string
        : (await resolveCurrentSession(client, getCallerSessionId(args))).session?.id;
      if (!sessionId) {
        return {
          content: [{ type: "text", text: "Could not resolve the current session. Provide session_id explicitly or make sure the session heartbeat is registered." }],
          isError: true,
        };
      }
      let result: any;
      try {
        result = await client.assumeSessionIdentity(
          args.name as string,
          {
            sessionId,
            confirmActivePrevious: args.confirm_active_previous as boolean | undefined,
          }
        );
      } catch (err) {
        return {
          content: [{ type: "text", text: formatAssumeIdentityError(err) }],
          isError: true,
        };
      }
      const identity = (result as any)?.identity;
      const current = (result as any)?.current_holder;
      const previous = (result as any)?.previous_holder;
      const counts = (result as any)?.artifact_counts;
      let inheritedSummary: any = null;
      let inheritedSummaryError: unknown = null;
      if (args.include_inherited_summary !== false && current?.session_id) {
        try {
          inheritedSummary = await client.getSessionSummary(current.session_id);
        } catch (err) {
          inheritedSummaryError = err;
        }
      }
      const lines = [
        `Session identity assumed: **${identity?.name ?? args.name}**`,
        `Current session: ${current?.session_id ?? sessionId}`,
      ];
      if (previous?.session_id && previous.session_id !== current?.session_id) {
        lines.push(`Previous holder: ${previous.session_id}`);
      }
      if (Array.isArray((result as any)?.members)) {
        lines.push(`Members: ${(result as any).members.length}`);
      }
      if (counts) {
        lines.push(`Artifacts: ${counts.summaries ?? 0} summaries, ${counts.compactions ?? 0} compactions`);
      }
      appendInheritedSummary(lines, inheritedSummary, inheritedSummaryError, counts);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "get_nickname": {
      const session = args.session_id
        ? (await client.getActiveSessionBySessionId(args.session_id as string))?.session
        : (await resolveCurrentSession(client, getCallerSessionId(args))).session;
      let nickname = session?.nickname || null;
      if (session?.id) {
        try {
          const result: any = await client.getSessionIdentityBySession(session.id);
          if (result?.identity?.current_session_id === session.id) {
            nickname = result.identity.name;
          }
        } catch (err) {
          // A session without a named identity gets a 404. Other API failures
          // should not prevent callers from reading its assigned nickname.
          if (!String((err as any)?.message ?? err).includes('failed: 404')) throw err;
        }
      }
      return {
        content: [{ type: "text", text: nickname ? `Your nickname is **${nickname}**` : 'No nickname assigned to this session.' }],
      };
    }

    default:
      return null;
  }
}
