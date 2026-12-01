"use client";

import type { ChatSseEvent } from "@/lib/chat-sse";
import { sessionStreamUrl } from "@/lib/agent-api-urls";
import { readSseStream } from "./read-sse-stream";

const MAX_RETRIES = 6;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 5_000;

export type FollowOutcome = "terminal" | "closed";

export function eventSeq(event: ChatSseEvent): number | undefined {
  const seq = (event as Record<string, unknown>).seq;
  return typeof seq === "number" ? seq : undefined;
}

function isTerminal(event: ChatSseEvent): boolean {
  return event.type === "done" || event.type === "cancelled";
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

interface FollowSessionStreamOptions {
  sessionId: string;
  /** Last `seq` already applied; replay starts after it. */
  after: number;
  signal: AbortSignal;
  onEvent: (event: ChatSseEvent) => void;
}

/**
 * Follow a session's event log until its done/cancelled event: replay after
 * `after`, tail live events, and reconnect from the last seen `seq` when the
 * connection drops. Events at or below the cursor are dropped, so a replay
 * never applies the same event twice. Resolves "closed" when the server ends
 * the stream because the session is no longer running. Abort rejects with
 * AbortError.
 */
export async function followSessionStream({
  sessionId,
  after,
  signal,
  onEvent,
}: FollowSessionStreamOptions): Promise<FollowOutcome> {
  let cursor = after;
  let failures = 0;

  for (;;) {
    let terminal = false;
    try {
      // eslint-disable-next-line no-await-in-loop -- reconnects are sequential by design
      const response = await fetch(`${sessionStreamUrl(sessionId)}?after=${cursor}`, { signal });
      if (response.status === 404) return "closed";
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      // eslint-disable-next-line no-await-in-loop -- reconnects are sequential by design
      await readSseStream(response.body, (event) => {
        const seq = eventSeq(event);
        if (seq !== undefined) {
          if (seq <= cursor) return;
          cursor = seq;
          failures = 0;
        }
        if (isTerminal(event)) terminal = true;
        onEvent(event);
      });
      return terminal ? "terminal" : "closed";
    } catch (err: unknown) {
      if (signal.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
      if (terminal) return "terminal";
      failures += 1;
      if (failures > MAX_RETRIES) throw err;
      // eslint-disable-next-line no-await-in-loop -- backoff between reconnects
      await wait(Math.min(BASE_DELAY_MS * 2 ** (failures - 1), MAX_DELAY_MS), signal);
    }
  }
}
