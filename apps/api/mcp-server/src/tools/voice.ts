import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { KhefClient } from '../clients/khef-client.js';
import type { DbClient } from '../clients/db-client.js';
import type { ToolResult } from '../types.js';
import {
  callerSessionIdProperty,
  getCallerSessionId,
  resolveCurrentSession,
} from '../lib/current-session.js';

const CONTENT_MAX_UTF16 = 20_000;

interface VoiceInstance {
  id: string;
  last_seen_at: string;
}

export const tools: Tool[] = [
  {
    name: 'say_to_voice',
    description:
      'Send text to the running Khef Voice app to be spoken and added to reply history. Use only when Roger explicitly asks to speak, say, or read something aloud; never use it as an autonomous notification channel. The calling session is resolved automatically for trustworthy attribution.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          minLength: 1,
          maxLength: CONTENT_MAX_UTF16,
          description: 'Exact text to preserve in Voice history and speak (maximum 20,000 UTF-16 code units)',
        },
        instance_id: {
          type: 'string',
          description: 'Optional live Voice app instance UUID. Omit when exactly one Voice app is running.',
        },
        caller_session_id: callerSessionIdProperty,
      },
      required: ['content'],
    },
  },
];

function error(text: string, structuredContent?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text }],
    isError: true,
    ...(structuredContent ? { structuredContent } : {}),
  };
}

export async function handleTool(
  name: string,
  args: Record<string, unknown>,
  client: KhefClient,
  _dbClient: DbClient,
): Promise<ToolResult | null> {
  if (name !== 'say_to_voice') return null;

  const content = args.content;
  if (typeof content !== 'string' || !content.trim()) {
    return error('content must be a non-empty string');
  }
  if (content.length > CONTENT_MAX_UTF16) {
    return error(`content must be at most ${CONTENT_MAX_UTF16} UTF-16 code units`);
  }

  let current;
  try {
    current = (await resolveCurrentSession(client, getCallerSessionId(args))).session;
  } catch (err) {
    return error(
      `Could not resolve the calling session; nothing was sent. ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!current?.id) {
    return error('Could not resolve the calling session; nothing was sent.');
  }

  const listed = await client.listVoiceInstances();
  const instances = (listed?.instances ?? []) as VoiceInstance[];
  let instanceId = typeof args.instance_id === 'string' ? args.instance_id : undefined;
  if (instanceId) {
    const match = instances.find((instance) => instance.id === instanceId);
    if (!match) {
      return error(`Voice app instance ${instanceId} is not running or has expired.`, {
        error: 'voice_instance_not_live',
        instance_id: instanceId,
        live_instances: instances,
      });
    }
  } else if (instances.length === 0) {
    return error('Khef Voice is not running (no instance has polled in the last 45 seconds).', {
      error: 'voice_app_not_running',
      instances: [],
    });
  } else if (instances.length > 1) {
    return error('More than one Khef Voice instance is running; pass instance_id.', {
      error: 'multiple_voice_instances',
      instances,
    });
  } else {
    instanceId = instances[0].id;
  }

  const result = await client.sendVoiceReply(instanceId, content, current.id);
  return {
    content: [{
      type: 'text',
      text: `Sent to Khef Voice instance ${instanceId}; reply ${result.reply.id} is queued for speech.`,
    }],
    structuredContent: result,
  };
}
