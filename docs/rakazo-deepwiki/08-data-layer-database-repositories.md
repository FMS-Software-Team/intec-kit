# Data Layer: Database & Repositories

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.test.ts](apps/api/src/router.test.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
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



## Purpose and Scope
This page covers the data layer of Rakazo, detailing the persistence architecture, Prisma ORM schema design, multi-tenant workspace isolation, repository patterns via `createRepos`, database migrations, encrypted model credentials, and messaging infrastructure tables.

Sources: `[packages/db/prisma/schema.prisma:1-191](), [packages/db/src/repos.ts:103-178]()`

---

## Prisma Schema & Core Models

The database schema is defined in `[packages/db/prisma/schema.prisma:1-191]()`. It models the entire lifecycle of autonomous agents, multi-tenant workspace isolation, hierarchical bot definitions, execution histories, sandboxed computers, memory documents, and external effects.

### Principal Models

| Model | Purpose | Key Fields |
| :--- | :--- | :--- |
| `Organization` | The primary multi-tenancy workspace root. | `id`, `slug`, `name`, `metadata` |
| `Space` | A security and privacy boundary within an organization. | `id`, `organizationId`, `name`, `isDefault` |
| `Bot` | Represents an agent's identity, prompt instructions, and tool configurations. | `id`, `spaceId`, `name`, `instructions`, `parentBotId`, `modelProvider`, `modelId` |
| `ChatGroup` | A multi-agent conversation group container. | `id`, `spaceId`, `name`, `pinned` |
| `Thread` | A container for conversation message history tied to a bot or group. | `id`, `spaceId`, `botId`, `groupId`, `unread` |
| `Run` | Represents a single execution cycle or turn of an agent runtime. | `id`, `status`, `trigger`, `botId`, `threadId` |
| `Task` | Tracks sub-tasks or structured milestones within a run. | `id`, `runId`, `status`, `title` |
| `Computer` | Tracks the state, mode, and provider references of agent sandboxes. | `id`, `spaceId`, `botId`, `scope`, `state`, `providerRef` |
| `Routine` | Scheduled or event-triggered automated routines (cron, webhook). | `id`, `spaceId`, `botId`, `cron`, `enabled` |
| `McpServer` | Model Context Protocol (MCP) server integration configurations. | `id`, `spaceId`, `userId`, `transport`, `endpoint` |
| `Connection` | External third-party account and OAuth connection state. | `id`, `spaceId`, `userId`, `connectorId`, `provider`, `status` |
| `MemoryDocument` | Long-term knowledge base stored as Markdown files. | `id`, `spaceId`, `path`, `content`, `scope` |
| `Artifact` | Files and attachments generated during agent execution runs. | `id`, `spaceId`, `runId`, `mimeType`, `size` |
| `ExternalEffect` | Records external actions, tool calls, and approval requirements. | `id`, `spaceId`, `runId`, `effect`, `status` |

Sources: `[packages/db/prisma/schema.prisma:10-191]()`

### Key Entity Relationships

Title: Database Entity Relationship Diagram
```mermaid
erDiagram
    ORGANIZATION ||--o{ SPACE : "contains"
    SPACE ||--o{ BOT : "owns"
    SPACE ||--o{ CHAT_GROUP : "owns"
    SPACE ||--o{ THREAD : "contains"
    BOT ||--|| THREAD : "has_one"
    CHAT_GROUP ||--|| THREAD : "has_one"
    BOT ||--o{ RUN : "executes"
    BOT ||--|| COMPUTER : "owns_sandbox"
    BOT ||--o{ ROUTINE : "scheduled_tasks"
    THREAD ||--o{ RUN : "history"
    RUN ||--o{ ARTIFACT : "produces"
    RUN ||--o{ EXTERNAL_EFFECT : "triggers"
    SPACE ||--o{ MCP_SERVER : "configures"
    SPACE ||--o{ CONNECTION : "authorizes"
```
Sources: `[packages/db/prisma/schema.prisma:10-191]()`

---

## Data Access Layer: Repositories & `createRepos`

The `createRepos` function in `[packages/db/src/repos.ts:103-178]()` exposes a repository factory pattern providing domain queries and mutations. Operations are scoped to an `Actor` context (`spaceId`, `userId`) to enforce workspace separation.

### Bot Creation & Initialization Lifecycle
When a bot or space is provisioned, repositories execute transactional orchestration to initialize auxiliary entities such as threads, computer records, agent homes, and default memory documents.

Title: Bot Initialization Transaction Flow
```mermaid
sequenceDiagram
    participant API as "router.ts"
    participant Repos as "createRepos"
    participant DB as "PrismaClient"
    
    API->>Repos: "createBot(actor, input)"
    Repos->>DB: "prisma.$transaction()"
    DB->>DB: "tx.bot.create()"
    DB->>DB: "tx.thread.create()"
    DB->>DB: "tx.computer.create()"
    DB->>DB: "tx.agentHome.create()"
    DB->>DB: "tx.memoryDocument.create()"
    DB-->>Repos: "Transaction Committed"
    Repos-->>API: "Bot"
```
Sources: `[packages/db/src/repos.ts:103-178](), [apps/api/src/router.ts:1-135]()`

---

## Model Credentials & Messaging Tables

Credential persistence and messaging infrastructure are modeled using specialized database tables linked to users and spaces.

- **Model Credentials**: Tables such as `UserModelCredential` and `UserVoiceCredential` store encrypted API keys and OAuth tokens for LLM and voice providers, managed via helper functions in `[packages/db/src/model-credentials.ts:1-92]()`.
- **Messaging Tables**: Tables like `MessagingIdentity`, `MessagingChannelMembership`, and `MessagingLinkedIdentity` (found in `[packages/db/prisma/schema.prisma:10-191]()`) support inbound and outbound adapters for Slack, Telegram, Feishu, and WhatsApp bridges.

Sources: `[packages/db/prisma/schema.prisma:10-191](), [packages/db/src/model-credentials.ts:1-92]()`

---

## System Mapping: Code to Data Entities

The following diagrams bridge natural language concepts and system operations to exact code identifiers in the codebase.

Title: Natural Language to Code Entity Space - Execution & Knowledge
```mermaid
graph LR
    subgraph "NaturalLanguageSpace"
        A["Agent Execution Run"]
        B["Agent Knowledge Base"]
        C["Sandbox Environment"]
    end

    subgraph "CodeEntitySpace"
        A --> RUN["Run (packages/contracts/src/domain.ts:1-140)"]
        A --> TASK["Task (packages/db/prisma/schema.prisma:1-191)"]
        B --> MEM["MemoryDocument (packages/contracts/src/domain.ts:1-50)"]
        C --> COMP["ComputerStatus (packages/contracts/src/domain.ts:1-50)"]
    end
```
Sources: `[packages/contracts/src/domain.ts:1-74](), [packages/db/prisma/schema.prisma:10-191]()`

Title: Natural Language to Code Entity Space - Identity & Hierarchy
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        U["User Account"]
        W["Workspace / Space"]
        B["Agent Identity"]
    end

    subgraph "CodeEntitySpace"
        U --- USER_M["User (packages/db/prisma/schema.prisma:24-51)"]
        W --- ORG_M["Space (packages/db/prisma/schema.prisma:195-210)"]
        B --- BOT_M["Bot (packages/contracts/src/domain.ts:50-83)"]
        BOT_M -- "parentBotId" --> BOT_M
    end
```
Sources: `[packages/db/prisma/schema.prisma:24-210](), [packages/contracts/src/domain.ts:50-83]()`

---

## Database Migrations & Testing

Rakazo manages schema evolutions using Prisma Migrate under `packages/db/prisma/migrations/`. 
- Migrations handle self-referencing relationships (`parentBotId`), computer configuration flags, and multi-tenant isolation constraints.
- The data layer is verified through integration suites such as `[packages/testkit/src/journeys.test.ts:1-131]()` and `[packages/testkit/src/authorization.test.ts:1-58]()`, ensuring strict isolation between user workspaces and correct transaction rollback semantics.

Sources: `[packages/testkit/src/journeys.test.ts:1-131](), [packages/testkit/src/authorization.test.ts:1-58]()`

---

