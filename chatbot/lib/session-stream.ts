import { readSessionEventsAfter, SESSION_EVENT_PAGE_SIZE } from "@/lib/db";
import { hasPendingPermission } from "@/lib/pending-permissions";
import { subscribeSession } from "@/lib/session-events";
import { isChatSseEvent, type ChatSseEvent } from "@/lib/chat-sse";

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export const KEEPALIVE_MS = 15_000;

export function isTerminalEvent(event: ChatSseEvent): boolean {
  return event.type === "done" || event.type === "cancelled";
}

/** Resume cursor from the standard `Last-Event-ID` header, else `?after=`. */
export function parseResumeCursor(request: Request): number {
  const raw = Number(
    request.headers.get("last-event-id") ?? new URL(request.url).searchParams.get("after") ?? 0,
  );
  return Number.isFinite(raw) ? Math.max(0, raw) : 0;
}

interface SessionEventStreamOptions {
  sessionId: string;
  after: number;
  signal: AbortSignal;
  /** Checked after replay and on every keepalive; the stream closes once it returns false. */
  isLive: () => boolean;
  initialEvents?: ChatSseEvent[];
  /** Shape each event for the wire; return null to skip it. Defaults to the event itself. */
  encode?: (event: ChatSseEvent) => unknown;
  closeOnTerminal?: boolean;
}

/**
 * Subscribe live, replay the log after `after`, then tail. Every event is written
 * once, in id order: anything at or below the cursor is skipped. Closes after a
 * done/cancelled event or when the session stops being live.
 */
export function sessionEventStream({
  sessionId,
  after,
  signal,
  isLive,
  initialEvents = [],
  encode = (event) => event,
  closeOnTerminal = true,
}: SessionEventStreamOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const lifetime = new AbortController();
  let keepalive: ReturnType<typeof setInterval> | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      let cursor = after;
      let closed = false;

      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        lifetime.abort();
        try {
          controller.close();
        } catch {
          // already closed by the client
        }
      };

      const enqueue = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          close();
        }
      };

      const write = (event: ChatSseEvent, replayed = false) => {
        if (closed) return;
        const seq = (event as Record<string, unknown>).seq;
        if (typeof seq === "number") {
          if (seq <= cursor) return;
          cursor = seq;
        }
        if (replayed && event.type === "permission" && !hasPendingPermission(event.requestId)) {
          return;
        }
        const payload = encode(event);
        if (payload !== null) {
          const id = typeof seq === "number" ? `id: ${seq}\n` : "";
          enqueue(`${id}data: ${JSON.stringify(payload)}\n\n`);
        }
        if (closeOnTerminal && isTerminalEvent(event)) close();
      };

      if (signal.aborted) {
        close();
        return;
      }
      signal.addEventListener("abort", close, { once: true });
      subscribeSession(sessionId, (event) => write(event), lifetime.signal);

      for (const event of initialEvents) write(event);

      for (;;) {
        const page = readSessionEventsAfter(sessionId, cursor);
        for (const row of page) {
          if (isChatSseEvent(row.event))
            write(Object.assign({}, row.event, { seq: row.seq }), true);
        }
        cursor = Math.max(cursor, page.at(-1)?.seq ?? cursor);
        if (closed || page.length < SESSION_EVENT_PAGE_SIZE) break;
      }

      if (closed) return;
      if (!isLive()) {
        close();
        return;
      }
      keepalive = setInterval(() => {
        if (!isLive()) close();
        else enqueue(": keepalive\n\n");
      }, KEEPALIVE_MS);
    },
    cancel() {
      clearInterval(keepalive);
      lifetime.abort();
    },
  });
}
