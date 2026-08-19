import { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { KhefClient } from "../clients/khef-client.js";
import type { DbClient } from "../clients/db-client.js";
import type { ToolResult } from "../types.js";
import { formatMemory } from "../formatters/memories.js";

export const tools: Tool[] = [
  {
    name: "import_google_doc",
    description:
      "Import a Google Doc as a khef memory with full external source metadata (enables sync). Requires gcloud auth with Drive scope. Accepts a Google Doc URL or document ID. Optionally imports Google Doc comments as anchored khef comments.",
    inputSchema: {
      type: "object",
      properties: {
        doc_url: {
          type: "string",
          description:
            "Google Doc URL (e.g., 'https://docs.google.com/document/d/abc123/edit') or raw document ID",
        },
        project_id: {
          type: "string",
          description: "Project handle (e.g., 'khef'), name, or UUID",
        },
        handle: {
          type: "string",
          description:
            "Memory handle (kebab-case). Auto-generated from doc title if omitted.",
        },
        type: {
          type: "string",
          description:
            "Memory type (default: 'google-doc'). Use 'google-doc' for the base type.",
        },
        subtype: {
          type: "string",
          description:
            "Child type under the parent type (e.g., 'design-doc' under 'google-doc'). Resolved as child of type.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags to apply to the imported memory",
        },
        include_comments: {
          type: "boolean",
          description:
            "Import Google Doc comments as anchored khef comments (default: true)",
        },
      },
      required: ["doc_url", "project_id"],
    },
  },
];

export async function handleTool(
  name: string,
  args: Record<string, unknown>,
  client: KhefClient,
  _dbClient: DbClient
): Promise<ToolResult | null> {
  switch (name) {
    case "import_google_doc": {
      const docUrl = args.doc_url as string;
      const projectId = args.project_id as string;

      // Check Google availability first
      const status = (await client.getGoogleStatus()) as {
        available: boolean;
        reason?: string;
      };
      if (!status.available) {
        return {
          content: [
            {
              type: "text",
              text: `Google integration unavailable: ${status.reason || "gcloud not authenticated"}. Run: gcloud auth login --enable-gdrive-access`,
            },
          ],
          isError: true,
        };
      }

      const result = (await client.importGoogleDoc(docUrl, projectId, {
        handle: args.handle as string | undefined,
        type: args.type as string | undefined,
        subtype: args.subtype as string | undefined,
        tags: args.tags as string[] | undefined,
        includeComments: args.include_comments as boolean | undefined,
      })) as { memory: Record<string, unknown> };

      return {
        content: [
          {
            type: "text",
            text: formatMemory(result.memory),
          },
        ],
      };
    }

    default:
      return null;
  }
}
