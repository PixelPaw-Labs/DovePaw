import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChatSseEvent } from "@/lib/chat-sse";
import { followSessionStream } from "../follow-session-stream";

function sse(events: object[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    status: 200,
  });
}

function follow(after = 0) {
  const received: ChatSseEvent[] = [];
  const result = followSessionStream({
    sessionId: "s1",
    after,
    signal: new AbortController().signal,
    onEvent: (e) => received.push(e),
  });
  return { received, result };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("followSessionStream", () => {
  it("resolves terminal after a done event", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      sse([
        { type: "text", content: "a", seq: 5 },
        { type: "done", seq: 6 },
      ]),
    );
    const { received, result } = follow(4);
    await expect(result).resolves.toBe("terminal");
    expect(received.map((e) => e.type)).toEqual(["text", "done"]);
    expect(fetch).toHaveBeenCalledWith("/api/chat/stream/s1?after=4", expect.anything());
  });

  it("resolves closed when the server ends the stream without a done event", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(sse([{ type: "text", content: "a", seq: 1 }]));
    await expect(follow().result).resolves.toBe("closed");
  });

  it("resolves closed for an unknown session", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(follow().result).resolves.toBe("closed");
  });

  it("reconnects after a network failure from the last seen seq, skipping repeats", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockRejectedValueOnce(new TypeError("network error"))
      .mockResolvedValueOnce(
        sse([
          { type: "text", content: "a", seq: 3 },
          { type: "text", content: "a", seq: 3 },
          { type: "done", seq: 4 },
        ]),
      );
    const { received, result } = follow(2);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe("terminal");
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toEqual([
      "/api/chat/stream/s1?after=2",
      "/api/chat/stream/s1?after=2",
    ]);
    expect(received.map((e) => (e as { seq?: number }).seq)).toEqual([3, 4]);
  });

  it("gives up after repeated failures", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch).mockRejectedValue(new TypeError("network error"));
    const { result } = follow();
    const settled = expect(result).rejects.toThrow("network error");
    await vi.runAllTimersAsync();
    await settled;
  });

  it("rejects with AbortError when aborted", async () => {
    const ac = new AbortController();
    vi.mocked(fetch).mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        ),
    );
    const result = followSessionStream({
      sessionId: "s1",
      after: 0,
      signal: ac.signal,
      onEvent: () => {},
    });
    ac.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });
});
