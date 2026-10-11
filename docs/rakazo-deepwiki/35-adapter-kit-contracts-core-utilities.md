# Adapter Kit, Contracts & Core Utilities

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/artifacts.ts](apps/api/src/artifacts.ts)
- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
- [apps/mobile/app/routine.tsx](apps/mobile/app/routine.tsx)
- [apps/mobile/lib/pick-attachments.test.ts](apps/mobile/lib/pick-attachments.test.ts)
- [apps/mobile/lib/routine.test.ts](apps/mobile/lib/routine.test.ts)
- [apps/mobile/lib/routine.ts](apps/mobile/lib/routine.ts)
- [packages/adapter-kit/src/interfaces.ts](packages/adapter-kit/src/interfaces.ts)
- [packages/adapters/src/child-bots.test.ts](packages/adapters/src/child-bots.test.ts)
- [packages/adapters/src/child-bots.ts](packages/adapters/src/child-bots.ts)
- [packages/adapters/src/computer-lifecycle.test.ts](packages/adapters/src/computer-lifecycle.test.ts)
- [packages/adapters/src/computer-lifecycle.ts](packages/adapters/src/computer-lifecycle.ts)
- [packages/adapters/src/computer-reuse.test.ts](packages/adapters/src/computer-reuse.test.ts)
- [packages/adapters/src/computer-workspace.test.ts](packages/adapters/src/computer-workspace.test.ts)
- [packages/adapters/src/computer-workspace.ts](packages/adapters/src/computer-workspace.ts)
- [packages/adapters/src/docker-sandbox.test.ts](packages/adapters/src/docker-sandbox.test.ts)
- [packages/adapters/src/docker-sandbox.ts](packages/adapters/src/docker-sandbox.ts)
- [packages/adapters/src/host-aware-sandbox.ts](packages/adapters/src/host-aware-sandbox.ts)
- [packages/adapters/src/thread-artifacts.test.ts](packages/adapters/src/thread-artifacts.test.ts)
- [packages/adapters/src/thread-artifacts.ts](packages/adapters/src/thread-artifacts.ts)
- [packages/contracts/src/attachments.ts](packages/contracts/src/attachments.ts)
- [packages/contracts/src/domain.ts](packages/contracts/src/domain.ts)
- [packages/contracts/src/rpc.ts](packages/contracts/src/rpc.ts)
- [packages/core/src/attachments.test.ts](packages/core/src/attachments.test.ts)
- [packages/core/src/attachments.ts](packages/core/src/attachments.ts)
- [packages/core/src/cron.test.ts](packages/core/src/cron.test.ts)
- [packages/core/src/cron.ts](packages/core/src/cron.ts)
- [packages/core/src/events.test.ts](packages/core/src/events.test.ts)
- [packages/core/src/events.ts](packages/core/src/events.ts)
- [packages/db/prisma/schema.prisma](packages/db/prisma/schema.prisma)
- [packages/db/src/repos.test.ts](packages/db/src/repos.test.ts)
- [packages/db/src/repos.ts](packages/db/src/repos.ts)
- [packages/testkit/src/attachments.test.ts](packages/testkit/src/attachments.test.ts)
- [packages/testkit/src/authorization.test.ts](packages/testkit/src/authorization.test.ts)
- [packages/testkit/src/journeys.test.ts](packages/testkit/src/journeys.test.ts)

</details>



This page documents the foundational interfaces and shared logic powering the Rakazo monorepo. The **Adapter Kit** defines provider-agnostic interfaces for sandboxes, LLMs, and storage, while **Contracts** establish data structures for RPC, domain models, events, and desktop integrations. **Core Utilities** provide cross-package logic for cron scheduling, event streaming projections, attachment validation, computer idle tracking, and background job reconciliation.

## 1. Adapter Kit Interfaces

The `adapter-kit` package defines standard TypeScript interfaces that infrastructure and capability implementations must satisfy. This abstraction enables the `RunExecutor` and API server to interact with diverse execution environments and third-party tools uniformly.

### 1.1. Core Interfaces

| Interface | Purpose | Key Methods / Properties |
| :--- | :--- | :--- |
| `SandboxProvider` | Manages isolated execution environments (containers/VMs). | `provision`, `prepare`, `execute`, `connectScreen`, `snapshot`, `destroy` [packages/adapter-kit/src/interfaces.ts:89-174]() |
| `ConnectorProvider` | Integrates external tools (e.g., Composio). | `discoverTools`, `resolveCall`, `execute` [packages/adapter-kit/src/interfaces.ts:176-185]() |
| `ConnectionAuthProvider` | Handles OAuth flows for external connections. | `begin`, `complete`, `revoke` [packages/adapter-kit/src/interfaces.ts:187-198]() |
| `ManagedConnectorProvider` | Extends `ConnectorProvider` with catalog and connection lifecycle management. | `catalog`, `listConnectedExternalIds`, `connectionReady` [packages/adapter-kit/src/interfaces.ts:200-208]() |
| `MemoryStore` | Handles long-term agent memory and semantic search. | `read`, `search`, `commit`, `exportMarkdown`, `importMarkdown` [packages/adapter-kit/src/interfaces.ts:210-210]() |

**Entity Mapping: Adapter Interface Interaction**
```mermaid
graph TD
    subgraph "ExecutionController"
        A["AgentRuntimeProvider.launch"]
        B["AgentRuntimeProvider.reply"]
    end

    subgraph "AdapterKitEntities"
        S["SandboxProvider.execute"]
        M["MemoryStore.search"]
        C["ConnectorProvider.execute"]
        H["AgentHomeStore.writeFile"]
        AS["ArtifactStore.put"]
    end

    B -->|"CommandRequest"| S
    B -->|"MemorySearchRequest"| M
    B -->|"ConnectorCall"| C
    B -->|"PortableFile"| H
    B -->|"ArtifactPut"| AS

    style A fill:none,stroke:#333,stroke-width:2px
    style B fill:none,stroke:#333,stroke-width:2px
    style S fill:none,stroke:#333,stroke-width:2px
    style M fill:none,stroke:#333,stroke-width:2px
    style C fill:none,stroke:#333,stroke-width:2px
    style H fill:none,stroke:#333,stroke-width:2px
    style AS fill:none,stroke:#333,stroke-width:2px
```

Sources:
- [packages/adapter-kit/src/interfaces.ts:89-210]()

---

## 2. Contracts

The `contracts` package defines shared TypeScript types and contracts used across the monorepo, guaranteeing parity between the API server (`apps/api`), the background worker (`apps/worker`), and client apps.

### 2.1. RPC, Domain & Event Surfaces
- **`rpc.ts`**: Specifies the `appContract` oRPC surface, covering spaces, bots, groups, threads, computers, models, memory, routines, MCP connections, and system capabilities [packages/contracts/src/rpc.ts:159-211]().
- **`domain.ts`**: Defines core domain models (`Space`, `Bot`, `Thread`, `Run`, `Computer`, `Routine`) shared across the data layer and presentation tier, including helper routines like `truncateReplyQuote` [packages/contracts/src/domain.ts:50-109]().
- **`events.ts`**: Formalizes `ProductEvent`, `MessageBlock`, and real-time synchronization payloads.
- **`desktop.ts`**: Houses constants and types specific to the desktop host, such as `LOCAL_SETTINGS_PAGE` [packages/contracts/src/desktop.ts:1-2]() referenced by navigation routines [apps/web/src/App.tsx:34]().
- **`attachments.ts`**: Defines attachment structures like `PortableFile` and `ArtifactPut`.

Sources:
- [packages/contracts/src/rpc.ts:1-211]()
- [packages/contracts/src/domain.ts:1-109]()
- [packages/contracts/src/desktop.ts:1-2]()
- [apps/web/src/App.tsx:2]()

---

## 3. Core Utilities

The `core` package supplies cross-cutting helper modules for scheduling, security guards, event projection, attachment processing, and computer idle management.

### 3.1. Cron & Scheduling Logic
Rakazo translates human schedules into standard cron expressions using helper functions in `packages/core/src/cron.ts`.

- **`cronFromPreset`**: Maps preset configurations (`CronPresetInput`) into 5-field cron strings or the one-shot sentinel `@once` [packages/core/src/cron.ts:59-77]().
- **`presetFromCron`**: Reverses raw cron syntax back into UI-friendly preset objects [packages/core/src/cron.ts:79-132]().
- **`nextCronDate`**: Computes the upcoming `Date` for a recurring schedule using `croner` [packages/core/src/cron.ts:176-190]().
- **`resolveRoutineNextRunAt`**: Determines routine execution timestamps, preserving existing timestamps for one-shot routines (`@once`) [packages/core/src/cron.ts:166-174]().

**Entity Mapping: Cron Schedule Resolution Flow**
```mermaid
graph TD
    CP["CronPresetInput"] -->|"cronFromPreset"| CS["CronString"]
    CS -->|"nextCronDate"| DT["NextExecutionDate"]
    ONC["OnceSentinel"] -->|"resolveRoutineNextRunAt"| PST["PreservedExistingDate"]

    style CP fill:none,stroke:#333,stroke-width:2px
    style CS fill:none,stroke:#333,stroke-width:2px
    style DT fill:none,stroke:#333,stroke-width:2px
    style ONC fill:none,stroke:#333,stroke-width:2px
    style PST fill:none,stroke:#333,stroke-width:2px
```

Sources:
- [packages/core/src/cron.ts:1-195]()

### 3.2. Events & Run State Projection
The event processing utilities in `packages/core/src/events.ts` turn raw database event rows into structured thread histories for web and mobile clients.

- **`projectMessages`**: Consumes raw thread events and groups them into `ThreadMessage[]`, handling streaming text tokens, tool steps, and live subagent states [packages/core/src/events.ts:4-160]().
- **`reduceLiveMessageBlocks`**: Updates live message blocks in response to progress or tool activity updates [packages/core/src/events.ts:194-209]().
- **`runFailureError`**: Safely extracts, trims, and clamps failure error messages from `run.failed` payloads [packages/core/src/events.ts:175-188]().

Sources:
- [packages/core/src/events.ts:1-188]()

### 3.3. Attachments & Validation
The `packages/core/src/attachments.ts` module validates file uploads and decodes base64 content securely without risking V8 call-stack overflows on large payloads.

- **`decodeAttachmentBase64`**: Validates base64 structure using a non-recursive checker (`isWellFormedBase64`) and enforces the 10 MiB size limit (`ATTACHMENT_MAX_BYTES`) [packages/core/src/attachments.test.ts:23-37]() [packages/core/src/attachments.ts:28-56]().
- **`inferAttachmentMimeType`**: Resolves file MIME types from extensions and reported headers [packages/core/src/attachments.ts:154-166]().
- **`blocksToAgentHistoryText`**: Serializes message blocks into agent prompt history strings [packages/core/src/attachments.ts:105-126]().

Sources:
- [packages/core/src/attachments.ts:1-188]()
- [packages/core/src/attachments.test.ts:1-112]()

### 3.4. Computer Idle Management & Run Work Cancellation
The `packages/adapters/src/computer-idle.ts` module implements shell scripts and heuristic probes to detect active background work in sandboxes and safely terminate abandoned processes.

- **`BACKGROUND_WORK_LAUNCH`**: Wraps background commands with a file descriptor marker in `/tmp/rakazo-background-*` [packages/adapters/src/computer-idle.ts:16-25]().
- **`CANCEL_COMPUTER_RUN_WORK`**: Generates shell argv scripts to send `TERM` and then `KILL` signals to processes holding background work markers or matching run signatures [packages/adapters/src/computer-idle.ts:28-79]().
- **`cancelComputerRunWork`**: Executes process termination commands via `sandbox.execute()` [packages/adapters/src/computer-idle.ts:121-140]().
- **`BACKGROUND_WORK_PROBE`**: Scans `/proc` or `lsof` file descriptors to check whether background markers remain active [packages/adapters/src/computer-idle.ts:142-165]().

Sources:
- [packages/adapters/src/computer-idle.ts:1-167]()

### 3.5. Job Reconciler & Schedule Tools
The job management utilities ensure background tasks such as `run.continue`, `routine.wakeup`, and `computer.control-expire` are reliably enqueued and recovered after worker restarts.

- **`createJobReconciler`**: Scans Prisma models for pending runs, due routines, and expired leases, enqueuing them through the `JobPublisher` interface [packages/adapters/src/job-reconciler.test.ts:42-196]() [packages/adapters/src/job-reconciler.ts:1-412]().
- **`resolveScheduleTiming`**: Validates scheduling rules from tool inputs, rejecting invalid intervals or past one-shot dates [packages/adapters/src/schedule-tools.ts:43-153]() [packages/adapters/src/schedule-tools.test.ts:14-88]().
- **`createScheduleFromTool`**: Persists a new bot routine and schedules its initial wakeup job [packages/adapters/src/schedule-tools.test.ts:160-197]() [packages/adapters/src/schedule-tools.ts:175-194]().

Sources:
- [packages/adapters/src/job-reconciler.test.ts:1-196]()
- [packages/adapters/src/schedule-tools.ts:1-194]()
- [packages/adapters/src/schedule-tools.test.ts:1-197]()

---

