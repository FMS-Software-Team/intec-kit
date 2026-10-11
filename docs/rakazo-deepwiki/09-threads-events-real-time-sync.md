# Threads, Events & Real-Time Sync

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/thread-message-pages.test.ts](apps/api/src/thread-message-pages.test.ts)
- [apps/api/src/thread-message-pages.ts](apps/api/src/thread-message-pages.ts)
- [apps/api/src/thread-target.test.ts](apps/api/src/thread-target.test.ts)
- [apps/api/src/thread-target.ts](apps/api/src/thread-target.ts)
- [apps/mobile/app/_layout.tsx](apps/mobile/app/_layout.tsx)
- [apps/mobile/app/index.tsx](apps/mobile/app/index.tsx)
- [apps/mobile/app/thread.tsx](apps/mobile/app/thread.tsx)
- [apps/mobile/lib/api.test.ts](apps/mobile/lib/api.test.ts)
- [apps/mobile/lib/api.ts](apps/mobile/lib/api.ts)
- [apps/mobile/lib/locales/de.ts](apps/mobile/lib/locales/de.ts)
- [apps/mobile/lib/locales/ru.ts](apps/mobile/lib/locales/ru.ts)
- [apps/mobile/lib/locales/zh.ts](apps/mobile/lib/locales/zh.ts)
- [apps/web/e2e/message-quote.spec.ts](apps/web/e2e/message-quote.spec.ts)
- [apps/web/e2e/team-computer.spec.ts](apps/web/e2e/team-computer.spec.ts)
- [apps/web/src/lib/quote-selection.test.ts](apps/web/src/lib/quote-selection.test.ts)
- [apps/web/src/lib/quote-selection.ts](apps/web/src/lib/quote-selection.ts)
- [apps/web/src/lib/thread-events.test.ts](apps/web/src/lib/thread-events.test.ts)
- [apps/web/src/lib/thread-events.ts](apps/web/src/lib/thread-events.ts)
- [apps/web/src/pages/Shell.tsx](apps/web/src/pages/Shell.tsx)
- [packages/adapters/src/reply-context.ts](packages/adapters/src/reply-context.ts)
- [packages/contracts/src/events.ts](packages/contracts/src/events.ts)
- [packages/core/src/events.test.ts](packages/core/src/events.test.ts)
- [packages/core/src/events.ts](packages/core/src/events.ts)
- [packages/core/src/index.ts](packages/core/src/index.ts)
- [packages/core/src/message-quote.test.ts](packages/core/src/message-quote.test.ts)
- [packages/core/src/message-quote.ts](packages/core/src/message-quote.ts)
- [packages/db/src/events.test.ts](packages/db/src/events.test.ts)
- [packages/db/src/events.ts](packages/db/src/events.ts)
- [packages/db/src/messages.test.ts](packages/db/src/messages.test.ts)
- [packages/db/src/messages.ts](packages/db/src/messages.ts)

</details>



## Purpose and Scope
This page covers the architecture of threads, real-time event streaming, state reduction, and synchronization across the Rakazo platform. It details server-side thread target management and idempotency (`apps/api/src/thread-target.ts` [apps/api/src/thread-target.ts:1]()), the typed event and message block contracts (`packages/contracts/src/events.ts` [packages/contracts/src/events.ts:1]()), client-side event reduction and snapshot merging (`apps/web/src/lib/thread-events.ts` [apps/web/src/lib/thread-events.ts:1](), `packages/core/src/events.ts`), and mobile integration (`apps/mobile/app/thread.tsx` [apps/mobile/app/thread.tsx:1]()).

---

## 1. Thread Targets & Server-Side Snapshots

Conversations in Rakazo are modeled as **Thread Targets**, which can represent either a dedicated bot conversation (`bot`) or a team group chat (`group`) [apps/api/src/thread-target.ts:47-61](). 

The API layer resolves incoming requests against a `ThreadTarget`, handling message persistence, run queueing, and state snapshots.

### Idempotency via `clientNonce`
To prevent duplicate message creation and execution retries during network partitions or client retries, message posting supports a `clientNonce` parameter [packages/db/src/events.ts:199](). 
- The database enforces a unique constraint on `(threadId, clientNonce)` via Prisma.
- When a request arrives with an existing `clientNonce`, duplicate insertion is bypassed, any associated runs that require continuation are replayed, SSE subscribers are notified, and the original message payload is returned [apps/api/src/thread-target.ts:1]().

```mermaid
graph TD
    Client ["ClientRequest"] -->|WithClientNonce| API ["sendThreadMessage()"]
    API --> Check {"FindExistingMessage"}
    Check -->|Found| Replay ["replayExistingSend()"]
    Check -->|Not Found| Create ["createThreadMessageInTransaction()"]
    Replay --> Return ["ReturnExistingResult"]
    Create --> Enqueue ["enqueueRunsNeedingContinue()"]
    Enqueue --> Return

    subgraph "Code Entities"
        API
        Check
        Replay
        Create
        Enqueue
    end

    classDef default fill:#fff,stroke:#000,stroke-width:1px;
```
*Diagram 1: Server-Side Send Idempotency and Execution Flow (`sendThreadMessage`).*

Sources: [apps/api/src/thread-target.ts:44-190](), [packages/db/src/events.ts:191-212]()

---

## 2. ProductEvent & MessageBlock Contracts

Real-time synchronization relies on structured event streams and rich content blocks defined in the contracts package.

### ProductEvent Types
`ProductEventType` enumerates all system events emitted across threads, runs, computers, routines, skills, and MCP integrations [packages/contracts/src/events.ts:6-50](). Key thread-scoped events include:
- `thread.message.created`, `thread.message.updated`, `thread.message.reaction` [packages/contracts/src/events.ts:7-10]()
- `thread.progress`, `thread.artifact`, `thread.ask`, `thread.choice` [packages/contracts/src/events.ts:11-14]()
- `thread.computer`, `thread.subagent`, `thread.cloud_agent` [packages/contracts/src/events.ts:16-18]()
- Run lifecycle events: `run.started`, `run.completed`, `run.failed`, `run.cancelled` [packages/contracts/src/events.ts:19-24]()

### MessageBlock Schema
`MessageBlock` is a Zod discriminated union representing rich components rendered within chat messages [packages/contracts/src/events.ts:91-210](). Supported block kinds include:
- `text`: Plain markdown-supported text.
- `card`: Key-value attribute displays.
- `ask`: Interactive prompt cards requiring user input or secret credentials [packages/contracts/src/events.ts:98-117]().
- `choice`: Multiple-choice selection pickers [packages/contracts/src/events.ts:119-125]().
- `app_connect`: Inline Composio-backed OAuth authorization cards [packages/contracts/src/events.ts:127-136]().
- `computer`: Sandbox state and status indicators [packages/contracts/src/events.ts:145-148]().
- `progress`: Streaming tool execution or narration updates [packages/contracts/src/events.ts:150-156]().
- `subagent`: Embedded hierarchical child-agent task states [packages/contracts/src/events.ts:163-170]().

Sources: [packages/contracts/src/events.ts:6-210]()

---

## 3. Real-Time Sync via Server-Sent Events (SSE) & Steering

Clients subscribe to real-time updates via Server-Sent Events (SSE). 

### Subscriptions & Notifications
- Clients invoke subscription helpers (`runThreadSubscription`, `subscribeThread`) to stream events starting from a known sequence cursor [apps/web/src/pages/Shell.tsx:53](), [apps/mobile/app/thread.tsx:86]().
- When events are appended within a database transaction, `events.notify(threadId, seq)` wakes active SSE listeners [packages/db/src/events.ts:49]().
- If a run is in a queued state (`RUNS_NEEDING_CONTINUE`), the transaction triggers an immediate job enqueue to the background worker (`runContinueJob`) [apps/api/src/thread-target.ts:152]().

### Run Steering
Active runs in steerable states (`queued`, `leased`, `running`, `waiting_takeover`) can receive steering inputs or cancellation signals [apps/api/src/thread-target.ts:154](). When a user sends a follow-up message while a run is active, the server supersedes older queued runs originating from user prompts or reactions [apps/api/src/thread-target.test.ts:33-61]().

Sources: [apps/api/src/thread-target.ts:1-1229](), [packages/db/src/events.ts:1-1341](), [apps/api/src/thread-target.test.ts:33-61]()

---

## 4. Client Reducers & State Application

Both web and mobile clients maintain local thread state by projecting durable historical messages and reducing live event streams.

```mermaid
graph TD
    SSE ["ServerSSEStream"] -->|ProductEvent| Reducer ["reduceThreadSnapshot()"]
    Snapshot ["threads.get Snapshot"] --> Merge ["mergeThreadSnapshot()"]
    Reducer --> Project ["projectMessages()"]
    Merge --> Project
    Project --> UI ["ReactTranscriptUI"]

    subgraph "Code Entities"
        Reducer
        Merge
        Project
    end

    classDef default fill:#fff,stroke:#000,stroke-width:1px;
```
*Diagram 2: Client-Side Event Reduction and Transcript Projection via `reduceThreadSnapshot` and `mergeThreadSnapshot`.*

### Snapshot Merging & Refreshed Reconciliation
- `mergeThreadSnapshot` prevents stale HTTP responses (`threads.get`) from overwriting newer real-time SSE state by comparing cursors (`prev.cursor > next.cursor`) [apps/web/src/lib/thread-events.ts:152-155]().
- `reconcileRefreshedThread` handles mid-flight refresh synchronization, preserving local optimistic actions such as stop commands or active subagent progress [apps/web/src/lib/thread-events.ts:165-201]().
- `projectMessages` synthesizes durable messages with live streaming progress events and transient subagent activity blocks [packages/core/src/events.ts:1]().

Sources: [apps/web/src/lib/thread-events.ts:1-640](), [packages/core/src/events.ts:1](), [apps/mobile/app/thread.tsx:1-3103]()

---

