import Database from "better-sqlite3";
import { z } from "zod";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DOVEPAW_DIR } from "@@/lib/paths";
import { sessionMessageSchema } from "@/lib/message-types";
import type { SessionMessage } from "@/lib/message-types";
import { mergeProgress } from "@/lib/progress";
import type { ProgressEntry } from "@/lib/progress";
import { getMemoryProvider } from "@/lib/memory";

const sessionMessageArraySchema = z.array(sessionMessageSchema);
const progressEntrySchema = z.object({
  message: z.string(),
  artifacts: z.record(z.string(), z.string()),
});
const progressEntryArraySchema = z.array(progressEntrySchema);

export type { SessionMessage };

export type SessionStatus = "running" | "done" | "cancelled";

function isSessionStatus(value: string): value is SessionStatus {
  return value === "running" || value === "done" || value === "cancelled";
}

function toSessionStatus(value: string): SessionStatus {
  return isSessionStatus(value) ? value : "done";
}

export interface SessionInfo {
  id: string;
  agentId: string;
  startedAt: string;
  label: string;
  status: SessionStatus;
}

export interface SessionDetail {
  id: string;
  agentId: string;
  startedAt: string;
  label: string;
  messages: SessionMessage[];
  progress: ProgressEntry[];
  /** Event-log id the running turn's replay starts after (0 replays from the start). */
  turnStartSeq: number;
  status: SessionStatus;
}

export interface UpsertSessionArgs {
  id: string;
  agentId: string;
  startedAt: string;
  label: string;
  messages: SessionMessage[];
  progress: ProgressEntry[];
  subagentSessionId?: string;
  workspacePath?: string;
  status?: SessionStatus;
  senderAgentId?: string;
}

export interface SessionResumable {
  subagentSessionId: string;
  workspacePath: string;
  startedAt: string;
  label: string;
}

let dbInstance: Database.Database | null = null;

export function closeDb(): void {
  dbInstance?.close();
  dbInstance = null;
}

function getDb(): Database.Database {
  if (dbInstance) return dbInstance;
  mkdirSync(DOVEPAW_DIR, { recursive: true });
  dbInstance = new Database(join(DOVEPAW_DIR, "dovepaw.db"));
  dbInstance.pragma("journal_mode = WAL");
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id                      TEXT PRIMARY KEY,
      agent_id                TEXT NOT NULL,
      started_at              TEXT NOT NULL,
      label                   TEXT NOT NULL,
      messages                TEXT NOT NULL DEFAULT '[]',
      progress                TEXT NOT NULL DEFAULT '[]',
      updated_at              TEXT NOT NULL,
      subagent_session_id     TEXT,
      workspace_path          TEXT,
      orchestrator_session_id TEXT,
      subagent_a2a_context_id TEXT
    );
    CREATE TABLE IF NOT EXISTS active_sessions (
      agent_id    TEXT PRIMARY KEY,
      context_id  TEXT
    );
    CREATE TABLE IF NOT EXISTS dove_agent_contexts (
      orchestrator_session_id TEXT NOT NULL,
      manifest_key            TEXT NOT NULL,
      subagent_a2a_context_id TEXT NOT NULL,
      PRIMARY KEY (orchestrator_session_id, manifest_key)
    );
  `);
  ensureSessionEventsTable(dbInstance);
  const pragmaResult = dbInstance.pragma("table_info(sessions)");
  const cols = Array.isArray(pragmaResult)
    ? pragmaResult.filter(
        (c): c is { name: string } => typeof c === "object" && c !== null && "name" in c,
      )
    : [];
  if (!cols.some((c) => c.name === "status")) {
    dbInstance.exec("ALTER TABLE sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'done'");
  }
  if (!cols.some((c) => c.name === "sender_agent_id")) {
    dbInstance.exec("ALTER TABLE sessions ADD COLUMN sender_agent_id TEXT");
  }
  if (!cols.some((c) => c.name === "group_message")) {
    dbInstance.exec("ALTER TABLE sessions ADD COLUMN group_message TEXT");
  }
  return dbInstance;
}

const SESSION_EVENTS_DDL = `
  CREATE TABLE IF NOT EXISTS session_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT    NOT NULL,
    payload     TEXT    NOT NULL,
    created_at  TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_events_session ON session_events (session_id, id);
`;

function tableColumns(db: Database.Database, table: string): string[] {
  return db
    .prepare("SELECT name FROM pragma_table_info(?)")
    .pluck()
    .all(table)
    .filter((name): name is string => typeof name === "string");
}

function ensureSessionEventsTable(db: Database.Database): void {
  if (!tableColumns(db, "session_events").includes("seq")) {
    db.exec(SESSION_EVENTS_DDL);
    return;
  }
  db.transaction(() => {
    db.exec("ALTER TABLE session_events RENAME TO session_events_legacy");
    db.exec(SESSION_EVENTS_DDL);
    db.exec(`
      INSERT INTO session_events (session_id, payload, created_at)
      SELECT session_id, payload, created_at FROM session_events_legacy
      ORDER BY session_id, seq
    `);
    db.exec("DROP TABLE session_events_legacy");
  })();
}

function messageContentKey(m: SessionMessage): string {
  return `${m.role}:${JSON.stringify(m.segments)}`;
}

function mergeMessages(existing: SessionMessage[], incoming: SessionMessage[]): SessionMessage[] {
  const incomingById = new Map(incoming.map((m) => [m.id, m]));
  const merged = existing.map((m) => incomingById.get(m.id) ?? m);
  const existingIds = new Set(existing.map((m) => m.id));
  const existingKeys = new Set(existing.map(messageContentKey));
  return [
    ...merged,
    ...incoming.filter((m) => !existingIds.has(m.id) && !existingKeys.has(messageContentKey(m))),
  ];
}

export function upsertSession(args: UpsertSessionArgs): void {
  const db = getDb();
  const now = new Date().toISOString();
  const existing = db
    .prepare<[string], { messages: string; progress: string }>(
      "SELECT messages, progress FROM sessions WHERE id = ?",
    )
    .get(args.id);

  const existingMsgs: SessionMessage[] = existing
    ? sessionMessageArraySchema.parse(JSON.parse(existing.messages))
    : [];
  const existingProgress: ProgressEntry[] = existing
    ? progressEntryArraySchema.parse(JSON.parse(existing.progress))
    : [];

  const mergedMsgs = mergeMessages(existingMsgs, args.messages);
  const mergedProgress = mergeProgress(existingProgress, args.progress);

  const orchestratorSessionId = args.agentId === "dove" ? args.id : null;
  const subagentA2aContextId = args.agentId === "dove" ? null : args.id;

  db.prepare(`
    INSERT INTO sessions (id, agent_id, started_at, label, messages, progress, updated_at,
                          subagent_session_id, workspace_path,
                          orchestrator_session_id, subagent_a2a_context_id, status,
                          sender_agent_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      messages                = excluded.messages,
      progress                = excluded.progress,
      updated_at              = excluded.updated_at,
      subagent_session_id     = COALESCE(excluded.subagent_session_id, sessions.subagent_session_id),
      workspace_path          = COALESCE(excluded.workspace_path, sessions.workspace_path),
      orchestrator_session_id = COALESCE(sessions.orchestrator_session_id, excluded.orchestrator_session_id),
      subagent_a2a_context_id = COALESCE(sessions.subagent_a2a_context_id, excluded.subagent_a2a_context_id),
      status                  = COALESCE(excluded.status, sessions.status),
      sender_agent_id         = COALESCE(sessions.sender_agent_id, excluded.sender_agent_id)
  `).run(
    args.id,
    args.agentId,
    args.startedAt,
    args.label,
    JSON.stringify(mergedMsgs),
    JSON.stringify(mergedProgress),
    now,
    args.subagentSessionId ?? null,
    args.workspacePath ?? null,
    orchestratorSessionId,
    subagentA2aContextId,
    args.status ?? "done",
    args.senderAgentId ?? null,
  );
}

export function setActiveSession(agentId: string, contextId: string | null): void {
  getDb()
    .prepare(`
      INSERT INTO active_sessions (agent_id, context_id) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET context_id = excluded.context_id
    `)
    .run(agentId, contextId);
}

export function getActiveSession(agentId: string): string | null {
  const row = getDb()
    .prepare<[string], { context_id: string | null }>(
      "SELECT context_id FROM active_sessions WHERE agent_id = ?",
    )
    .get(agentId);
  return row?.context_id ?? null;
}

export function getSessionStatus(id: string): SessionStatus | null {
  const row = getDb()
    .prepare<[string], { status: string }>("SELECT status FROM sessions WHERE id = ?")
    .get(id);
  return row ? toSessionStatus(row.status) : null;
}

export function setSessionStatus(id: string, status: SessionStatus): void {
  getDb().prepare("UPDATE sessions SET status = ? WHERE id = ?").run(status, id);
}

export function closeStaleSessions(): void {
  // Mark orphans as cancelled — they were killed mid-flight by a crash or
  // hard restart; relabelling them as 'done' would falsely report success.
  getDb().prepare("UPDATE sessions SET status = 'cancelled' WHERE status = 'running'").run();
}

/** Returns all sessions currently in 'running' status, as { id, agentId } pairs. */
export function getRunningSessions(): Array<{ id: string; agentId: string }> {
  return getDb()
    .prepare<[], { id: string; agent_id: string }>(
      "SELECT id, agent_id FROM sessions WHERE status = 'running'",
    )
    .all()
    .map((r) => ({ id: r.id, agentId: r.agent_id }));
}

/** Appends an event to the session's event log and returns its id, which never resets. */
export function insertSessionEvent(sessionId: string, payload: unknown): number {
  const result = getDb()
    .prepare("INSERT INTO session_events (session_id, payload, created_at) VALUES (?, ?, ?)")
    .run(sessionId, JSON.stringify(payload), new Date().toISOString());
  return Number(result.lastInsertRowid);
}

export const SESSION_EVENT_PAGE_SIZE = 500;

/** Reads up to one page of a session's events with id > afterSeq, oldest first. */
export function readSessionEventsAfter(
  sessionId: string,
  afterSeq: number,
): Array<{ seq: number; event: unknown }> {
  return getDb()
    .prepare<[string, number, number], { id: number; payload: string }>(
      "SELECT id, payload FROM session_events WHERE session_id = ? AND id > ? ORDER BY id LIMIT ?",
    )
    .all(sessionId, afterSeq, SESSION_EVENT_PAGE_SIZE)
    .map((r) => ({ seq: r.id, event: JSON.parse(r.payload) as unknown }));
}

export function lastSessionEventId(sessionId: string): number {
  const row = getDb()
    .prepare<[string], { id: number | null }>(
      "SELECT MAX(id) AS id FROM session_events WHERE session_id = ?",
    )
    .get(sessionId);
  return row?.id ?? 0;
}

/** Id of the session's last done/cancelled event, i.e. where the current turn's events begin. */
export function lastTerminalSessionEventId(sessionId: string): number {
  const row = getDb()
    .prepare<[string], { id: number | null }>(
      `SELECT MAX(id) AS id FROM session_events
       WHERE session_id = ? AND json_extract(payload, '$.type') IN ('done', 'cancelled')`,
    )
    .get(sessionId);
  return row?.id ?? 0;
}

export function setGroupMessage(sessionId: string, text: string): void {
  getDb().prepare("UPDATE sessions SET group_message = ? WHERE id = ?").run(text, sessionId);
}

export interface GroupMessage {
  id: string;
  agentId: string;
  startedAt: string;
  groupMessage: string;
}

export function getGroupMessages(agentIds: string[]): GroupMessage[] {
  if (agentIds.length === 0) return [];
  const placeholders = agentIds.map(() => "?").join(", ");
  return getDb()
    .prepare<string[], { id: string; agent_id: string; started_at: string; group_message: string }>(
      `SELECT id, agent_id, started_at, group_message
       FROM sessions
       WHERE agent_id IN (${placeholders}) AND group_message IS NOT NULL
       ORDER BY updated_at ASC`,
    )
    .all(...agentIds)
    .map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      startedAt: r.started_at,
      groupMessage: r.group_message,
    }));
}

export function setOrchestratorAgentContext(
  orchestratorSessionId: string,
  manifestKey: string,
  subagentA2aContextId: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO dove_agent_contexts (orchestrator_session_id, manifest_key, subagent_a2a_context_id)
       VALUES (?, ?, ?)
       ON CONFLICT(orchestrator_session_id, manifest_key) DO UPDATE SET
         subagent_a2a_context_id = excluded.subagent_a2a_context_id`,
    )
    .run(orchestratorSessionId, manifestKey, subagentA2aContextId);
}

export function getOrchestratorAgentContexts(orchestratorSessionId: string): Map<string, string> {
  const rows = getDb()
    .prepare<[string], { manifest_key: string; subagent_a2a_context_id: string }>(
      "SELECT manifest_key, subagent_a2a_context_id FROM dove_agent_contexts WHERE orchestrator_session_id = ?",
    )
    .all(orchestratorSessionId);
  return new Map(rows.map((r) => [r.manifest_key, r.subagent_a2a_context_id]));
}

export function deleteOrchestratorAgentContexts(orchestratorSessionId: string): void {
  getDb()
    .prepare("DELETE FROM dove_agent_contexts WHERE orchestrator_session_id = ?")
    .run(orchestratorSessionId);
}

export function getSessionResumable(id: string, agentId: string): SessionResumable | null {
  const row = getDb()
    .prepare<
      [string, string],
      {
        subagent_session_id: string | null;
        workspace_path: string | null;
        started_at: string;
        label: string;
      }
    >(
      "SELECT subagent_session_id, workspace_path, started_at, label FROM sessions WHERE id = ? AND agent_id = ?",
    )
    .get(id, agentId);
  if (!row?.subagent_session_id || !row.workspace_path) return null;
  return {
    subagentSessionId: row.subagent_session_id,
    workspacePath: row.workspace_path,
    startedAt: row.started_at,
    label: row.label,
  };
}

export function listSessions(agentId: string): SessionInfo[] {
  return getDb()
    .prepare<
      [string],
      { id: string; agent_id: string; started_at: string; label: string; status: string }
    >(
      "SELECT id, agent_id, started_at, label, status FROM sessions WHERE agent_id = ? ORDER BY started_at DESC, rowid DESC",
    )
    .all(agentId)
    .map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      startedAt: r.started_at,
      label: r.label,
      status: toSessionStatus(r.status),
    }));
}

export function getSessionDetail(id: string): SessionDetail | null {
  const db = getDb();
  const row = db
    .prepare<
      [string],
      {
        id: string;
        agent_id: string;
        started_at: string;
        label: string;
        messages: string;
        progress: string;
        status: string;
        sender_agent_id: string | null;
      }
    >(
      "SELECT id, agent_id, started_at, label, messages, progress, status, sender_agent_id FROM sessions WHERE id = ?",
    )
    .get(id);
  if (!row) return null;

  const senderAgentId = row.sender_agent_id ?? undefined;
  const messages = sessionMessageArraySchema
    .parse(JSON.parse(row.messages))
    .map((m) => (senderAgentId && m.role === "user" ? Object.assign({}, m, { senderAgentId }) : m));

  return {
    id: row.id,
    agentId: row.agent_id,
    startedAt: row.started_at,
    label: row.label,
    messages,
    progress: progressEntryArraySchema.parse(JSON.parse(row.progress)),
    turnStartSeq: lastTerminalSessionEventId(row.id),
    status: toSessionStatus(row.status),
  };
}

export function getSessionWorkspacePath(id: string): string | null {
  const row = getDb()
    .prepare<[string], { workspace_path: string | null }>(
      "SELECT workspace_path FROM sessions WHERE id = ?",
    )
    .get(id);
  return row?.workspace_path ?? null;
}

export function getGroupSessionInfo(id: string): { agentId: string; workspacePath: string } | null {
  const row = getDb()
    .prepare<[string], { agent_id: string; workspace_path: string | null }>(
      "SELECT agent_id, workspace_path FROM sessions WHERE id = ?",
    )
    .get(id);
  if (!row?.workspace_path) return null;
  return { agentId: row.agent_id, workspacePath: row.workspace_path };
}

export function getAllSessionWorkspacePaths(): string[] {
  const rows = getDb()
    .prepare<[], { workspace_path: string | null }>("SELECT workspace_path FROM sessions")
    .all();
  return rows.map((r) => r.workspace_path).filter((p): p is string => p !== null);
}

export async function deleteSession(id: string): Promise<void> {
  const db = getDb();
  // Read agent_id + workspace_path before the row is gone so we can decide
  // whether to fire memory-provider cleanup for a group session.
  const row = db
    .prepare<[string], { agent_id: string; workspace_path: string | null }>(
      "SELECT agent_id, workspace_path FROM sessions WHERE id = ?",
    )
    .get(id);

  db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  db.prepare("DELETE FROM session_events WHERE session_id = ?").run(id);
  db.prepare("UPDATE active_sessions SET context_id = NULL WHERE context_id = ?").run(id);
  // Cascade to dove_agent_contexts: remove rows where this session was either the
  // orchestrator (Dove session deleted) or the subagent target (subagent session deleted).
  db.prepare("DELETE FROM dove_agent_contexts WHERE orchestrator_session_id = ?").run(id);
  db.prepare("DELETE FROM dove_agent_contexts WHERE subagent_a2a_context_id = ?").run(id);

  if (row?.agent_id.startsWith("group:")) {
    const provider = await getMemoryProvider();
    await provider.delete(id, row.workspace_path ?? "");
  }
}

export function deleteAllSessions(): void {
  const db = getDb();
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM session_events").run();
  db.prepare("UPDATE active_sessions SET context_id = NULL").run();
  db.prepare("DELETE FROM dove_agent_contexts").run();
}
