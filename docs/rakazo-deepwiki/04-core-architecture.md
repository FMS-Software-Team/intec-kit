# Core Architecture

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
- [apps/api/src/thread-message-pages.test.ts](apps/api/src/thread-message-pages.test.ts)
- [apps/api/src/thread-message-pages.ts](apps/api/src/thread-message-pages.ts)
- [apps/api/src/thread-target.test.ts](apps/api/src/thread-target.test.ts)
- [apps/api/src/thread-target.ts](apps/api/src/thread-target.ts)
- [packages/contracts/src/domain.ts](packages/contracts/src/domain.ts)
- [packages/contracts/src/rpc.ts](packages/contracts/src/rpc.ts)
- [packages/db/prisma/schema.prisma](packages/db/prisma/schema.prisma)
- [packages/db/src/events.test.ts](packages/db/src/events.test.ts)
- [packages/db/src/events.ts](packages/db/src/events.ts)
- [packages/db/src/messages.test.ts](packages/db/src/messages.test.ts)
- [packages/db/src/messages.ts](packages/db/src/messages.ts)
- [packages/db/src/repos.test.ts](packages/db/src/repos.test.ts)
- [packages/db/src/repos.ts](packages/db/src/repos.ts)
- [packages/testkit/src/authorization.test.ts](packages/testkit/src/authorization.test.ts)
- [packages/testkit/src/journeys.test.ts](packages/testkit/src/journeys.test.ts)

</details>



Rakazo employs a layered, distributed architecture designed for durable agent execution, secure tool use, and multi-platform access. The system separates the user-facing API from the long-running agent runtime, background worker queues, and isolated execution environments.

### System Overview

The architecture is composed of primary tiers that communicate via a shared database, a job queue, and secure HTTP interfaces.

#### Logical System Relationship
```mermaid
graph TD
    subgraph "Client Layer"
        Web["Web App (Vite)"]
        Desktop["Desktop App (Electron)"]
        Mobile["Mobile App (Expo)"]
    end

    subgraph "Service Layer"
        API["API Server (Hono + oRPC)"]
        Worker["Background Worker (Graphile)"]
    end

    subgraph "Execution Layer"
        Supervisor["Sandbox Supervisor"]
        Sandbox["Bot Container (Docker/E2B)"]
        Runtime["Pi Agent Runtime"]
    end

    subgraph "Data Layer"
        DB[("Postgres (Prisma)")]
        FS["Local FS (Bot Homes)"]
    end

    Web & Desktop & Mobile <-->|oRPC / SSE| API
    API <--> DB
    Worker <--> DB
    API -.->|Enqueue| Worker
    Worker -->|Lease Run| Runtime
    Runtime -->|Execute Commands| Supervisor
    Supervisor -->|Manage| Sandbox
    Sandbox <-->|Mount| FS
```
Sources: [apps/api/src/app.ts:28-37](), [apps/worker/src/index.ts:42-93]()

---

### API Server (Hono + oRPC)

The API server serves as the gateway for all client interactions, initialized via `createApp` [apps/api/src/app.ts:127-139]() and routed via `createRouter` [apps/api/src/router.ts:2-15](). It uses **Hono** for transport routing and **oRPC** (`appContract`) for type-safe communication between frontend clients and backend services. It handles authentication via **Better Auth**, manages session state, request body limits, and real-time updates through Server-Sent Events (SSE).

For details, see [API Server (Hono + oRPC)](#2.1).

#### Code Entity Mapping: API Contract & Routing Flow
```mermaid
graph LR
    subgraph "apps/api"
        App["createApp()"]
        Router["createRouter()"]
    end

    subgraph "packages/contracts"
        Contract["appContract"]
    end

    subgraph "packages/db"
        Db["PrismaClient"]
    end

    App -->|Mounts| Router
    Router -->|Implements| Contract
    Router -->|Queries| Db
```
Sources: [apps/api/src/app.ts:127-161](), [packages/contracts/src/rpc.ts:136-175]()

---

### Background Worker & Wakeup Drivers

Agent tasks often exceed the lifecycle of a standard HTTP request. The background worker package (`apps/worker`) handles these long-running operations using **Graphile Worker** or an in-memory job queue. It relies on the `WakeupDriver` abstraction to handle asynchronous jobs such as `run.continue` and `routine.wakeup` [packages/adapters/src/executor.ts:23-28]().

For details, see [Background Worker & Wakeup Drivers](#2.2).

Sources: [packages/adapters/src/executor.ts:23-28](), [packages/adapter-kit/src/types.ts]()

---

### Run Executor & Agent Lifecycle

The run executor orchestrates the lifecycle of an agent turn, managing run leases, execution fences, heartbeats, tool dispatch, and interacting directly with the `PiAgentRuntime` to drive LLM interactions and tool executions.

#### Code Entity Mapping: Agent Execution Flow
```mermaid
graph LR
    subgraph "packages/adapters"
        Executor["createRunExecutor()"]
        Pi["PiAgentRuntime"]
        Sandbox["SandboxProvider"]
    end

    subgraph "packages/db"
        RunModel["Prisma.Run"]
        BotModel["Prisma.Bot"]
    end

    Executor -->|1. Lease| RunModel
    Executor -->|2. Dispatch| Pi
    Pi -->|3. Tool Call| Sandbox
    Sandbox -->|4. Action| Supervisor["infra/sandboxes/supervisor"]
    Executor -->|5. Commit| RunModel
```
Sources: [apps/api/src/app.ts:122-125](), [apps/worker/src/index.ts:165-174](), [packages/adapters/src/pi-runtime.ts:118-135]()

For details, see [Run Executor & Agent Lifecycle](#2.3).

Sources: [packages/adapters/src/executor.ts:1-30](), [packages/adapters/src/pi-runtime.ts:118-135]()

---

### Data Layer: Database & Repositories

Rakazo uses **Postgres** managed through **Prisma** as its primary data store [packages/db/prisma/schema.prisma:1-22](). The data layer models spaces, bots, groups, threads, runs, tasks, computers, routines, MCP servers, connections, memory documents, artifacts, and external effects. Repositories (`createRepos`) coordinate transactional reads and writes, model credentials, and messaging tables [packages/db/src/repos.ts:103-204]().

For details, see [Data Layer: Database & Repositories](#2.4).

Sources: [packages/db/prisma/schema.prisma:1-22](), [packages/db/src/repos.ts:103-204]()

---

### Threads, Events & Real-Time Sync

Thread targets and snapshots are managed server-side via thread modules and event publishers (`ThreadEvents`) [packages/db/src/events.ts:36-61](). Events follow the `ProductEvent` and `MessageBlock` contracts, synchronized to clients through reducers and Server-Sent Events (SSE) subscriptions supporting client-side idempotency via `clientNonce`.

For details, see [Threads, Events & Real-Time Sync](#2.5).

Sources: [packages/db/src/events.ts:36-61](), [packages/contracts/src/events.ts]()

---
**Sources:**
* [apps/api/src/app.ts:28-161]()
* [apps/api/src/router.ts:2-15]()
* [apps/worker/src/index.ts:42-174]()
* [packages/adapters/src/executor.ts:1-30]()
* [packages/adapters/src/pi-runtime.ts:118-135]()
* [packages/contracts/src/rpc.ts:136-175]()
* [packages/contracts/src/events.ts]()
* [packages/db/prisma/schema.prisma:1-22]()
* [packages/db/src/events.ts:36-61]()
* [packages/db/src/repos.ts:103-204]()

---

