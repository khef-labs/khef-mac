import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { execFile } from "child_process";
import { promisify } from "util";
import type { KhefClient } from "../clients/khef-client.js";
import type { DbClient } from "../clients/db-client.js";
import type { ToolResult } from "../types.js";
import { formatLiveMessageSent, formatLiveInbox, formatLiveCount, formatLiveMessageDeleted } from "../formatters/live-messages.js";
import {
  callerSessionIdProperty,
  getCallerSessionId,
  resolveCurrentSession,
} from "../lib/current-session.js";

const execFileAsync = promisify(execFile);
const FULL_UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const FULL_UUID_RE = new RegExp(FULL_UUID_PATTERN);

export const tools: Tool[] = [
  {
    name: "send_live_message",
    description:
      "Send an ephemeral live message to another session via Redis. Messages expire after 24 hours. Use for inter-session communication — task delegation, sharing findings, asking questions. If the target matches a named session identity, delivery goes to its active current holder; otherwise a shared legacy nickname broadcasts to all matching active sessions. Use list_active_sessions to find target names. Always use full UUIDs or nicknames — do not truncate session IDs. Ordinary messages remain in the inbox until read and terminal notifications wait for an idle Claude Code or Codex session with an empty prompt. Busy recipients are retried automatically; a queued result is not a delivery failure.",
    inputSchema: {
      type: "object",
      properties: {
        to_session_id: {
          type: "string",
          description: "Target session's nickname or full file UUID (from list_active_sessions). Never truncate UUIDs.",
        },
        from_session_id: {
          type: "string",
          pattern: FULL_UUID_PATTERN,
          description: "Optional full sender session UUID. Nicknames and partial UUIDs are rejected. Omit to resolve the current session automatically.",
        },
        content: {
          type: "string",
          description: "Message content to send",
        },
        from_nickname: {
          type: "string",
          description: "Your session nickname (from SessionStart hook). Used in the iTerm2 nudge message.",
        },
        caller_session_id: callerSessionIdProperty,
      },
      required: ["to_session_id", "content"],
    },
  },
  {
    name: "check_live_messages",
    description:
      "Check ephemeral live messages for your session. By default, reading clears the messages (destructive read). Use peek=true to read without clearing. Messages expire after 24 hours.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session ID. Omit to resolve the current session automatically.",
        },
        limit: {
          type: "number",
          description: "Max messages to return (default: 50, max: 100)",
        },
        peek: {
          type: "boolean",
          description: "If true, read without clearing messages (default: false)",
        },
        caller_session_id: callerSessionIdProperty,
      },
      required: [],
    },
  },
  {
    name: "delete_live_message",
    description:
      "Delete a sent live message from a recipient's inbox before they read it. Only the original sender can delete. Requires the message ID returned from send_live_message.",
    inputSchema: {
      type: "object",
      properties: {
        to_session_id: {
          type: "string",
          description: "Recipient session's nickname or full UUID (the session you sent the message to)",
        },
        message_id: {
          type: "string",
          description: "Message ID returned by send_live_message",
        },
        from_session_id: {
          type: "string",
          description: "Optional sender session ID. Omit to resolve the current session automatically.",
        },
        caller_session_id: callerSessionIdProperty,
      },
      required: ["to_session_id", "message_id"],
    },
  },
  {
    name: "wake_session",
    description:
      "Wake an inactive Claude Code session by resuming it in its iTerm2 tab. Finds the target tab by scanning iTerm2 user variables, then types a claude --resume command to bring the session back to life. Use this when send_live_message returns a 404 saying the session is inactive.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Target session's full UUID (from the 404 error's inactive_session_id field)",
        },
        message: {
          type: "string",
          description: "Optional message to include in the wake prompt (e.g. why you're waking them)",
        },
        from_nickname: {
          type: "string",
          description: "Your session nickname (from SessionStart hook)",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "count_live_messages",
    description:
      "Count pending ephemeral live messages without reading them.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session ID. Omit to resolve the current session automatically.",
        },
        caller_session_id: callerSessionIdProperty,
      },
      required: [],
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
    case "send_live_message": {
      const missing = ["to_session_id", "content"].filter(k => !args[k]);
      if (missing.length > 0) {
        const got = Object.keys(args).join(", ") || "(none)";
        return {
          content: [{ type: "text", text: `Missing required params: ${missing.join(", ")}. Got: ${got}` }],
          isError: true,
        };
      }
      if (args.from_session_id && !FULL_UUID_RE.test(String(args.from_session_id))) {
        return {
          content: [{ type: "text", text: "from_session_id must be a full session UUID; nicknames and partial UUIDs are not allowed for sender identity." }],
          isError: true,
        };
      }
      const explicitFrom = args.from_session_id as string | undefined;
      const callerSessionId = getCallerSessionId(args);
      if (explicitFrom && callerSessionId && explicitFrom.toLowerCase() !== callerSessionId.toLowerCase()) {
        return {
          content: [{ type: "text", text: "from_session_id does not match the calling Codex session UUID injected by the trusted identity hook." }],
          isError: true,
        };
      }
      const current = explicitFrom
        ? null
        : (await resolveCurrentSession(client, callerSessionId)).session;
      const result = await client.sendLiveMessage(
        args.to_session_id as string,
        explicitFrom || current?.id,
        args.content as string,
        (args.from_nickname as string | undefined) || current?.nickname
      );
      return {
        content: [{ type: "text", text: formatLiveMessageSent(result) }],
      };
    }

    case "check_live_messages": {
      const limit = Math.min((args.limit as number) || 50, 100);
      const peek = (args.peek as boolean) || false;
      const sessionId = args.session_id
        ? args.session_id as string
        : (await resolveCurrentSession(client, getCallerSessionId(args))).session?.id;
      const result = await client.checkLiveMessages(
        sessionId,
        { limit, peek }
      );
      return {
        content: [{ type: "text", text: formatLiveInbox(result) }],
      };
    }

    case "delete_live_message": {
      const fromSessionId = args.from_session_id
        ? args.from_session_id as string
        : (await resolveCurrentSession(client, getCallerSessionId(args))).session?.id;
      const result = await client.deleteLiveMessage(
        args.to_session_id as string,
        args.message_id as string,
        fromSessionId
      );
      return {
        content: [{ type: "text", text: formatLiveMessageDeleted(result) }],
      };
    }

    case "wake_session": {
      if (!args.session_id) {
        return {
          content: [{ type: "text", text: "Missing required param: session_id" }],
          isError: true,
        };
      }
      const wakeResult = await wakeViaIterm(
        args.session_id as string,
        args.message as string | undefined,
        args.from_nickname as string | undefined
      );
      return {
        content: [{ type: "text", text: wakeResult }],
      };
    }

    case "count_live_messages": {
      const sessionId = args.session_id
        ? args.session_id as string
        : (await resolveCurrentSession(client, getCallerSessionId(args))).session?.id;
      const result = await client.countLiveMessages(sessionId);
      return {
        content: [{ type: "text", text: formatLiveCount(result) }],
      };
    }

    default:
      return null;
  }
}

/**
 * Wake an inactive session by finding its iTerm2 tab and typing a
 * claude --resume command into it.
 *
 * Tab discovery scans all iTerm2 sessions for the user.claude_session
 * variable matching the target session UUID (set by the UserPromptSubmit hook).
 */
async function wakeViaIterm(
  sessionId: string,
  message?: string,
  fromNickname?: string
): Promise<string> {
  try {
    const senderLabel = fromNickname || "another session";
    const prompt = message
      ? `${senderLabel} woke you up: ${message}. Check live messages with check_live_messages.`
      : `${senderLabel} woke you up. Check live messages with check_live_messages.`;
    const promptEscaped = prompt.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const resumeCmd = `claude --resume ${sessionId} -p \\"${promptEscaped}\\"`;

    const script = `
tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        try
          tell s to set sessVar to (variable named "user.claude_session")
          if sessVar is "${sessionId}" then
            tell s to write text "${resumeCmd}"
            return "ok"
          end if
        end try
      end repeat
    end repeat
  end repeat
end tell
return "not_found"`;

    const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 5000 });
    const result = stdout.trim();
    if (result === "ok") {
      return `Session ${sessionId} woken — claude --resume typed into its iTerm2 tab.`;
    }
    return `Could not find an iTerm2 tab for session ${sessionId}. The tab may have been closed.`;
  } catch (err: any) {
    return `Wake failed: ${err.message || err}`;
  }
}
