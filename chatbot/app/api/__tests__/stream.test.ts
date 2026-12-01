import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChatSseEvent } from "@/lib/chat-sse";

vi.mock("@/lib/db", () => ({
  getSessionStatus: vi.fn(),
  readSessionEventsAfter: vi.fn(),
  SESSION_EVENT_PAGE_SIZE: 3,
}));
vi.mock("@/lib/session-events", () => ({ subscribeSession: vi.fn() }));
vi.mock("@/lib/pending-permissions", () => ({ hasPendingPermission: vi.fn(() => false) }));

import { GET } from "../chat/stream/[sessionId]/route";
import { getSessionStatus, readSessionEventsAfter } from "@/lib/db";
import { subscribeSession } from "@/lib/session-events";
import { hasPendingPermission } from "@/lib/pending-permissions";
import { KEEPALIVE_MS } from "@/lib/session-stream";

type Row = { seq: number; event: ChatSseEvent };

let log: Row[];
let live: ((event: ChatSseEvent) => void) | null;

function publishLive(seq: number, event: ChatSseEvent) {
  live?.(Object.assign({}, event, { seq }));
}

function request(query = "", headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost/api/chat/stream/sess-1${query}`, { headers });
}

function call(req: Request) {
  return GET(req, { params: Promise.resolve({ sessionId: "sess-1" }) });
}

/** Read SSE blocks until the stream closes or `count` blocks arrive. */
async function readBlocks(res: Response, count = Infinity): Promise<string[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const blocks: string[] = [];
  while (blocks.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";
    blocks.push(...parts);
  }
  if (blocks.length >= count) await reader.cancel();
  return blocks.slice(0, count === Infinity ? undefined : count);
}

function payload(block: string): Record<string, unknown> {
  const data = block.split("\n").find((l) => l.startsWith("data: "))!;
  return JSON.parse(data.slice(6)) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  log = [];
  live = null;
  vi.mocked(readSessionEventsAfter).mockImplementation((_id, after) =>
    log.filter((r) => r.seq > after).slice(0, 3),
  );
  vi.mocked(subscribeSession).mockImplementation((_id, onEvent, signal) => {
    live = onEvent;
    signal.addEventListener("abort", () => (live = null), { once: true });
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/chat/stream/[sessionId]", () => {
  it("returns 404 for an unknown session", async () => {
    vi.mocked(getSessionStatus).mockReturnValue(null);
    const res = await call(request());
    expect(res.status).toBe(404);
  });

  it("replays events after ?after with their ids, then closes a finished session", async () => {
    vi.mocked(getSessionStatus).mockReturnValue("done");
    log = [
      { seq: 1, event: { type: "text", content: "old" } },
      { seq: 2, event: { type: "text", content: "a" } },
      { seq: 3, event: { type: "text", content: "b" } },
    ];
    const blocks = await readBlocks(await call(request("?after=1")));
    expect(blocks).toEqual([
      `id: 2\ndata: ${JSON.stringify({ type: "text", content: "a", seq: 2 })}`,
      `id: 3\ndata: ${JSON.stringify({ type: "text", content: "b", seq: 3 })}`,
    ]);
  });

  it("takes the cursor from the Last-Event-ID header", async () => {
    vi.mocked(getSessionStatus).mockReturnValue("done");
    log = [
      { seq: 4, event: { type: "text", content: "seen" } },
      { seq: 5, event: { type: "text", content: "new" } },
    ];
    const blocks = await readBlocks(await call(request("", { "Last-Event-ID": "4" })));
    expect(blocks.map(payload)).toEqual([{ type: "text", content: "new", seq: 5 }]);
  });

  it("pages through a log longer than one page", async () => {
    vi.mocked(getSessionStatus).mockReturnValue("done");
    log = Array.from({ length: 7 }, (_, i) => ({
      seq: i + 1,
      event: { type: "text" as const, content: String(i + 1) },
    }));
    const blocks = await readBlocks(await call(request()));
    expect(blocks.map((b) => payload(b).seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("stops at a replayed done event", async () => {
    vi.mocked(getSessionStatus).mockReturnValue("running");
    log = [
      { seq: 1, event: { type: "text", content: "a" } },
      { seq: 2, event: { type: "done" } },
    ];
    const blocks = await readBlocks(await call(request()));
    expect(blocks.map((b) => payload(b).type)).toEqual(["text", "done"]);
    expect(live).toBeNull();
  });

  it("tails a running session live, skipping anything already sent, until done", async () => {
    vi.mocked(getSessionStatus).mockReturnValue("running");
    log = [{ seq: 1, event: { type: "text", content: "replayed" } }];
    const res = await call(request());
    const reading = readBlocks(res);

    publishLive(1, { type: "text", content: "replayed" });
    publishLive(2, { type: "text", content: "live" });
    publishLive(3, { type: "done", content: "final" });
    publishLive(4, { type: "text", content: "after close" });

    expect((await reading).map((b) => payload(b).content)).toEqual(["replayed", "live", "final"]);
  });

  it("drops replayed permission prompts that are no longer pending, but sends live ones", async () => {
    vi.mocked(getSessionStatus).mockReturnValue("running");
    log = [
      {
        seq: 1,
        event: { type: "permission", requestId: "stale", toolName: "Bash", toolInput: {} },
      },
    ];
    const res = await call(request());
    const reading = readBlocks(res, 1);
    publishLive(2, { type: "permission", requestId: "fresh", toolName: "Bash", toolInput: {} });

    expect((await reading).map((b) => payload(b).requestId)).toEqual(["fresh"]);
    expect(hasPendingPermission).toHaveBeenCalledWith("stale");
  });

  it("closes on keepalive once the session stops running without a done event", async () => {
    vi.useFakeTimers();
    vi.mocked(getSessionStatus).mockReturnValue("running");
    const res = await call(request());
    const reading = readBlocks(res);

    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    vi.mocked(getSessionStatus).mockReturnValue("cancelled");
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);

    expect(await reading).toEqual([": keepalive"]);
    expect(live).toBeNull();
  });
});
