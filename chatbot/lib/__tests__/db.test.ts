import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const TMP_DIR = join(tmpdir(), `dovepaw-db-test-${process.pid}`);

vi.mock("@@/lib/paths", () => ({ DOVEPAW_DIR: TMP_DIR }));
vi.mock("@/lib/memory", () => ({
  getMemoryProvider: vi.fn().mockResolvedValue({
    init: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    buildReadReminder: async () => "",
    buildSaveReminder: () => "",
  }),
}));

const {
  upsertSession,
  setActiveSession,
  getActiveSession,
  listSessions,
  getSessionDetail,
  deleteSession,
  deleteAllSessions,
  setSessionStatus,
  insertSessionEvent,
  readSessionEventsAfter,
  lastSessionEventId,
  SESSION_EVENT_PAGE_SIZE,
  closeStaleSessions,
  getRunningSessions,
  closeDb,
} = await import("../db");

beforeEach(() => mkdirSync(TMP_DIR, { recursive: true }));
afterEach(() => {
  closeDb();
  rmSync(TMP_DIR, { recursive: true, force: true });
});

const base = {
  id: "ctx-1",
  agentId: "test-agent",
  startedAt: "2025-01-01T00:00:00.000Z",
  label: "Test",
  messages: [
    { id: "m1", role: "user" as const, segments: [{ type: "text" as const, content: "hi" }] },
  ],
  progress: [{ message: "Step 1", artifacts: {} }],
};

describe("db", () => {
  it("upsertSession creates a row", () => {
    upsertSession(base);
    expect(getSessionDetail("ctx-1")).not.toBeNull();
  });

  it("upsertSession appends messages on second call", () => {
    upsertSession(base);
    upsertSession({
      ...base,
      messages: [{ id: "m2", role: "assistant" as const, segments: [] }],
      progress: [],
    });
    expect(getSessionDetail("ctx-1")!.messages).toHaveLength(2);
  });

  it("upsertSession deduplicates messages with same content but different id", () => {
    upsertSession(base); // contains message id "m1" with role "user"
    upsertSession({
      ...base,
      messages: [
        {
          id: "m1-duplicate",
          role: "user" as const,
          segments: [{ type: "text" as const, content: "hi" }],
        },
      ],
      progress: [],
    });
    expect(getSessionDetail("ctx-1")!.messages).toHaveLength(1);
  });

  it("upsertSession appends messages with different content", () => {
    upsertSession(base);
    upsertSession({
      ...base,
      messages: [
        {
          id: "m2",
          role: "assistant" as const,
          segments: [{ type: "text" as const, content: "reply" }],
        },
      ],
      progress: [],
    });
    expect(getSessionDetail("ctx-1")!.messages).toHaveLength(2);
  });

  it("upsertSession deduplicates identical progress entries", () => {
    upsertSession(base);
    upsertSession({ ...base, messages: [] }); // same progress entry
    expect(getSessionDetail("ctx-1")!.progress).toHaveLength(1);
  });

  it("upsertSession merges progress entry with same message key when incoming has more artifact keys", () => {
    upsertSession({
      ...base,
      progress: [{ message: "tu-1", artifacts: { "tool-call": "Agent" } }],
    });
    upsertSession({
      ...base,
      messages: [],
      progress: [
        { message: "tu-1", artifacts: { "tool-call": "Agent", label: "Await GSD agent response" } },
      ],
    });
    const progress = getSessionDetail("ctx-1")!.progress;
    expect(progress).toHaveLength(1);
    expect(progress[0].artifacts).toEqual({
      "tool-call": "Agent",
      label: "Await GSD agent response",
    });
  });

  it("upsertSession skips stale progress entry when incoming is a strict subset", () => {
    upsertSession({
      ...base,
      progress: [{ message: "tu-1", artifacts: { "tool-call": "Agent", label: "Done" } }],
    });
    upsertSession({
      ...base,
      messages: [],
      progress: [{ message: "tu-1", artifacts: { "tool-call": "Agent" } }],
    });
    const progress = getSessionDetail("ctx-1")!.progress;
    expect(progress).toHaveLength(1);
    expect(progress[0].artifacts).toEqual({ "tool-call": "Agent", label: "Done" });
  });

  it("setActiveSession / getActiveSession round-trips", () => {
    setActiveSession("agent-a", "ctx-1");
    expect(getActiveSession("agent-a")).toBe("ctx-1");
  });

  it("getActiveSession returns null when not set", () => {
    expect(getActiveSession("unknown")).toBeNull();
  });

  it("setActiveSession null clears entry", () => {
    setActiveSession("agent-a", "ctx-1");
    setActiveSession("agent-a", null);
    expect(getActiveSession("agent-a")).toBeNull();
  });

  it("listSessions returns newest first", () => {
    upsertSession({ ...base, id: "ctx-1", label: "First" });
    upsertSession({ ...base, id: "ctx-2", label: "Second" });
    const sessions = listSessions("test-agent");
    expect(sessions[0].id).toBe("ctx-2");
    expect(sessions).toHaveLength(2);
  });

  it("listSessions returns empty for unknown agent", () => {
    expect(listSessions("nobody")).toEqual([]);
  });

  it("closeStaleSessions marks running rows as cancelled, not done", () => {
    // After a hard crash the next boot must not relabel killed sessions as
    // successful — that loses the actual outcome and confuses history UI.
    upsertSession({ ...base, id: "running-1" });
    setSessionStatus("running-1", "running");
    upsertSession({ ...base, id: "done-1" });
    setSessionStatus("done-1", "done");

    closeStaleSessions();

    expect(getSessionDetail("running-1")?.status).toBe("cancelled");
    expect(getSessionDetail("done-1")?.status).toBe("done");
  });

  it("getRunningSessions returns sessions in running status with agent id", () => {
    upsertSession({ ...base, id: "live-1", agentId: "agent-A" });
    setSessionStatus("live-1", "running");
    upsertSession({ ...base, id: "live-2", agentId: "agent-B" });
    setSessionStatus("live-2", "running");
    upsertSession({ ...base, id: "finished", agentId: "agent-A" });
    setSessionStatus("finished", "done");

    const out = getRunningSessions().toSorted((a, b) => a.id.localeCompare(b.id));
    expect(out).toEqual([
      { id: "live-1", agentId: "agent-A" },
      { id: "live-2", agentId: "agent-B" },
    ]);
  });

  it("deleteSession removes row and clears active_sessions", async () => {
    upsertSession(base);
    setActiveSession("test-agent", "ctx-1");
    await deleteSession("ctx-1");
    expect(getSessionDetail("ctx-1")).toBeNull();
    expect(getActiveSession("test-agent")).toBeNull();
  });

  it("deleteSession calls memory provider's delete for group sessions", async () => {
    const { getMemoryProvider } = await import("@/lib/memory");
    const del = vi.fn().mockResolvedValue(undefined);
    const provider = {
      init: vi.fn(),
      delete: del,
      buildReadReminder: async () => "",
      buildSaveReminder: () => "",
      rosterReadReminder: () => "",
    };
    vi.mocked(getMemoryProvider).mockResolvedValueOnce(provider);
    upsertSession({ ...base, id: "grp-xyz", agentId: "group:Engineering" });
    await deleteSession("grp-xyz");
    expect(del).toHaveBeenCalledWith("grp-xyz", "");
  });

  it("deleteSession does not call delete for non-group sessions", async () => {
    const { getMemoryProvider } = await import("@/lib/memory");
    const del = vi.fn().mockResolvedValue(undefined);
    const provider = {
      init: vi.fn(),
      delete: del,
      buildReadReminder: async () => "",
      buildSaveReminder: () => "",
      rosterReadReminder: () => "",
    };
    vi.mocked(getMemoryProvider).mockResolvedValueOnce(provider);
    upsertSession({ ...base, id: "ctx-1", agentId: "test-agent" });
    await deleteSession("ctx-1");
    expect(del).not.toHaveBeenCalled();
  });

  it("deleteAllSessions removes all sessions across all agents and clears active_sessions", () => {
    upsertSession({ ...base, id: "ctx-1", agentId: "agent-a" });
    upsertSession({ ...base, id: "ctx-2", agentId: "agent-b" });
    upsertSession({ ...base, id: "ctx-3", agentId: "agent-a" });
    setActiveSession("agent-a", "ctx-3");
    setActiveSession("agent-b", "ctx-2");

    deleteAllSessions();

    expect(listSessions("agent-a")).toEqual([]);
    expect(listSessions("agent-b")).toEqual([]);
    expect(getSessionDetail("ctx-1")).toBeNull();
    expect(getSessionDetail("ctx-2")).toBeNull();
    expect(getSessionDetail("ctx-3")).toBeNull();
    expect(getActiveSession("agent-a")).toBeNull();
    expect(getActiveSession("agent-b")).toBeNull();
  });

  describe("setSessionStatus", () => {
    it("updates status from default done to cancelled", () => {
      upsertSession(base);
      setSessionStatus("ctx-1", "cancelled");
      expect(getSessionDetail("ctx-1")!.status).toBe("cancelled");
    });

    it("updates status to running then back to done", () => {
      upsertSession({ ...base, status: "running" });
      expect(getSessionDetail("ctx-1")!.status).toBe("running");
      setSessionStatus("ctx-1", "done");
      expect(getSessionDetail("ctx-1")!.status).toBe("done");
    });
  });

  describe("session_events", () => {
    it("insertSessionEvent returns the new row id and readSessionEventsAfter returns it", () => {
      const id = insertSessionEvent("ctx-1", { type: "text", content: "hello" });
      expect(readSessionEventsAfter("ctx-1", 0)).toEqual([
        { seq: id, event: { type: "text", content: "hello" } },
      ]);
    });

    it("ids keep increasing across sessions and never repeat", () => {
      const a = insertSessionEvent("ctx-1", { type: "text", content: "a" });
      const b = insertSessionEvent("ctx-2", { type: "text", content: "b" });
      const c = insertSessionEvent("ctx-1", { type: "text", content: "c" });
      expect(b).toBeGreaterThan(a);
      expect(c).toBeGreaterThan(b);
    });

    it("ids keep increasing after a session's rows are deleted", async () => {
      const before = insertSessionEvent("ctx-1", { type: "text", content: "a" });
      upsertSession(base);
      await deleteSession("ctx-1");
      const after = insertSessionEvent("ctx-1", { type: "text", content: "b" });
      expect(after).toBeGreaterThan(before);
    });

    it("readSessionEventsAfter filters by cursor and orders by id", () => {
      const a = insertSessionEvent("ctx-1", { type: "text", content: "a" });
      const b = insertSessionEvent("ctx-1", { type: "text", content: "b" });
      const c = insertSessionEvent("ctx-1", { type: "text", content: "c" });
      expect(readSessionEventsAfter("ctx-1", a).map((r) => r.seq)).toEqual([b, c]);
    });

    it("readSessionEventsAfter isolates by session", () => {
      insertSessionEvent("ctx-1", { type: "text", content: "a" });
      insertSessionEvent("ctx-2", { type: "text", content: "z" });
      expect(readSessionEventsAfter("ctx-1", 0).map((r) => r.event)).toEqual([
        { type: "text", content: "a" },
      ]);
    });

    it("readSessionEventsAfter returns at most one page", () => {
      for (let i = 0; i < SESSION_EVENT_PAGE_SIZE + 5; i++) {
        insertSessionEvent("ctx-1", { type: "text", content: String(i) });
      }
      const first = readSessionEventsAfter("ctx-1", 0);
      expect(first).toHaveLength(SESSION_EVENT_PAGE_SIZE);
      expect(readSessionEventsAfter("ctx-1", first.at(-1)!.seq)).toHaveLength(5);
    });

    it("lastSessionEventId returns the latest id, or 0 with no events", () => {
      expect(lastSessionEventId("ctx-1")).toBe(0);
      insertSessionEvent("ctx-1", { type: "text", content: "a" });
      const last = insertSessionEvent("ctx-1", { type: "text", content: "b" });
      expect(lastSessionEventId("ctx-1")).toBe(last);
    });

    it("deleteSession removes the session's events", async () => {
      upsertSession(base);
      insertSessionEvent("ctx-1", { type: "text", content: "a" });
      insertSessionEvent("ctx-2", { type: "text", content: "keep" });
      await deleteSession("ctx-1");
      expect(readSessionEventsAfter("ctx-1", 0)).toHaveLength(0);
      expect(readSessionEventsAfter("ctx-2", 0)).toHaveLength(1);
    });

    it("deleteAllSessions removes every event", () => {
      insertSessionEvent("ctx-1", { type: "text", content: "a" });
      insertSessionEvent("ctx-2", { type: "text", content: "b" });
      deleteAllSessions();
      expect(readSessionEventsAfter("ctx-1", 0)).toHaveLength(0);
      expect(readSessionEventsAfter("ctx-2", 0)).toHaveLength(0);
    });
  });

  describe("turnStartSeq", () => {
    it("is 0 for a session with no finished turn", () => {
      upsertSession({ ...base, status: "running" });
      insertSessionEvent("ctx-1", { type: "text", content: "streaming" });
      expect(getSessionDetail("ctx-1")!.turnStartSeq).toBe(0);
    });

    it("points at the last done or cancelled event so replay starts at the running turn", () => {
      upsertSession({ ...base, status: "running" });
      insertSessionEvent("ctx-1", { type: "text", content: "turn 1" });
      insertSessionEvent("ctx-1", { type: "done" });
      insertSessionEvent("ctx-1", { type: "text", content: "turn 2" });
      const cancelled = insertSessionEvent("ctx-1", { type: "cancelled" });
      insertSessionEvent("ctx-1", { type: "text", content: "turn 3" });
      expect(getSessionDetail("ctx-1")!.turnStartSeq).toBe(cancelled);
    });
  });

  describe("session_events migration", () => {
    it("moves rows from the old (session_id, seq) table into the id-keyed log in order", async () => {
      closeDb();
      const Database = (await import("better-sqlite3")).default;
      const legacy = new Database(join(TMP_DIR, "dovepaw.db"));
      legacy.exec(`
        CREATE TABLE session_events (
          session_id TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
          created_at TEXT NOT NULL, PRIMARY KEY (session_id, seq)
        );
        INSERT INTO session_events VALUES ('ctx-1', 2, '{"type":"text","content":"b"}', 't');
        INSERT INTO session_events VALUES ('ctx-1', 1, '{"type":"text","content":"a"}', 't');
      `);
      legacy.close();

      const rows = readSessionEventsAfter("ctx-1", 0);
      expect(rows.map((r) => r.event)).toEqual([
        { type: "text", content: "a" },
        { type: "text", content: "b" },
      ]);
      expect(insertSessionEvent("ctx-1", { type: "done" })).toBeGreaterThan(rows[1]!.seq);
    });
  });
});
