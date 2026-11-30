"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import type { ChatSsePermission, ChatSseQuestion } from "@/lib/chat-sse";
import type { ChatMessage } from "./use-messages";
import {
  agentChatUrl,
  activeSessionUrl,
  sessionDetailUrl,
  agentSessionsUrl,
  type AgentId,
} from "@/lib/agent-api-urls";
import { useTextAnimation } from "./use-text-animation";
import { processActiveStreamEvent } from "./process-stream-event";
import { parseSessions } from "./use-agent-sessions";
import { readSseStream } from "./read-sse-stream";
import { eventSeq, followSessionStream } from "./follow-session-stream";
import {
  activeSessionResponseSchema,
  fetchSessionDetail,
  type SessionStatus,
} from "./session-api-client";

export type { SessionStatus };

// ─── useChatSession ───────────────────────────────────────────────────────────

/**
 * Unified session hook replacing useSessionRegistry + useDoveSession + useAgentSession.
 * Manages a single session for the given agentId (Dove or non-Dove).
 */
export function useChatSession(agentId: AgentId) {
  // ─── State ────────────────────────────────────────────────────────────────────
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [pendingPermissions, setPendingPermissions] = useState<ChatSsePermission[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<ChatSseQuestion[]>([]);
  const [pendingQueue, setPendingQueue] = useState<string[]>([]);
  const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null);

  // ─── Refs ─────────────────────────────────────────────────────────────────────
  const abortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const lastSeqRef = useRef(0);
  const isLoadingRef = useRef(false);
  const assistantIdRef = useRef<string | null>(null);
  const pendingToolNameRef = useRef<string | null>(null);
  const pendingQueueRef = useRef<string[]>([]);

  // Keep refs in sync with state
  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);

  // ─── updateActiveMessages (stable callback referencing setMessages) ────────────
  const updateActiveMessages = useCallback((updater: (prev: ChatMessage[]) => ChatMessage[]) => {
    setMessages((prev) => updater(prev));
  }, []);

  // ─── Animation ────────────────────────────────────────────────────────────────
  const animation = useTextAnimation((id, content) => {
    updateActiveMessages((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        const segs = [...m.segments];
        let lastTextIdx = -1;
        for (let i = segs.length - 1; i >= 0; i--) {
          if (segs[i].type === "text") {
            lastTextIdx = i;
            break;
          }
        }
        if (lastTextIdx === -1)
          return Object.assign({}, m, { segments: [...segs, { type: "text" as const, content }] });
        const updated = [...segs];
        updated[lastTextIdx] = { type: "text" as const, content };
        return Object.assign({}, m, { segments: updated });
      }),
    );
  });

  // ─── Stream event context (matches StreamEventContext interface) ───────────────
  const streamCtx = {
    updateActiveMessages,
    animation,
    pendingToolNameRef,
    setPendingPermissions,
    setPendingQuestions,
    setPromptSuggestion,
  };

  // ─── connectStream ────────────────────────────────────────────────────────────
  /**
   * Rebuild a running turn by replaying its events from the session log after
   * `after`, then follow it live until done/cancelled. The assistant bubble is
   * added on the first event that renders into it, so a turn that has produced
   * nothing yet doesn't show "(no response)".
   */
  const connectStream = useCallback(
    (sessionId: string, after: number) => {
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      animation.reset();

      const assistantId = crypto.randomUUID();
      assistantIdRef.current = assistantId;
      lastSeqRef.current = after;
      let messageReady = false;

      void (async () => {
        try {
          await followSessionStream({
            sessionId,
            after,
            signal: abort.signal,
            onEvent: (event) => {
              const seq = eventSeq(event);
              if (seq !== undefined) lastSeqRef.current = seq;
              if (event.type === "session") {
                sessionIdRef.current = event.sessionId;
                setCurrentSessionId(event.sessionId);
                return;
              }
              if (
                !messageReady &&
                (event.type === "text" ||
                  event.type === "thinking" ||
                  event.type === "tool_call" ||
                  (event.type === "done" && Boolean(event.content)))
              ) {
                messageReady = true;
                setMessages((prev) => [
                  ...prev,
                  {
                    id: assistantId,
                    role: "assistant" as const,
                    segments: [{ type: "text" as const, content: "" }],
                    isLoading: true,
                    agentId,
                  },
                ]);
              }
              if (messageReady || event.type === "permission" || event.type === "question") {
                processActiveStreamEvent(event, assistantId, streamCtx, {
                  onDone: () => setIsLoading(false),
                  onCancelled: () => setIsLoading(false),
                });
              }
            },
          });
        } catch (err: unknown) {
          if (err instanceof Error && err.name === "AbortError") return;
        } finally {
          animation.flush(assistantId);
          // Only clear loading if this stream is still the active one.
          if (abortRef.current === abort) {
            setIsLoading(false);
            abortRef.current = null;
          }
        }
      })();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- animation and streamCtx are stable
    [agentId, animation],
  );

  // ─── sendMessage ──────────────────────────────────────────────────────────────
  const sendMessage = useCallback(
    async (content: string) => {
      const trimmed = content.trim();
      if (!trimmed) return;

      if (isLoadingRef.current) {
        const next = [...pendingQueueRef.current, trimmed];
        pendingQueueRef.current = next;
        setPendingQueue(next);
        return;
      }

      abortRef.current?.abort();
      animation.reset();
      setPendingPermissions([]);
      setPendingQuestions([]);
      setPromptSuggestion(null);

      const abort = new AbortController();
      abortRef.current = abort;

      const assistantId = crypto.randomUUID();
      assistantIdRef.current = assistantId;

      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: "user" as const,
          segments: [{ type: "text" as const, content: trimmed }],
        },
        {
          id: assistantId,
          role: "assistant" as const,
          segments: [{ type: "text" as const, content: "" }],
          isLoading: true,
          agentId,
        },
      ]);
      setIsLoading(true);

      const endpoint = agentChatUrl(agentId);
      lastSeqRef.current = 0;
      let finished = false;
      const onEvent = (event: Parameters<typeof processActiveStreamEvent>[0]) => {
        if (abort.signal.aborted) return;
        const seq = eventSeq(event);
        if (seq !== undefined) {
          if (seq <= lastSeqRef.current) return;
          lastSeqRef.current = seq;
        }
        if (event.type === "session") {
          sessionIdRef.current = event.sessionId;
          setCurrentSessionId(event.sessionId);
          return;
        }
        if (event.type === "done" || event.type === "cancelled") finished = true;
        processActiveStreamEvent(event, assistantId, streamCtx, {
          onDone: () => setIsLoading(false),
          onCancelled: () => setIsLoading(false),
        });
      };

      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: trimmed, sessionId: sessionIdRef.current }),
          signal: abort.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        let dropped: unknown = null;
        try {
          await readSseStream(response.body!, onEvent);
        } catch (err: unknown) {
          if (abort.signal.aborted) throw err;
          dropped = err;
        }
        // The connection ended before the turn did: pick up from the last seen event.
        const sessionId = sessionIdRef.current;
        if (!finished && sessionId) {
          await followSessionStream({
            sessionId,
            after: lastSeqRef.current,
            signal: abort.signal,
            onEvent,
          });
        } else if (dropped) {
          throw dropped;
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") return;
        const msg = err instanceof Error ? err.message : String(err);
        animation.flush(assistantId);
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== assistantId) return m;
            const segs = [...m.segments];
            let lastTextIdx = -1;
            for (let i = segs.length - 1; i >= 0; i--) {
              if (segs[i].type === "text") {
                lastTextIdx = i;
                break;
              }
            }
            if (lastTextIdx >= 0)
              segs[lastTextIdx] = {
                type: "text" as const,
                content: `⚠️ Connection error: ${msg}`,
              };
            return Object.assign({}, m, {
              segments: segs,
              isLoading: false,
              isProcessStreaming: false,
            });
          }),
        );
      } finally {
        animation.flush(assistantId);
        if (abortRef.current === abort) {
          setIsLoading(false);
          abortRef.current = null;
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- animation and streamCtx are stable
    [agentId, animation],
  );

  // ─── cancelMessage ────────────────────────────────────────────────────────────
  const cancelMessage = useCallback(() => {
    const sessionId = sessionIdRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    pendingQueueRef.current = [];
    setPendingQueue([]);
    animation.flush(assistantIdRef.current ?? "");
    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantIdRef.current
          ? Object.assign({}, m, { isLoading: false, isCancelled: true })
          : m,
      ),
    );
    setIsLoading(false);
    if (sessionId) {
      // Non-blocking: the UI cancel has already happened. But surface failures
      // so server-side state inconsistency (subprocess still running because
      // the DELETE never reached the route) is observable.
      fetch(agentChatUrl(agentId), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, method: "stop" }),
      }).catch((err) => {
        console.warn("[cancelMessage] DELETE failed — server-side cancel may not have run:", err);
      });
    }
  }, [agentId, animation]);

  // ─── newSession ───────────────────────────────────────────────────────────────
  const newSession = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    sessionIdRef.current = null;
    lastSeqRef.current = 0;
    pendingQueueRef.current = [];
    setPendingQueue([]);
    setMessages([]);
    setIsLoading(false);
    setCurrentSessionId(null);
    setPendingPermissions([]);
    setPendingQuestions([]);
    setPromptSuggestion(null);
    void fetch(activeSessionUrl(agentId), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: null }),
    });
  }, [agentId]);

  // ─── deleteSession ────────────────────────────────────────────────────────────
  const deleteSession = useCallback(
    async (id: string) => {
      try {
        await fetch(agentChatUrl(agentId), {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: id }),
        });
      } catch (err) {
        console.warn("[deleteSession] Failed to delete session on server:", err);
      }
      if (sessionIdRef.current === id) {
        abortRef.current?.abort();
        abortRef.current = null;
        sessionIdRef.current = null;
        setMessages([]);
        setIsLoading(false);
        setCurrentSessionId(null);
      }
    },
    [agentId],
  );

  // ─── resumeRunningSession ─────────────────────────────────────────────────────
  // The saved assistant text for a running turn is partial, so drop it and replay
  // the whole turn from the event log instead of splicing the two together.
  const resumeRunningSession = useCallback(
    (sessionId: string, stamped: ChatMessage[], turnStartSeq: number) => {
      const last = stamped.at(-1);
      setMessages(last?.role === "assistant" ? stamped.slice(0, -1) : stamped);
      setIsLoading(true);
      connectStream(sessionId, turnStartSeq);
    },
    [connectStream],
  );

  // ─── setSessionId ─────────────────────────────────────────────────────────────
  const setSessionId = useCallback(
    async (id: string | null) => {
      if (!id) return;
      // Set immediately so in-flight stream callbacks can detect a stale session.
      sessionIdRef.current = id;
      abortRef.current?.abort();
      abortRef.current = null;
      lastSeqRef.current = 0;
      animation.reset();
      setMessages([]);
      setIsLoading(false);
      setPendingPermissions([]);
      setPendingQuestions([]);
      setPromptSuggestion(null);
      void (async () => {
        try {
          const {
            messages: stamped,
            turnStartSeq,
            status,
          } = await fetchSessionDetail(sessionDetailUrl(agentId, id), agentId);
          // Another setSessionId call may have fired while fetch was in flight.
          if (sessionIdRef.current !== id) return;
          setCurrentSessionId(id);
          if (status === "running") {
            resumeRunningSession(id, stamped, turnStartSeq);
          } else {
            setMessages(stamped);
          }
        } catch {
          sessionIdRef.current = id;
          setCurrentSessionId(id);
        }
      })();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- animation is stable
    [agentId, animation, resumeRunningSession],
  );

  // ─── resolvePermission ────────────────────────────────────────────────────────
  const resolvePermission = useCallback(async (requestId: string, allowed: boolean) => {
    try {
      const res = await fetch("/api/chat/permission", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, allowed }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setPendingPermissions((prev) => prev.filter((p) => p.requestId !== requestId));
    } catch {
      // Leave the banner visible so the user can retry.
    }
  }, []);

  // ─── resolveQuestion ─────────────────────────────────────────────────────────
  const resolveQuestion = useCallback(
    async (requestId: string, answers: Record<string, string>) => {
      try {
        const res = await fetch("/api/chat/question", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, answers }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setPendingQuestions((prev) => prev.filter((q) => q.requestId !== requestId));
      } catch {
        // Leave the banner visible so the user can retry.
      }
    },
    [],
  );

  // ─── removeFromQueue ──────────────────────────────────────────────────────────
  const removeFromQueue = useCallback((index: number) => {
    const next = pendingQueueRef.current.filter((_, i) => i !== index);
    pendingQueueRef.current = next;
    setPendingQueue(next);
  }, []);

  // ─── Pending queue drain ──────────────────────────────────────────────────────
  useEffect(() => {
    if (isLoading || pendingQueueRef.current.length === 0) return;
    const [next, ...rest] = pendingQueueRef.current;
    pendingQueueRef.current = rest;
    setPendingQueue(rest);
    void sendMessage(next);
  }, [isLoading, sendMessage]);

  // ─── Mount: load last session ─────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { id } = activeSessionResponseSchema.parse(
          await (await fetch(activeSessionUrl(agentId))).json(),
        );
        let resolvedId = id;
        if (!resolvedId && agentId !== "dove") {
          const sessionsRes = await fetch(agentSessionsUrl(agentId));
          if (sessionsRes.ok) {
            const fetched = await parseSessions(sessionsRes);
            resolvedId = fetched[0]?.id ?? null;
          }
        }
        if (!resolvedId) return;
        if (cancelled) return;

        const {
          messages: stamped,
          status,
          turnStartSeq,
        } = await fetchSessionDetail(sessionDetailUrl(agentId, resolvedId), agentId);
        if (cancelled) return;

        sessionIdRef.current = resolvedId;
        setCurrentSessionId(resolvedId);

        if (status === "running") {
          resumeRunningSession(resolvedId, stamped, turnStartSeq);
        } else {
          setMessages(stamped);
        }
      } catch {
        // no prior session — start fresh
      }
    })();
    return () => {
      cancelled = true;
      abortRef.current?.abort();
      abortRef.current = null;
    };
    // Only re-run on agentId changes. resumeRunningSession is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  return {
    messages,
    isLoading,
    currentSessionId,
    pendingPermissions,
    pendingQuestions,
    pendingQueue,
    promptSuggestion,
    sendMessage,
    cancelMessage,
    newSession,
    deleteSession,
    setSessionId,
    resolvePermission,
    resolveQuestion,
    removeFromQueue,
  };
}
