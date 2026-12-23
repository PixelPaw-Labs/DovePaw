# Spec 10 · UI Surfaces — Chat Page, Settings, Dialogs

The browser surfaces and the React hooks that drive them. Covers the chat page, settings pages, permission/question dialogs, group swimlane, session history, and the SSE event taxonomy the UI consumes. Written under the **critical-reading rule** — Section 10 surfaces concrete UI bugs and design gaps rather than just transcribing the code.

## 1. Component tree (top-down)

```mermaid
flowchart TB
  layout["app/layout.tsx<br/>+ OpenVikingFirstBootModal mount"]
  layout --> page["app/page.tsx — server component<br/>reads agentConfigs, plugins, doveSettings, groups (server-initial-props)"]
  page --> ChatApp["ChatApp — client root<br/>ConversationProvider + activeAgentId state"]
  ChatApp --> Sidebar["AgentSidebar<br/>grouped by plugin · Dove pinned · Kiln for tmp agents"]
  ChatApp --> Agent["AgentChat (key=activeAgentId)<br/>routes to single OR group view"]

  Agent -- "agentId starts with 'group:'" --> Group["GroupChatView<br/>uses useGroupChatSession"]
  Agent -- "otherwise" --> Single["AgentChatSession<br/>uses useChatSession"]

  Single --> Pane["ChatPane"]
  Single --> History["SessionHistoryPanel"]

  Pane --> Bar["ChatInputBar"]
  Pane --> Msgs["ChatMessage list"]
  Pane --> PB["PermissionBanner / QuestionBanner"]
  Pane --> ProcBar["ProcessingBar (heartbeat)"]
  Pane --> Intro["IntroCard + SuggestionChips"]

  Group --> Swim["GroupSwimlane<br/>(swimlane-buckets, group-swimlane-lane, group-swimlane-bubble, etc.)"]
  Group --> Bar
```

The `key={activeAgentId}` on `<AgentChat>` is load-bearing: switching agents fully remounts the chat, so each `useChatSession` instance owns its own refs and timers. (Same identity-key reasoning the server-side `MessageAccumulator` uses for stable message IDs.)

## 2. Settings pages

```mermaid
flowchart LR
  settingsLayout["app/settings/layout.tsx"]
  settingsLayout --> sp["app/settings/page.tsx — overview"]
  settingsLayout --> al["app/settings/agent-links/page.tsx<br/>+ canvas geometry (Spec 09)"]
  settingsLayout --> ag["app/settings/agents/page.tsx<br/>+ per-agent settings.agents/&lt;name&gt;/agent.json edits"]
  settingsLayout --> gp["app/settings/groups/page.tsx<br/>+ settings.groups/&lt;name&gt;/group.json edits"]
  settingsLayout --> pl["app/settings/plugins/page.tsx<br/>+ plugins.json CRUD"]
  ov["OpenVikingTab (in /settings)"] --> ovapi["POST /api/openviking/config"]

  sp -. "router.refresh() on save" .-> sp
  ag -. "save → POST /api/settings/agents<br/>router.refresh()" .-> ag
  gp -. "save → POST /api/settings/groups<br/>router.refresh()" .-> gp
  pl -. "addPlugin / removePlugin / syncPlugin / updatePlugin" .-> pl
```

Every settings page follows the same pattern:

1. **Server component reads from disk** and passes `initialX` props (the project's standard "no hydration flash" pattern).
2. **Client component owns form state** prefilled from `initialX`.
3. **Save POSTs to an `/api/settings/*` route**; server writes through `lib/settings.ts` → optionally to S3 via `pushConfig()`.
4. **`router.refresh()` after success** re-renders server components without a full reload (sidebar, agent lists pick up the change).

The agent-links canvas is the one exception: its geometry is pure client-side (Spec 09 §6) and the edge layout responds live to drag without going through the server.

## 3. SSE event taxonomy (browser consumption)

```mermaid
classDiagram
  class ChatSseEvent {
    discriminated by `type`
  }
  class Session {
    type: session
    sessionId: string
  }
  class Text {
    type: text
    content: string
  }
  class Thinking {
    type: thinking
    content: string
  }
  class ToolCall {
    type: tool_call
    name: string
  }
  class ToolInput {
    type: tool_input
    content: string (JSON)
  }
  class Done {
    type: done
    content?: string (fallback when no text deltas)
  }
  class Cancelled {
    type: cancelled
  }
  class Error_ {
    type: error
    content: string
  }
  class Progress {
    type: progress
    result: StreamedResult
  }
  class PromptSuggestion {
    type: prompt_suggestion
    suggestion
  }
  class Permission {
    type: permission
    requestId
    toolName, toolInput, title?
  }
  class Question {
    type: question
    requestId
    questions[]
  }
  class GroupMember {
    type: group_member
    agentId
    text, done
    isSender?
  }
  class AgentStatus {
    type: agent_status
    agentKey, id, status
  }

  ChatSseEvent <|.. Session
  ChatSseEvent <|.. Text
  ChatSseEvent <|.. Thinking
  ChatSseEvent <|.. ToolCall
  ChatSseEvent <|.. ToolInput
  ChatSseEvent <|.. Done
  ChatSseEvent <|.. Cancelled
  ChatSseEvent <|.. Error_
  ChatSseEvent <|.. Progress
  ChatSseEvent <|.. PromptSuggestion
  ChatSseEvent <|.. Permission
  ChatSseEvent <|.. Question
  ChatSseEvent <|.. GroupMember
  ChatSseEvent <|.. AgentStatus
```

Effort levels filter what reaches the browser:

| Effort | text                                                  | thinking     | tool_call                          | tool_input   | progress     | structural events |
| ------ | ----------------------------------------------------- | ------------ | ---------------------------------- | ------------ | ------------ | ----------------- |
| `none` | suppressed                                            | suppressed   | suppressed                         | suppressed   | suppressed   | pass-through      |
| `low`  | pass-through (with `\n\n` separator after tool calls) | suppressed   | inserts separator, then suppressed | suppressed   | suppressed   | pass-through      |
| `high` | pass-through                                          | pass-through | pass-through                       | pass-through | pass-through | pass-through      |

`structural events` = session, error, cancelled, done, permission, question, prompt_suggestion, group_member, agent_status.

## 4. `useChatSession` — the central client hook

```mermaid
stateDiagram-v2
  [*] --> Idle: mount → load active session
  Idle --> Streaming: sendMessage → POST /api/chat (SSE)
  Streaming --> Streaming: events drain to processActiveStreamEvent → setMessages
  Streaming --> Idle: done OR cancelled OR error
  Streaming --> Replay: POST stream drops before done → follow from last seq
  Idle --> Replay: setSessionId or mount, status=running → follow from turnStartSeq
  Replay --> Idle: done / cancelled, or server closes because the session stopped running
  Idle --> Idle: newSession → reset state + PUT active_session id=null
  Idle --> Idle: deleteSession → DELETE /api/chat
  Streaming --> Idle: cancelMessage → abortRef.abort + fire-and-forget DELETE method=stop
```

### One replay path for every reconnect

Every chat event is written to the `session_events` table first and then emitted on an in-process bus (`publishSessionEvent` in `chatbot/lib/session-events.ts`). The table id is an AUTOINCREMENT integer that never resets, and it is stamped on the event as `seq`. Dove events come from `SseQueryDispatcher`; sub-agent events arrive from the A2A process through the relay (ADR-0004), which is their only writer.

```mermaid
flowchart TD
  client["followSessionStream(sessionId, after)"] --> get["GET /api/chat/stream/&lt;sessionId&gt;?after=&lt;seq&gt;<br/>(or Last-Event-ID header)"]
  get --> sub["sessionEventStream: subscribe to the live bus first"]
  sub --> page["replay the log after the cursor, 500 rows per page"]
  page --> tail["tail live events, skipping any seq at or below the cursor"]
  tail --> close{"done / cancelled event,<br/>or session no longer running?"}
  close -- yes --> endStream["close the stream"]
  close -- "network drop" --> retry["client retries from its last seq<br/>(backoff 500 ms doubling to 5 s, 6 tries)"]
  retry --> get
```

- Subscribing before the replay means no event can fall between the end of the replay and the start of the live tail. The cursor check drops the overlap.
- Each SSE block carries an `id:` line, and the client also drops any event whose `seq` it has already applied, so a retry never applies an event twice.
- Replayed `permission` prompts are skipped unless the request is still pending.
- The session detail API returns `turnStartSeq`: the id of the last `done` or `cancelled` event. Reopening a running session replays from there, which rebuilds only the current turn on top of the saved messages.
- The same `sessionEventStream` helper serves `/api/agent/<name>/chat` (after a `session` event) and `/api/groups/stream/<groupContextId>`.

### Next-prompt hint

Dove and sub-agent `query()` calls set `promptSuggestions: true`. After each turn except the first, the SDK sends a `prompt_suggestion` message after the `result` message. `consumeQueryEvents` passes it to `dispatcher.onPromptSuggestion`, and it reaches the browser as a `prompt_suggestion` event before the turn's `done` event. Group members do not forward it.

`useChatSession` keeps the latest suggestion in `promptSuggestion` and clears it when a message is sent, a session is opened or a new session starts. `ChatInputBar` shows it as the placeholder followed by "(Tab)". Pressing Tab in an empty input fills the input with it. Typed text is never replaced.

### Message queue while loading

```mermaid
sequenceDiagram
  participant U as User
  participant Hook as useChatSession
  participant Queue as pendingQueueRef
  participant Drain as useEffect drain

  U->>Hook: sendMessage(text1)
  Hook->>Hook: isLoading=true, fetch POST starts
  U->>Hook: sendMessage(text2) while loading
  Hook->>Queue: push text2
  U->>Hook: sendMessage(text3) while loading
  Hook->>Queue: push text3
  Hook->>Hook: stream ends → isLoading=false
  Drain->>Drain: isLoading change fires effect
  Drain->>Hook: sendMessage(text2)  -- auto-drain
  Note over Drain: text3 stays queued until text2 finishes — but see Concern 1
```

## 5. Permission / question dialog flow

```mermaid
sequenceDiagram
  participant SDK as Dove SDK
  participant SSE as SSE stream
  participant Hook as useChatSession
  participant State as pendingPermissions[]
  participant UI as PermissionBanner
  participant API as POST /api/chat/permission

  SDK->>SSE: { type:"permission", requestId, toolName, toolInput, title }
  SSE->>Hook: processActiveStreamEvent → setPendingPermissions(prev → prev+event)
  State->>UI: banner renders with Allow / Deny
  UI->>Hook: resolvePermission(requestId, allowed)
  Hook->>API: POST { requestId, allowed }
  API-->>Hook: 200 ok
  Hook->>State: pendingPermissions.filter(!== requestId)
  API-->>SDK: pending Promise resolves → canUseTool returns allow/deny

  alt POST fails (network error or 404)
    Hook->>UI: banner stays visible — user can retry
  end
```

`AskUserQuestion` flow is identical but with `pendingQuestions` and `/api/chat/question`. Both endpoints look up the request in the shared `globalThis.__dovePending*` map (see Spec 02 §5) and resolve the SDK-side Promise.

## 6. Group swimlane

```mermaid
flowchart TD
  group["GroupChatView<br/>useGroupChatSession(groupName)"]
  group --> stream["/api/groups/stream/&lt;groupContextId&gt; SSE"]
  stream --> evts{event.type}
  evts -- "group_member (isSender=true)" --> sender["sender bubble (Dove's tailored instruction)"]
  evts -- "group_member (isSender=false, done=false)" --> live["member bubble live append (text accumulates)"]
  evts -- "group_member (done=true)" --> close["close member bubble id (dedupe via useRef Set)"]
  evts -- "agent_status start/running" --> lane["lane shows animation"]
  evts -- "agent_status completed/failed/canceled/rejected" --> mark["lane shows final marker"]
  evts -- "done" --> stop["close group stream"]
```

The swimlane uses `useSwimlaneSteps` to group bubbles into per-member lanes, and `swimlane-buckets.ts` to bucket sequential steps. The dedupe `useRef Set` is critical — without it, stream reconnects would create duplicate sender bubbles for the same `start_*` dispatch.

## 7. Session history

`SessionHistoryPanel` reads from `useAgentSessions(agentId)`, which fetches `GET /api/sessions?agentId=<id>`. Each session row has `id`, `label`, `status`, `startedAt`. The panel:

- Shows the active session ID highlighted
- Shows `runningSessionIds` (from DB + live `isLoading`) with a spinner
- Click → `session.setSessionId(id)` → reconnect flow ([§4](#4-usechatsession--the-central-client-hook))
- Trash icon → `session.deleteSession(id)` → DELETE `/api/chat` → DB row + workspace deleted (Spec 11 Concern 1). Under Electron it then calls `window.electron.browser.closeTab(id)`: embedded-browser tabs are keyed by chat session id, so deleting a session closes its `WebContentsView` and reclaims the renderer (tens of MB) instead of leaving it resident for the app's lifetime. Clearing all history (`ChatApp`) calls `closeAllTabs()` for the same reason.

```mermaid
sequenceDiagram
  participant U as User
  participant Hist as SessionHistoryPanel
  participant Hook as useChatSession
  participant API as fetch
  participant DB as SQLite (via API)

  U->>Hist: click session row
  Hist->>Hook: setSessionId(id)
  Hook->>Hook: abort current stream, clear state
  Hook->>API: GET /api/sessions/&lt;agentId&gt;/&lt;id&gt;
  API->>DB: SELECT messages, status, turnStartSeq
  API-->>Hook: stamped messages
  alt status == running
    Hook->>Hook: resumeRunningSession → followSessionStream from turnStartSeq
  else
    Hook->>Hook: setMessages(stamped) — done view
  end
```

### Free Memory (tray menu)

The Electron tray menu has a "Free Memory (X in use)" item (`electron/lib/free-memory.ts`). The figure is the resident memory of the Electron main process and every descendant (the renderers, Next.js, the A2A servers and the Claude sessions they spawn), read from `ps` every 5 seconds. Clicking it closes every embedded-browser tab through the same `closeAllTabs()` used by clearing history, clears the HTTP and code caches of the default session and `persist:browser-profile` (cookies and storage are kept), waits for the renderers to exit, and shows a notification with the before and after totals. It does not restart Next.js or the A2A servers, so running chats and tasks keep going. "Restart Servers" covers the A2A servers.

## 8. ConversationContext

`ConversationProvider` lives in `chat-app.tsx` and exposes `isLoading`, `activeAgentId`, `doveIsRunning`. Consumers read it for cross-cutting UI state (e.g. agent-button shimmer, sidebar processing badges).

A consumer call **outside** the provider returns a fallback `{ isLoading: false, ... }` instead of throwing — components that may render outside the provider don't need null-checks at every call site.

## 9. SSR-safe `localStorage` reads

Per the project convention, every component that reads `localStorage` must use a static SSR-safe default in `useState` and apply the persisted value inside `useEffect`. Otherwise hydration mismatches occur.

## 10. Bugs / flaws / open concerns

### Concern 6 · ★ — `removeFromQueue(index)` is index-based and racey

```ts
const removeFromQueue = useCallback((index: number) => {
  const next = pendingQueueRef.current.filter((_, i) => i !== index);
  pendingQueueRef.current = next;
  setPendingQueue(next);
}, []);
```

If the drain effect fires between the user's click event and this callback, the queue may have shifted by one. The user clicks the X on row 2; row 0 dispatches; row 2 becomes the "old row 3". The X click removes the new row 2, not the intended message.

Fix shape: key by message text + a generated id rather than positional index. Tracked by users frequently enough that it's worth fixing.

### Concern 7 · ★ — `messageReady` lazy creation can lose the assistant bubble

`connectStream` with `messageReady=false` only creates the assistant message on the first `text`, `thinking` or `tool_call` event, or a `done` with `content`. If a replayed turn has only `tool_input` or `progress` events and ends with a `done` that has no `content`, the user sees no assistant bubble for that turn.

Verifying: spec 06's group flow says members emit moments via tool calls and may have no final text. In group mode this goes through `useGroupChatSession`, not `connectStream`, so the bug surface is small. But sub-agent direct-chat sessions that produce only tool-call output would have this issue.

Fix shape: also create the bubble on the first `tool_input` or `progress` event.

### Concern 9 · ★ — `pendingQueue` doesn't survive page reload

`pendingQueue` lives in `useState` only. Reload the page and queued messages are gone. For long Dove turns where the user queues multiple follow-ups, an accidental reload silently discards them.

Fix shape: persist to `localStorage` keyed by agentId. Restore in mount effect.

## 11. Things that are well-designed (audit pass)

- **Component remount via `key={activeAgentId}`** — no manual ref/state reset needed on agent switch.
- **Server-initial-props pattern** — avoids hydration flash for settings + active agent state.
- **`useLayoutEffect` for isLoading propagation to ConversationContext** — shimmer animation stays in sync with the chat area, no one-frame trailing flash.
- **`useRef Set` for group sender-bubble dedup across stream reconnects** — fixes the duplicate-bubble class of bugs that come from messages-state-based dedupe.
- **`abortPermissions` scoped to per-query Set** — Spec 02 §5; never affects other tabs.
- **`messageReady` lazy creation pattern** — solves the "(no response)" placeholder for cold reconnects with no buffered events. (Has Concern 7 edge case, but the base idea is sound.)
- **Durable event log with ids that never reset** — one subscribe-then-replay endpoint serves reconnects for Dove, sub-agent and group chats, with no polling fallback and no buffer expiry.

## Related

- [Spec 02 — Security guardrails](02-security-guardrails.md) §5 (server side of permission round-trip)
- [Spec 03 — Orchestrator behaviour](03-orchestrator-behaviour.md) (Dove route.ts, session lifecycle)
- [Spec 06 — Memory management](06-memory-management.md) §9 (OpenViking first-boot modal + settings tab)
- [Spec 07 — Group vs single mode](07-group-vs-single.md) §7 (pool SSE stream the swimlane consumes)
- [Spec 08 — Plugin lifecycle](08-plugin-lifecycle.md) (settings → plugins page)
- [Spec 09 — Agent links & canvas](09-agent-links-canvas.md) (settings → agent-links page)
- [Spec 11 — Abort pipeline](11-abort-pipeline.md) Concerns 1 and 7 (compound effects in the UI)
