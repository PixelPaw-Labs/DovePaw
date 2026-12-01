import { getSessionStatus } from "@/lib/db";
import { parseResumeCursor, sessionEventStream, SSE_HEADERS } from "@/lib/session-stream";

export const maxDuration = 86400;

/**
 * Replay a session's event log after `Last-Event-ID` / `?after=`, then tail live
 * events until a done/cancelled event or the session stops running.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const { sessionId } = await params;
  if (getSessionStatus(sessionId) === null) return new Response(null, { status: 404 });

  return new Response(
    sessionEventStream({
      sessionId,
      after: parseResumeCursor(request),
      signal: request.signal,
      isLive: () => getSessionStatus(sessionId) === "running",
    }),
    { headers: SSE_HEADERS },
  );
}
