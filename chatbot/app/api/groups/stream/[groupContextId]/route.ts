/**
 * GET /api/groups/stream/:groupContextId
 *
 * SSE endpoint that streams all member agent events for a group task: replays the
 * group's event log after `Last-Event-ID` / `?after=`, then tails live events.
 * Each SSE data payload is { agentId, text, type } (GroupStreamEvent shape).
 */

import type { ChatSseEvent } from "@/lib/chat-sse";
import { parseResumeCursor, sessionEventStream, SSE_HEADERS } from "@/lib/session-stream";

export const maxDuration = 86400;

function encodeGroupEvent(event: ChatSseEvent): unknown {
  if (event.type === "agent_status") {
    return { type: "agent_status", agentKey: event.agentKey, id: event.id, status: event.status };
  }
  if (event.type === "group_member") {
    const rawSeq = (event as Record<string, unknown>).seq;
    return {
      agentId: event.agentId,
      text: event.text,
      type: event.done ? "done" : "progress",
      sessionId: event.sessionId,
      isSender: event.isSender,
      seq: typeof rawSeq === "number" ? rawSeq : undefined,
    };
  }
  return null;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ groupContextId: string }> },
) {
  const { groupContextId } = await params;
  return new Response(
    sessionEventStream({
      sessionId: groupContextId,
      after: parseResumeCursor(request),
      signal: request.signal,
      isLive: () => true,
      encode: encodeGroupEvent,
      closeOnTerminal: false,
    }),
    { headers: SSE_HEADERS },
  );
}
