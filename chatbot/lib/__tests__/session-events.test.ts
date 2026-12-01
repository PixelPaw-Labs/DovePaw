import { describe, it, expect, vi, beforeEach } from "vitest";

// Persistence is tested in db.test.ts; the mock hands out ids like the real log.
let nextId = 0;
const insertSessionEventSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ insertSessionEvent: insertSessionEventSpy }));

import { publishSessionEvent, subscribeSession } from "../session-events";
import { deletedSessionIds } from "@/lib/deleted-session-ids";
import type { ChatSseEvent } from "@/lib/chat-sse";

function textEvent(content: string): ChatSseEvent {
  return { type: "text", content };
}

let sessionId: string;
let sessionCounter = 0;

beforeEach(() => {
  sessionId = `session-${++sessionCounter}`;
  insertSessionEventSpy.mockReset();
  insertSessionEventSpy.mockImplementation(() => ++nextId);
});

describe("publishSessionEvent", () => {
  it("writes the event to the log before emitting it, stamped with the log id", () => {
    const ac = new AbortController();
    const received: ChatSseEvent[] = [];
    subscribeSession(
      sessionId,
      (e) => {
        expect(insertSessionEventSpy).toHaveBeenCalledWith(sessionId, e);
        received.push(e);
      },
      ac.signal,
    );

    publishSessionEvent(sessionId, textEvent("hello"));

    expect(received).toHaveLength(1);
    expect((received[0] as Record<string, unknown>).seq).toBe(nextId);
    ac.abort();
  });

  it("uses ids that keep increasing across publishes", () => {
    const a = textEvent("a");
    const b = textEvent("b");
    publishSessionEvent(sessionId, a);
    publishSessionEvent(sessionId, b);
    const seqA = (a as Record<string, unknown>).seq as number;
    const seqB = (b as Record<string, unknown>).seq as number;
    expect(seqB).toBeGreaterThan(seqA);
  });

  it("drops events for a deleted session without logging them", () => {
    deletedSessionIds.add(sessionId);
    try {
      publishSessionEvent(sessionId, textEvent("late"));
      expect(insertSessionEventSpy).not.toHaveBeenCalled();
    } finally {
      deletedSessionIds.delete(sessionId);
    }
  });
});

describe("subscribeSession", () => {
  it("delivers only events for its own session", () => {
    const ac = new AbortController();
    const received: ChatSseEvent[] = [];
    subscribeSession(sessionId, (e) => received.push(e), ac.signal);

    publishSessionEvent(`${sessionId}-other`, textEvent("other"));
    publishSessionEvent(sessionId, textEvent("mine"));

    expect(received).toEqual([expect.objectContaining({ content: "mine" })]);
    ac.abort();
  });

  it("stops delivering once the signal aborts", () => {
    const ac = new AbortController();
    const received: ChatSseEvent[] = [];
    subscribeSession(sessionId, (e) => received.push(e), ac.signal);
    ac.abort();

    publishSessionEvent(sessionId, textEvent("after abort"));
    expect(received).toHaveLength(0);
  });

  it("ignores an already-aborted signal", () => {
    const ac = new AbortController();
    ac.abort();
    const received: ChatSseEvent[] = [];
    subscribeSession(sessionId, (e) => received.push(e), ac.signal);

    publishSessionEvent(sessionId, textEvent("x"));
    expect(received).toHaveLength(0);
  });

  it("supports many subscribers on one session", () => {
    const ac = new AbortController();
    const counts = Array.from({ length: 12 }, () => 0);
    counts.forEach((_, i) => subscribeSession(sessionId, () => counts[i]++, ac.signal));

    publishSessionEvent(sessionId, textEvent("fan out"));
    expect(counts.every((c) => c === 1)).toBe(true);
    ac.abort();
  });
});
