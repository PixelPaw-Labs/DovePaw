import { EventEmitter } from "node:events";
import type { ChatSseEvent } from "@/lib/chat-sse";
import { insertSessionEvent } from "@/lib/db";
import { deletedSessionIds } from "@/lib/deleted-session-ids";

const bus = new EventEmitter();
bus.setMaxListeners(0);

/** Log first, then emit — the log id becomes the event's `seq` and never resets. */
export function publishSessionEvent(sessionId: string, event: ChatSseEvent): void {
  if (deletedSessionIds.has(sessionId)) return;
  const seq = insertSessionEvent(sessionId, event);
  (event as Record<string, unknown>).seq = seq;
  bus.emit(sessionId, event);
}

export function subscribeSession(
  sessionId: string,
  onEvent: (event: ChatSseEvent) => void,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  bus.on(sessionId, onEvent);
  signal.addEventListener("abort", () => bus.off(sessionId, onEvent), { once: true });
}
