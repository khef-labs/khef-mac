import { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { KhefClient } from "../clients/khef-client.js";
import type { DbClient } from "../clients/db-client.js";
import type { ToolResult } from "../types.js";
import { formatCollectionList } from '../formatters/collections.js';
import { formatUnifiedResults } from './unified-search.js';

export const tools: Tool[] = [
  {
    name: "list_session_teams",
    description:
      "List session teams. Optionally filter by project handle. Teams group multiple Claude Code sessions for coordination and monitoring.",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Filter by project handle (optional)",
        },
      },
      required: [],
    },
  },
  {
    name: "get_session_team",
    description:
      "Get a session team by ID with its members. Returns team details, member sessions with status, nicknames, and message counts.",
    inputSchema: {
      type: "object",
      properties: {
        team_id: {
          type: "string",
          description: "Team UUID",
        },
      },
      required: ["team_id"],
    },
  },
  {
    name: "create_session_team",
    description:
      "Create a new session team for grouping and coordinating multiple Claude Code sessions.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Team name",
        },
        description: {
          type: "string",
          description: "Team description (optional)",
        },
        project: {
          type: "string",
          description: "One project handle to associate with (legacy; use projects for multiple)",
        },
        projects: {
          type: "array",
          items: { type: "string" },
          description: "Project handles or UUIDs to associate with the team (optional)",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_session_team",
    description: "Update a team’s details or designate a current member as lead. Pass null to clear the lead.",
    inputSchema: {
      type: "object",
      properties: {
        team_id: {
          type: "string",
          description: "Team UUID",
        },
        name: {
          type: "string",
          description: "New team name (optional)",
        },
        description: {
          type: "string",
          description: "New description (optional)",
        },
        lead_session_id: { type: ["string", "null"], description: "Physical session ID of an existing team member, or null for no lead." },
        projects: {
          type: "array",
          items: { type: "string" },
          description: "Replace associated projects with these handles or UUIDs; use [] to clear (optional)",
        },
      },
      required: ["team_id"],
    },
  },
  {
    name: "delete_session_team",
    description:
      "Delete a session team. Sessions themselves are not affected.",
    inputSchema: {
      type: "object",
      properties: {
        team_id: {
          type: "string",
          description: "Team UUID",
        },
      },
      required: ["team_id"],
    },
  },
  {
    name: "add_team_members",
    description:
      "Add one or more sessions to a team by their session file UUIDs.",
    inputSchema: {
      type: "object",
      properties: {
        team_id: {
          type: "string",
          description: "Team UUID",
        },
        session_ids: {
          type: "array",
          items: { type: "string" },
          description: "Array of session file UUIDs to add",
        },
      },
      required: ["team_id", "session_ids"],
    },
  },
  {
    name: "remove_team_member",
    description: "Remove a session from a team.",
    inputSchema: {
      type: "object",
      properties: {
        team_id: {
          type: "string",
          description: "Team UUID",
        },
        session_id: {
          type: "string",
          description: "Session file UUID to remove",
        },
      },
      required: ["team_id", "session_id"],
    },
  },
  {
    name: "broadcast_to_team",
    description:
      "Send a live message to all active sessions in a team. Delivers via Redis and iTerm2 for instant notification.",
    inputSchema: {
      type: "object",
      properties: {
        team_id: {
          type: "string",
          description: "Team UUID",
        },
        content: {
          type: "string",
          description: "Message content to broadcast",
        },
        from_session_id: {
          type: "string",
          description: "Sender session ID (defaults to 'mcp')",
        },
      },
      required: ["team_id", "content"],
    },
  },
];

function formatTeamList(data: any): string {
  const teams = data?.teams || [];
  if (teams.length === 0) return "No session teams found.";

  const lines = ["# Session Teams", ""];
  for (const t of teams) {
    const projectHandles = (t.projects || []).map((p: { handle: string }) => p.handle);
    lines.push(`## ${t.name}`);
    lines.push(`ID: ${t.id}`);
    lines.push(`Lead: ${t.lead_session_id ?? "None"}`);
    if (projectHandles.length) lines.push(`Projects: ${projectHandles.join(", ")}`);
    if (t.description) lines.push(t.description);
    lines.push(`Members: ${t.member_count || 0} | Created: ${t.created_at?.slice(0, 10) || "?"}`);
    lines.push("");
  }
  return lines.join("\n");
}

function formatTeamDetail(data: any): string {
  const team = data?.team;
  const members = data?.members || [];
  if (!team) return "Team not found.";

  const lines = [
    `# ${team.name}`,
    `ID: ${team.id}`,
    `Lead: ${team.lead_session_id ?? "None"}`,
  ];
  const projectHandles = (team.projects || []).map((p: { handle: string }) => p.handle);
  if (projectHandles.length) lines.push(`Projects: ${projectHandles.join(", ")}`);
  if (team.description) lines.push(team.description);
  lines.push("");

  if (members.length === 0) {
    lines.push("No members.");
  } else {
    lines.push(`## Members (${members.length})`);
    lines.push("");
    for (const m of members) {
      const status = m.status === "active" ? "🟢" : "⚪";
      const nick = m.nickname || m.session_id.slice(0, 8);
      const msgs = m.message_count ? ` | ${m.message_count} msgs` : "";
      const ctx = m.context_window_tokens ? ` | ${Math.round(m.context_window_tokens / 1000)}k ctx` : "";
      lines.push(`- ${status} **${nick}** (${m.session_id.slice(0, 8)}) — ${m.status || "unknown"}${msgs}${ctx}${m.session_id === team.lead_session_id ? ' | Team lead' : ''}`);
    }
  }
  lines.push('\n## Team Space', `http://localhost:5174/teams/${team.id}?view=space`,
    formatCollectionList({ collections: data.collections ?? [], pagination: data.pagination }));
  return lines.join("\n");
}

tools.push(
  { name: 'get_team_space', description: 'List team-owned and explicitly linked collections, including inherited child scope, with homes and Khef URLs.',
    inputSchema: { type: 'object', properties: { team_id: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' } }, required: ['team_id'] } },
  { name: 'search_team_space', description: 'Search only the selected team’s visible owned/linked collections and memories. Strong relevance wins; six-decimal relevance ties prefer team ownership. Shared paths deduplicate; sharing frequency has no bonus.',
    inputSchema: { type: 'object', properties: { team_id: { type: 'string' }, q: { type: 'string' },
      mode: { type: 'string', enum: ['keyword','hybrid','semantic'] }, project: { type: 'string' },
      project_ids: { type: 'array',items: { type: 'string' } },limit: { type: 'number' },offset: { type: 'number' } }, required: ['team_id','q'] } },
  ...['link','unlink'].map(action => ({ name: `${action}_team_collection`,
    description: action==='link' ? 'Link an existing project or other-team collection to a team. This does not change its home or its memories.'
      : 'Remove a direct team association. The collection and memories remain in their original home. Owning teams cannot unlink.',
    inputSchema: { type: 'object' as const, properties: { team_id: { type: 'string' },collection_id: { type: 'string' } }, required: ['team_id','collection_id'] } })),
);

export async function handleTool(
  name: string,
  args: Record<string, unknown>,
  client: KhefClient,
  _dbClient: DbClient
): Promise<ToolResult | null> {
  switch (name) {
    case 'get_team_space': {
      const result = await client.getTeamSpace(args.team_id as string,args.limit as number | undefined,args.offset as number | undefined);
      return { content: [{ type: 'text',text: formatCollectionList(result) }] };
    }
    case 'search_team_space': {
      const result = await client.unifiedSearch({ q: args.q as string,teamId: args.team_id as string,
        project: args.project as string | undefined,projectIds: args.project_ids as string[] | undefined,
        mode: args.mode as string | undefined,backends: 'memories,collections',limit: args.limit as number | undefined,offset: args.offset as number | undefined });
      return { content: [{ type: 'text',text: formatUnifiedResults(result as any) }] };
    }
    case 'link_team_collection':
    case 'unlink_team_collection': {
      if (name==='link_team_collection') await client.linkTeamCollection(args.team_id as string,args.collection_id as string);
      else await client.unlinkTeamCollection(args.team_id as string,args.collection_id as string);
      return { content: [{ type: 'text',text: name==='link_team_collection' ? 'Collection linked; its home is unchanged.' : 'Collection unlinked; the collection and memories remain in their home.' }] };
    }
    case "list_session_teams": {
      const result = await client.listSessionTeams(args.project as string | undefined);
      return { content: [{ type: "text", text: formatTeamList(result) }] };
    }

    case "get_session_team": {
      const result = await client.getSessionTeam(args.team_id as string);
      return { content: [{ type: "text", text: formatTeamDetail(result) }] };
    }

    case "create_session_team": {
      const result = await client.createSessionTeam({
        name: args.name as string,
        description: args.description as string | undefined,
        project: args.project as string | undefined,
        projects: args.projects as string[] | undefined,
      });
      return {
        content: [{ type: "text", text: `Team created: **${result.team.name}** (${result.team.id})` }],
      };
    }

    case "update_session_team": {
      const result = await client.updateSessionTeam(args.team_id as string, {
        name: args.name as string | undefined,
        description: args.description as string | undefined,
        lead_session_id: args.lead_session_id as string | null | undefined,
        projects: args.projects as string[] | undefined,
      });
      return {
        content: [{ type: "text", text: `Team updated: **${result.team.name}** — Lead: ${result.team.lead_session_id ?? "None"}` }],
      };
    }

    case "delete_session_team": {
      await client.deleteSessionTeam(args.team_id as string);
      return { content: [{ type: "text", text: "Team deleted." }] };
    }

    case "add_team_members": {
      const result = await client.addTeamMembers(
        args.team_id as string,
        args.session_ids as string[]
      );
      const count = result?.added || (args.session_ids as string[]).length;
      return {
        content: [{ type: "text", text: `Added ${count} session${count !== 1 ? "s" : ""} to team.` }],
      };
    }

    case "remove_team_member": {
      await client.removeTeamMember(args.team_id as string, args.session_id as string);
      return { content: [{ type: "text", text: "Member removed from team." }] };
    }

    case "broadcast_to_team": {
      const result = await client.broadcastToTeam(
        args.team_id as string,
        args.content as string,
        args.from_session_id as string | undefined
      );
      return {
        content: [{ type: "text", text: `Broadcast sent to ${result.recipients} session${result.recipients !== 1 ? "s" : ""}.` }],
      };
    }

    default:
      return null;
  }
}
