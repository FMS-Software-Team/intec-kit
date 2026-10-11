# API Server (Hono + oRPC)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.env.example](.env.example)
- [README.md](README.md)
- [SETUP_PROMPT.md](SETUP_PROMPT.md)
- [apps/api/src/app.ts](apps/api/src/app.ts)
- [apps/api/src/env.test.ts](apps/api/src/env.test.ts)
- [apps/api/src/env.ts](apps/api/src/env.ts)
- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.test.ts](apps/api/src/router.test.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
- [apps/worker/src/index.ts](apps/worker/src/index.ts)
- [docs/self-host-restricted-network.md](docs/self-host-restricted-network.md)
- [docs/self-host-sandbox-providers.md](docs/self-host-sandbox-providers.md)
- [docs/self-host.md](docs/self-host.md)
- [infra/compose/mirror-startup-doc.smoke.sh](infra/compose/mirror-startup-doc.smoke.sh)
- [packages/adapters/src/model-selection.test.ts](packages/adapters/src/model-selection.test.ts)
- [packages/adapters/src/model-selection.ts](packages/adapters/src/model-selection.ts)
- [packages/contracts/src/domain.ts](packages/contracts/src/domain.ts)
- [packages/contracts/src/rpc.ts](packages/contracts/src/rpc.ts)
- [packages/db/prisma/schema.prisma](packages/db/prisma/schema.prisma)
- [packages/db/src/model-credentials.test.ts](packages/db/src/model-credentials.test.ts)
- [packages/db/src/model-credentials.ts](packages/db/src/model-credentials.ts)
- [packages/db/src/repos.test.ts](packages/db/src/repos.test.ts)
- [packages/db/src/repos.ts](packages/db/src/repos.ts)
- [packages/testkit/src/authorization.test.ts](packages/testkit/src/authorization.test.ts)
- [packages/testkit/src/journeys.test.ts](packages/testkit/src/journeys.test.ts)

</details>



The API server in Rakazo is a high-performance TypeScript service built on **Hono** and **oRPC**. Located in `apps/api`, it serves as the central orchestrator for the monorepo, handling environment configuration, authentication middleware, request body limits, webhooks, and the comprehensive type-safe RPC surface (`appContract`) consumed by the web, mobile, and desktop clients [apps/api/src/app.ts:1-125](), [packages/contracts/src/rpc.ts:159-211]().

### Server Construction, Environment Config & Lifecycle

The server is initialized via the `createApp` function [apps/api/src/app.ts:155-170](), which builds and returns an `AppHandles` object [apps/api/src/app.ts:138-153]() containing the Hono app instance, Prisma database client, job publisher, sandbox provider, and agent executor.

Environment validation and loading are handled by `loadEnv` [apps/api/src/env.ts:96-103](), which reads from `process.env` and resolves crucial settings such as `databaseUrl`, `encryptionKey`, `sandboxProvider`, and `wakeupDriver` [apps/api/src/env.ts:15-94]().

#### Dependency Injection & Handles
| Handle | Purpose | Implementations / Sources |
| :--- | :--- | :--- |
| `prisma` | Database access and state management | `PrismaClient` [apps/api/src/app.ts:189-195]() |
| `jobs` | Background job publisher | `GraphileJobPublisher`, `InMemoryJobQueue` [apps/api/src/app.ts:141](), [apps/worker/src/index.ts:164-165]() |
| `sandbox` | Isolated code execution environments | `DockerSandboxProvider`, `E2BSandboxProvider`, `FakeSandboxProvider` [apps/api/src/app.ts:142]() |
| `executor` | Running agentic agent turns | `createRunExecutor` [apps/api/src/app.ts:32](), [apps/api/src/app.ts:148]() |
| `realtime` | Real-time fanout for live sync | `PostgresRealtimeFanout`, `InMemoryRealtimeFanout` [apps/api/src/app.ts:196-203]() |

Sources: [apps/api/src/app.ts:138-203](), [apps/api/src/env.ts:96-103]()

### Middleware, Security & Request Body Limits

The Hono application applies strict security headers, CORS policies, authentication guards, and specialized body-size boundaries:

1.  **CORS & Middleware**: Configured using standard Hono middleware to trust permitted web origins and mobile schemes [apps/api/src/app.ts:97-99](), [apps/api/src/app.ts:130-136]().
2.  **Authentication**: Integrated with **Better Auth** (`createAuth`), mounting authentication handlers while blocking unauthorized paths [apps/api/src/app.ts:73]().
3.  **Request Body Limits**: Mounted via `mountApiRequestBodyLimits` to restrict payload sizes and prevent Denial of Service (DoS) attacks [apps/api/src/app.ts:111]().
4.  **RPC Authorization Context**: Session tokens (cookies or Bearer headers) are resolved into an authenticated `Actor` context injected into every oRPC handler [packages/contracts/src/rpc.ts:159-211](), [apps/api/src/router.ts:1-120]().

Sources: [apps/api/src/app.ts:73-111](), [packages/contracts/src/rpc.ts:159-211]()

### Data Flow: Natural Language to Code Entities

The following diagrams illustrate how user intent and natural language inputs map to concrete backend code entities, routing layers, and webhook triggers.

Title: "System Concept Mapping: Natural Language to Code"
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        NL_User["UserPrompt"]
        NL_Bot["BotPersona"]
        NL_Computer["VirtualDesktop"]
        NL_Routine["ScheduledTask"]
    end

    subgraph "CodeEntitySpace"
        Router["createRouter (router.ts)"]
        Contract["appContract (rpc.ts)"]
        Prisma["PrismaClient (schema.prisma)"]
        Executor["createRunExecutor (adapters)"]
    end

    NL_User -->|"/rpc/threads/send"| Router
    Router -->|ValidatesVia| Contract
    Router -->|Triggers| Executor
    Executor -->|PersistsTo| Prisma
    
    NL_Bot -->|RepresentedBy| BotTable["BotSchema"]
    NL_Computer -->|StatusVia| ComputerStatus["ComputerStatusSchema"]
    NL_Routine -->|ScheduledBy| Wakeup["JobPublisher"]

    style NL_User stroke-dasharray: 5 5
    style NL_Bot stroke-dasharray: 5 5
    style NL_Computer stroke-dasharray: 5 5
    style NL_Routine stroke-dasharray: 5 5
```
Sources: [apps/api/src/router.ts:1-120](), [packages/contracts/src/rpc.ts:159-211](), [packages/db/prisma/schema.prisma:195-210]()

Title: "Webhook and Inbound Integration Mapping"
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        NL_Webhook["ExternalWebhook (Telegram/Slack)"]
        NL_Voice["VoiceDictationInput"]
        NL_Event["ThreadEventStream"]
    end

    subgraph "CodeEntitySpace"
        MessagingHandler["createMessagingInboundHandler (messaging-inbound.ts)"]
        VoiceRoutes["mountVoiceHttpRoutes (voice.ts)"]
        WebhookRoutes["mountWebhookHttpRoutes (webhook.ts)"]
        RealtimeFanout["PostgresRealtimeFanout (app.ts)"]
    end

    NL_Webhook -->|InboundPost| MessagingHandler
    NL_Voice -->|AudioStream| VoiceRoutes
    NL_Event -->|Fanout| RealtimeFanout
    MessagingHandler -->|TriggersRoutine| WebhookRoutes

    style NL_Webhook stroke-dasharray: 5 5
    style NL_Voice stroke-dasharray: 5 5
    style NL_Event stroke-dasharray: 5 5
```
Sources: [apps/api/src/app.ts:106-123](), [apps/api/src/messaging-inbound.ts:106-109](), [apps/api/src/voice.ts]()

### The oRPC Router & Contract (`appContract`)

Rakazo uses **oRPC** to maintain end-to-end type safety between server routers (`apps/api/src/router.ts`) and client SDKs. The `appContract` defines the complete RPC surface across domain endpoints [packages/contracts/src/rpc.ts:159-211]():

*   **`spaces`**: Workspace navigation, creation, and secure isolation [packages/contracts/src/rpc.ts:183-192]().
*   **`bots`**: Bot CRUD operations, reordering, archiving, and duplication [packages/contracts/src/domain.ts:50-82](), [packages/contracts/src/rpc.ts:159-211]().
*   **`groups`**: Multi-bot chat groups and configuration [packages/contracts/src/domain.ts:114-128](), [packages/contracts/src/rpc.ts:159-211]().
*   **`threads`**: Real-time messaging, subscriptions via Server-Sent Events (`subscribe`), sending messages, and stopping runs [packages/contracts/src/rpc.ts:1-2](), [packages/contracts/src/rpc.ts:159-211]().
*   **`computer`**: Sandbox lifecycle control, including booting, stopping, terminal input, file access, and takeover [packages/contracts/src/domain.ts:14-15](), [packages/contracts/src/rpc.ts:159-211]().
*   **`models`**: Model catalogs, connection setup, and OAuth flows for LLM providers [packages/contracts/src/rpc.ts:56-59]().
*   **`memory`**: Markdown-backed long-term memory document management [packages/contracts/src/rpc.ts:47]().
*   **`routines`**: Cron and webhook-triggered automated bot tasks [packages/contracts/src/rpc.ts:37]().
*   **`updater`**: Product update status checks and upgrade executions [packages/contracts/src/rpc.ts:65-68]().

Sources: [packages/contracts/src/rpc.ts:159-211](), [apps/api/src/router.ts:1-120]()

### Request Lifecycle Diagram

Title: "RPC Request Execution Lifecycle"
```mermaid
sequenceDiagram
    participant Client
    participant Hono as "HonoServer (app.ts)"
    participant Auth as "BetterAuth"
    participant oRPC as "ORPCHandler (router.ts)"
    participant DB as "PostgreSQL (Prisma)"
    participant Executor as "RunExecutor"

    Client->>Hono: "POST /rpc/threads/send"
    Hono->>Auth: "getSession(headers)"
    Auth-->>Hono: "Actor (User + Workspace)"
    Hono->>oRPC: "handle(request, context)"
    oRPC->>oRPC: "Validate Input via Zod"
    oRPC->>DB: "appendEventInTransaction"
    oRPC->>Executor: "enqueueRunContinuation"
    Executor-->>oRPC: "Run Scheduled"
    oRPC-->>Hono: "RPC Response"
    Hono-->>Client: "200 OK { runId }"
```
Sources: [apps/api/src/app.ts:73-99](), [apps/api/src/router.ts:1-120]()

### Webhooks and External Ingestion Endpoints

In addition to the primary oRPC surface, the API server mounts specialized HTTP routes for external inbound triggers:
*   **Messaging Webhooks**: Mounted via `mountMessagingWebhookRoutes` to receive inbound webhooks from platforms like Telegram, Slack, WhatsApp, and Lark [apps/api/src/app.ts:110](), [apps/api/src/messaging-inbound.ts:106-109]().
*   **General Webhooks**: Handled via `mountWebhookHttpRoutes` for triggers and bot webhook configurations [apps/api/src/app.ts:123](), [apps/api/src/webhook.ts]().
*   **Voice Routes**: Mounted via `mountVoiceHttpRoutes` for dictation and Text-to-Speech HTTP operations [apps/api/src/app.ts:122](), [apps/api/src/voice.ts]()

Sources: [apps/api/src/app.ts:110-123](), [apps/api/src/webhook.ts](), [apps/api/src/voice.ts]()

---

