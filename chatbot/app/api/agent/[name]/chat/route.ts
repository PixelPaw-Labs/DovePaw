/**
 * Direct subagent chat route — POST → SSE
 *
 * Starts the A2A task, then answers with the session's event log (replay + live
 * tail). The A2A executor relays every chat event into that log, so the browser
 * reads one ordered, numbered stream it can resume after a disconnect. This route
 * only adds workflow progress snapshots and the cancel/error terminal events.
 */

import consola from "consola";
import { readAgentsConfig } from "@@/lib/agents-config";
import { readPortsManifest } from "@/a2a/lib/ports-manifest";
import { makeProgressSender, type ChatSseEvent } from "@/lib/chat-sse";
import {
  startAgentStream,
  streamCollect,
  resolveAgentPort,
  createAgentClient,
} from "@/lib/a2a-client";
import { CancelTaskRequest } from "@a2a-js/sdk";
import { publishSessionEvent } from "@/lib/session-events";
import { sessionEventStream, SSE_HEADERS } from "@/lib/session-stream";
import {
  deleteSession,
  getSessionStatus,
  getSessionWorkspacePath,
  lastSessionEventId,
  setSessionStatus,
  upsertSession,
} from "@/lib/db";
import { restoreAgentWorkspace } from "@/a2a/lib/workspace";
import { z } from "zod";

const chatRequestSchema = z.object({
  message: z.string(),
  sessionId: z.string().nullable(), // contextId from a previous response; null on first message
  senderAgentId: z.string().optional(),
});

export const maxDuration = 86400;

const activeControllers = new Map<string, AbortController>();

function errorResponse(content: string): Response {
  const events: ChatSseEvent[] = [{ type: "error", content }, { type: "done" }];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: SSE_HEADERS,
  });
}

type AgentStream = NonNullable<Awaited<ReturnType<typeof startAgentStream>>>["stream"];

async function followAgentStream(
  contextId: string,
  stream: AgentStream,
  controller: AbortController,
): Promise<void> {
  const publish = (event: ChatSseEvent) => publishSessionEvent(contextId, event);
  const onSnapshot = makeProgressSender(publish);
  try {
    for await (const event of streamCollect(stream)) {
      if (event.kind === "snapshot") onSnapshot(event.result);
    }
    if (controller.signal.aborted) {
      setSessionStatus(contextId, "cancelled");
      publish({ type: "cancelled" });
    } else {
      setSessionStatus(contextId, "done");
    }
  } catch (err) {
    if (controller.signal.aborted) {
      setSessionStatus(contextId, "cancelled");
      publish({ type: "cancelled" });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    consola.error("Error in agent chat stream:", msg);
    setSessionStatus(contextId, "done");
    publish({ type: "error", content: msg });
    publish({ type: "done" });
  } finally {
    activeControllers.delete(contextId);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;

  const agent = (await readAgentsConfig()).find((a) => a.name === name);
  if (!agent) {
    return Response.json({ error: `Agent '${name}' not found` }, { status: 404 });
  }

  const manifest = readPortsManifest();
  if (!manifest) {
    return Response.json(
      { error: "A2A servers not running — start them with: npm run servers" },
      { status: 503 },
    );
  }

  const portValue = (manifest as Record<string, unknown>)[agent.manifestKey];
  if (typeof portValue !== "number") {
    return Response.json(
      { error: `No port found for agent '${name}' — restart servers` },
      { status: 503 },
    );
  }

  const { message, sessionId, senderAgentId } = chatRequestSchema.parse(await request.json());

  // Read the turn's starting point before the task exists, so no relayed event can slip past it.
  const after = sessionId ? lastSessionEventId(sessionId) : 0;

  // The A2A task outlives the browser connection; only DELETE { method: "stop" } cancels it.
  const subprocessController = new AbortController();
  let handle: Awaited<ReturnType<typeof startAgentStream>> = null;
  try {
    handle = await startAgentStream(
      portValue,
      message,
      subprocessController.signal,
      sessionId ?? undefined,
      undefined,
      { directUserChat: true },
    );
  } catch (err) {
    consola.error("Failed to start agent chat:", err);
  }
  if (!handle) return errorResponse("Failed to start agent task");

  const { stream, contextId } = handle;
  activeControllers.set(contextId, subprocessController);
  upsertSession({
    id: contextId,
    agentId: name,
    startedAt: new Date().toISOString(),
    label: message.slice(0, 60) || "Session",
    messages: [
      { id: crypto.randomUUID(), role: "user", segments: [{ type: "text", content: message }] },
    ],
    progress: [],
    status: "running",
    senderAgentId,
  });

  let following = true;
  void followAgentStream(contextId, stream, subprocessController).finally(() => {
    following = false;
  });

  return new Response(
    sessionEventStream({
      sessionId: contextId,
      after,
      signal: request.signal,
      isLive: () => following || getSessionStatus(contextId) === "running",
      initialEvents: [{ type: "session", sessionId: contextId }],
    }),
    { headers: SSE_HEADERS },
  );
}

export async function DELETE(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const { sessionId, method } = z
    .object({ sessionId: z.string(), method: z.enum(["stop", "delete"]).default("delete") })
    .parse(await request.json());

  // Abort in-flight session subprocess (if currently running in THIS Next.js process).
  // Misses for launchd-triggered scheduled runs — those tasks live on the A2A server
  // but never registered an AbortController with the chat route. Fall through to the
  // A2A cancelTask call below so STOP works for both origins.
  activeControllers.get(sessionId)?.abort();

  // Cancel the task on the A2A server directly. For chat-POST sessions this is a
  // duplicate of the abort cascade above (idempotent). For launchd-triggered sessions
  // it is the ONLY path that actually aborts the in-flight executor.
  const agentForCancel = (await readAgentsConfig()).find((a) => a.name === name);
  if (agentForCancel) {
    const portValue = resolveAgentPort(agentForCancel.manifestKey);
    if (portValue !== null) {
      try {
        const client = await createAgentClient(portValue);
        await client.cancelTask(CancelTaskRequest.fromJSON({ id: sessionId }));
      } catch {
        /* server unreachable or task already finished — STOP is best-effort */
      }
    }
  }

  if (method === "stop") {
    // User-initiated cancel: keep session in history, mark as cancelled
    setSessionStatus(sessionId, "cancelled");
    return Response.json({ ok: true });
  }

  // "delete" mode: remove from A2A executor state, DB, and workspace directory
  const workspacePath = getSessionWorkspacePath(sessionId);

  const agent = (await readAgentsConfig()).find((a) => a.name === name);
  if (agent) {
    const portValue = resolveAgentPort(agent.manifestKey);
    if (portValue !== null) {
      await fetch(`http://localhost:${portValue}/session/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contextId: sessionId }),
      }).catch(() => {});
    }
  }
  await deleteSession(sessionId);
  if (workspacePath) await restoreAgentWorkspace(workspacePath).cleanup();

  return Response.json({ ok: true });
}
