/**
 * Tests for POST /api/agent/[name]/chat
 * Verifies: 404 for unknown agents, 503 when servers not running, and that the
 * response replays the session's event log, which the A2A executor writes to.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

// ─── Hoisted mocks (must be before vi.mock calls) ────────────────────────────
// vi.hoisted creates variables that are accessible inside vi.mock factory closures.

const mockSendMessageStream = vi.hoisted(() => vi.fn());
const mockCancelTask = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockCreateFromUrl = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    sendMessageStream: mockSendMessageStream,
    cancelTask: mockCancelTask,
  }),
);

// In-memory stand-in for the session event log + live bus.
const fakeLog = vi.hoisted(() => {
  const rows: Array<{ sessionId: string; seq: number; event: Record<string, unknown> }> = [];
  const listeners = new Set<(sessionId: string, event: Record<string, unknown>) => void>();
  return {
    rows,
    listeners,
    publish(sessionId: string, event: Record<string, unknown>) {
      const seq = rows.length + 1;
      event.seq = seq;
      rows.push({ sessionId, seq, event });
      for (const l of listeners) l(sessionId, event);
    },
  };
});

// ─── Module mocks ─────────────────────────────────────────────────────────────

vi.mock("@/lib/session-events", () => ({
  publishSessionEvent: vi.fn((id: string, e: Record<string, unknown>) => fakeLog.publish(id, e)),
  subscribeSession: vi.fn((id: string, onEvent: (e: unknown) => void, signal: AbortSignal) => {
    const l = (sid: string, e: unknown) => sid === id && onEvent(e);
    fakeLog.listeners.add(l);
    signal.addEventListener("abort", () => fakeLog.listeners.delete(l), { once: true });
  }),
}));

vi.mock("@/lib/db", () => ({
  SESSION_EVENT_PAGE_SIZE: 500,
  readSessionEventsAfter: vi.fn((id: string, after: number) =>
    fakeLog.rows.filter((r) => r.sessionId === id && r.seq > after),
  ),
  lastSessionEventId: vi.fn((id: string) =>
    Math.max(0, ...fakeLog.rows.filter((r) => r.sessionId === id).map((r) => r.seq)),
  ),
  getSessionStatus: vi.fn(() => "running"),
  setSessionStatus: vi.fn(),
  upsertSession: vi.fn(),
  deleteSession: vi.fn(),
  getSessionWorkspacePath: vi.fn(() => null),
}));

vi.mock("@@/lib/agents", () => ({
  AGENTS: [
    { name: "test-agent", manifestKey: "test_agent", displayName: "Test Agent" },
    { name: "other-agent", manifestKey: "other_agent", displayName: "Other Agent" },
  ],
}));

vi.mock("@@/lib/agents-config", () => ({
  readAgentsConfig: vi.fn(() => [
    { name: "test-agent", manifestKey: "test_agent", displayName: "Test Agent" },
    { name: "other-agent", manifestKey: "other_agent", displayName: "Other Agent" },
  ]),
}));

vi.mock("@/a2a/lib/ports-manifest", () => ({
  readPortsManifest: vi.fn(),
}));

// ClientFactory must use a regular function (not arrow) so it works as a constructor mock
vi.mock("@a2a-js/sdk/client", () => ({
  ClientFactory: vi.fn(function (this: unknown) {
    return { createFromUrl: mockCreateFromUrl };
  }),
}));

import { TaskState } from "@a2a-js/sdk";
import { CancelTaskRequest } from "@a2a-js/sdk";
import {
  a2aEvents,
  artifactEvent,
  statusEvent,
  taskEvent,
} from "@/lib/__tests__/__fixtures__/a2a-events";
import { readPortsManifest } from "@/a2a/lib/ports-manifest";
import { publishSessionEvent } from "@/lib/session-events";
import { setSessionStatus, upsertSession } from "@/lib/db";
import { POST, DELETE } from "../agent/[name]/chat/route";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeRequest(name: string, body: object = { message: "hello", sessionId: null }) {
  return {
    request: new Request(`http://localhost/api/agent/${name}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: Promise.resolve({ name }),
  };
}

async function drainStream(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: string[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(new TextDecoder().decode(value));
  }
  return chunks.join("");
}

function parseSseEvents(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n\n")
    .map((chunk) => chunk.split("\n").find((line) => line.startsWith("data: ")))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** What the A2A executor relays into the session log while the task runs. */
function relay(sessionId: string, ...events: Array<Record<string, unknown>>) {
  for (const event of events) fakeLog.publish(sessionId, event);
}

// ─── Stream factory ───────────────────────────────────────────────────────────

function makeStream(artifacts: Array<{ name: string; text: string }> = []) {
  return a2aEvents(
    taskEvent("task-123"),
    ...artifacts.map((a) => artifactEvent(a.name, a.text)),
    statusEvent(TaskState.TASK_STATE_COMPLETED),
  );
}

// ─── Test setup ───────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  fakeLog.rows.length = 0;
  fakeLog.listeners.clear();
  mockSendMessageStream.mockReturnValue(makeStream());
  mockCreateFromUrl.mockResolvedValue({
    sendMessageStream: mockSendMessageStream,
    cancelTask: mockCancelTask,
  });
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("POST /api/agent/[name]/chat — validation", () => {
  it("returns 404 for an unknown agent name", async () => {
    const { request, params } = makeRequest("nonexistent-agent");
    const response = await POST(request, { params });
    expect(response.status).toBe(404);
  });

  it("returns 503 when port manifest is missing", async () => {
    vi.mocked(readPortsManifest).mockReturnValue(null);
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    expect(response.status).toBe(503);
  });

  it("returns 503 when agent port is absent from manifest", async () => {
    vi.mocked(readPortsManifest).mockReturnValue({
      updatedAt: "2025-01-01",
      other_agent: 4001,
    } as unknown as ReturnType<typeof readPortsManifest>);
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    expect(response.status).toBe(503);
  });
});

describe("POST /api/agent/[name]/chat — SSE streaming", () => {
  beforeEach(() => {
    vi.mocked(readPortsManifest).mockReturnValue({
      updatedAt: "2025-01-01",
      test_agent: 5001,
    } as unknown as ReturnType<typeof readPortsManifest>);
  });

  it("returns text/event-stream response", async () => {
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    await response.body?.cancel();
  });

  it("opens with a session event carrying the task's context ID", async () => {
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    relay("task-123", { type: "done" });
    const events = parseSseEvents(await drainStream(response));
    expect(events[0]).toEqual({ type: "session", sessionId: "task-123" });
  });

  it("streams what the executor relays into the log, with ids, until done", async () => {
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    relay(
      "task-123",
      { type: "text", content: "hello world" },
      { type: "tool_call", name: "Read" },
      { type: "done", content: "task done" },
    );
    const body = await drainStream(response);
    expect(body).toContain("id: 1\n");
    expect(parseSseEvents(body).slice(1)).toEqual([
      { type: "text", content: "hello world", seq: 1 },
      { type: "tool_call", name: "Read", seq: 2 },
      { type: "done", content: "task done", seq: 3 },
    ]);
  });

  it("replays only the new turn when continuing an existing session", async () => {
    relay("task-123", { type: "text", content: "earlier turn" }, { type: "done" });
    const { request, params } = makeRequest("test-agent", {
      message: "again",
      sessionId: "task-123",
    });
    const response = await POST(request, { params });
    relay("task-123", { type: "text", content: "new turn" }, { type: "done" });
    const contents = parseSseEvents(await drainStream(response)).map((e) => e.content);
    expect(contents).toContain("new turn");
    expect(contents).not.toContain("earlier turn");
  });

  it("does not write A2A chat artifacts into the log itself, so replay has no duplicates", async () => {
    mockSendMessageStream.mockReturnValue(makeStream([{ name: "stream", text: "hello world" }]));
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    await vi.waitFor(() => expect(setSessionStatus).toHaveBeenCalled());
    relay("task-123", { type: "done" });
    await drainStream(response);

    const published = vi.mocked(publishSessionEvent).mock.calls.map(([, e]) => e.type);
    expect(published).not.toContain("text");
  });

  it("marks the session running with the user's message and sender", async () => {
    const { request, params } = makeRequest("test-agent", {
      message: "hello",
      sessionId: null,
      senderAgentId: "dove",
    });
    const response = await POST(request, { params });
    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "task-123",
        agentId: "test-agent",
        status: "running",
        senderAgentId: "dove",
        messages: [expect.objectContaining({ role: "user" })],
      }),
    );
    await response.body?.cancel();
  });

  it("marks the session done when the A2A task completes", async () => {
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    await vi.waitFor(() => expect(setSessionStatus).toHaveBeenCalledWith("task-123", "done"));
    await response.body?.cancel();
  });

  it("logs an error and a done event when the A2A stream fails", async () => {
    mockSendMessageStream.mockImplementation(async function* () {
      yield* a2aEvents(taskEvent("task-123"));
      throw new Error("boom");
    });
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    const events = parseSseEvents(await drainStream(response));
    expect(events).toContainEqual(expect.objectContaining({ type: "error", content: "boom" }));
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("sends message to A2A server on the correct port", async () => {
    const { request, params } = makeRequest("test-agent");
    const response = await POST(request, { params });
    expect(mockCreateFromUrl).toHaveBeenCalledWith("http://localhost:5001");
    await response.body?.cancel();
  });
});

describe("DELETE /api/agent/[name]/chat — STOP for launchd-triggered sessions", () => {
  beforeEach(() => {
    vi.mocked(readPortsManifest).mockReturnValue({
      updatedAt: "2025-01-01",
      test_agent: 5001,
    } as unknown as ReturnType<typeof readPortsManifest>);
  });

  it("calls A2A cancelTask for a sessionId that was not started via this Next.js process", async () => {
    // No prior POST → activeControllers is empty. The launchd-triggered task
    // is running on the A2A server but the chatbot has no local AbortController.
    const sessionId = "sched-task-uuid";
    const request = new Request(`http://localhost/api/agent/test-agent/chat`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, method: "stop" }),
    });
    const params = Promise.resolve({ name: "test-agent" });

    const response = await DELETE(request, { params });
    expect(response.status).toBe(200);
    expect(mockCancelTask).toHaveBeenCalledWith(CancelTaskRequest.fromJSON({ id: sessionId }));
  });
});
