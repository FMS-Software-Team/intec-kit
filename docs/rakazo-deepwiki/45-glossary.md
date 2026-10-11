# Glossary

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
- [apps/api/src/thread-message-pages.test.ts](apps/api/src/thread-message-pages.test.ts)
- [apps/api/src/thread-message-pages.ts](apps/api/src/thread-message-pages.ts)
- [apps/api/src/thread-target.test.ts](apps/api/src/thread-target.test.ts)
- [apps/api/src/thread-target.ts](apps/api/src/thread-target.ts)
- [infra/sandboxes/computer/Dockerfile](infra/sandboxes/computer/Dockerfile)
- [infra/sandboxes/computer/rakazo-browser](infra/sandboxes/computer/rakazo-browser)
- [infra/sandboxes/computer/start.sh](infra/sandboxes/computer/start.sh)
- [infra/sandboxes/supervisor/src/computer-loopback.test.ts](infra/sandboxes/supervisor/src/computer-loopback.test.ts)
- [infra/sandboxes/supervisor/src/computer-spec.test.ts](infra/sandboxes/supervisor/src/computer-spec.test.ts)
- [infra/sandboxes/supervisor/src/computer-spec.ts](infra/sandboxes/supervisor/src/computer-spec.ts)
- [infra/sandboxes/supervisor/src/index.test.ts](infra/sandboxes/supervisor/src/index.test.ts)
- [infra/sandboxes/supervisor/src/index.ts](infra/sandboxes/supervisor/src/index.ts)
- [infra/sandboxes/supervisor/src/supervisor-logic.ts](infra/sandboxes/supervisor/src/supervisor-logic.ts)
- [packages/adapter-kit/src/types.ts](packages/adapter-kit/src/types.ts)
- [packages/adapters/src/builtin-tools.ts](packages/adapters/src/builtin-tools.ts)
- [packages/adapters/src/executor.test.ts](packages/adapters/src/executor.test.ts)
- [packages/adapters/src/executor.ts](packages/adapters/src/executor.ts)
- [packages/adapters/src/index.ts](packages/adapters/src/index.ts)
- [packages/adapters/src/pi-runtime-tool-dispatch.test.ts](packages/adapters/src/pi-runtime-tool-dispatch.test.ts)
- [packages/adapters/src/pi-runtime.ts](packages/adapters/src/pi-runtime.ts)
- [packages/adapters/src/sandbox-conformance.test.ts](packages/adapters/src/sandbox-conformance.test.ts)
- [packages/adapters/src/scripted-runtime.test.ts](packages/adapters/src/scripted-runtime.test.ts)
- [packages/adapters/src/scripted-runtime.ts](packages/adapters/src/scripted-runtime.ts)
- [packages/adapters/src/tool-text.ts](packages/adapters/src/tool-text.ts)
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



## Purpose and Scope

This glossary defines technical terms, domain concepts, and architectural patterns used within the Rakazo codebase. It serves as a comprehensive technical reference for engineers to map high-level architecture and natural language terminology to specific code entities, schema definitions, and implementation modules.

---

## Core Entities

| Term | Definition | Code Pointers |
| :--- | :--- | :--- |
| **Space** | A primary privacy boundary and organizational unit for users, bots, and groups. Users can belong to multiple spaces, isolating data and resources. | `SpaceSchema` [packages/contracts/src/domain.ts:195-203](); `Space` model [packages/db/prisma/schema.prisma:195-203]() |
| **Bot** | A persistent AI agent entity. Each bot possesses its own execution state, dedicated or shared `Thread`, `Computer`, `Memory`, and `Routines`. | `BotSchema` [packages/contracts/src/domain.ts:50-82](); `Bot` model [packages/db/prisma/schema.prisma:205-229]() |
| **Group** | A collection of bots that can interact collaboratively with each other and with users in a shared multi-bot communication thread. | `GroupSchema` [packages/contracts/src/domain.ts:114-127](); `GroupDetailSchema` [packages/contracts/src/domain.ts:151-154]() |
| **Thread** | The persistent communication history between a user and a specific bot or group. All events, messages, progress updates, and tool invocations are stored here. | `ThreadSnapshotSchema` [packages/contracts/src/rpc.ts:76](); `Thread` model [packages/db/prisma/schema.prisma:231-240]() |
| **Run** | A single execution turn of an agent processing an objective. Transitions through states like `queued`, `leased`, `running`, and `completed`. | `createRunExecutor` [packages/adapters/src/executor.ts:8](); `Run` model [packages/db/prisma/schema.prisma:242-256]() |
| **Task** | The high-level objective assigned to a bot, typically originating from an inbound user message, follow-up, webhook, or routine wakeup. | `Task` model [packages/db/prisma/schema.prisma:258-267]() |
| **Routine** | A scheduled automated task for a bot, defined by a Cron expression, webhook trigger, or event schedule. | `RoutineSchema` [packages/contracts/src/rpc.ts:61](); `routineWakeupJob` [packages/adapters/src/executor.ts:35]() |
| **Artifact** | A file or persistent data object generated or referenced by a bot during an execution run (e.g., downloaded images, logs, or exports). | `ArtifactSchema` [packages/contracts/src/rpc.ts:19](); `Artifact` model [packages/db/prisma/schema.prisma:269-278]() |

Sources: [packages/contracts/src/domain.ts:50-82](), [packages/contracts/src/domain.ts:114-127](), [packages/contracts/src/domain.ts:151-154](), [packages/contracts/src/domain.ts:195-203](), [packages/contracts/src/rpc.ts:19](), [packages/contracts/src/rpc.ts:61](), [packages/contracts/src/rpc.ts:76](), [packages/db/prisma/schema.prisma:195-203](), [packages/db/prisma/schema.prisma:205-229](), [packages/db/prisma/schema.prisma:231-240](), [packages/db/prisma/schema.prisma:242-256](), [packages/db/prisma/schema.prisma:258-267](), [packages/db/prisma/schema.prisma:269-278](), [packages/adapters/src/executor.ts:35]()

---

## Run Lifecycle & Control

### Run / Lease / Fence
A `Run` represents a single execution of an agent's thought process. To ensure distributed atomicity and prevent concurrent race conditions across worker nodes, a run acquires an execution `Lease` on the bot's computer (`acquireComputerExecutionLease` [packages/adapters/src/executor.ts:212]()). The lease is protected by a `Fence`, an incrementing counter (`nextFence` [packages/adapters/src/executor.ts:81]()) ensuring only the current lease holder can commit state changes or write history.

### Attempt
A `Run` can execute across multiple attempts (`attemptId`). If a run encounters transient errors or pauses, subsequent attempts pick up from check-pointed state.

### Steering Message
An asynchronous message sent by a user to an active run (`claimSteering` [packages/db/src/events.ts:49]()), intended to guide, redirect, or interrupt its current loop without destroying the execution context.

### ExternalEffect
Represents an action performed by an agent that has real-world impact outside Rakazo (such as sending an email, executing a financial transaction, or modifying external resources). These require approval gates. The `completeExternalEffect` function [packages/adapters/src/executor.ts:153]() is used to mark an external effect as completed.

### Diagram: Natural Language Space to Code Entity Space (Run Flow)

Title: "Run Execution and Lease Flow"

```mermaid
graph TD
    UserMessage["User Message"] --> SendUserMessage["events.sendUserMessage"]
    SendUserMessage --> CreateRun["Create Run Record"]
    CreateRun --> AcquireLease["acquireComputerExecutionLease"]
    AcquireLease -- "Lease & Fence" --> RunExecutor["createRunExecutor"]
    RunExecutor -- "Agent Logic" --> AgentRuntime["PiAgentRuntime"]
    AgentRuntime -- "Tool Calls" --> ExternalEffect["ExternalEffect"]
    ExternalEffect -- "User Approval" --> SteeringMessage["claimSteering"]
    AgentRuntime -- "Output" --> FinalizeRun["events.finalizeRun"]
    FinalizeRun --> ReleaseLease["releaseComputerExecutionLease"]
    ReleaseLease --> RunCompleted["Run Completed"]

    classDef default fill:#fff,stroke:#333,stroke-width:2px;
    classDef code fill:#f9f9f9,stroke:#666,stroke-width:1px;

    SendUserMessage:::code
    AcquireLease:::code
    RunExecutor:::code
    AgentRuntime:::code
    ExternalEffect:::code
    SteeringMessage:::code
    FinalizeRun:::code
    ReleaseLease:::code
```

Sources: [packages/adapters/src/executor.ts:81](), [packages/adapters/src/executor.ts:153](), [packages/adapters/src/executor.ts:212](), [packages/db/src/events.ts:49]()

---

## Computer & Sandbox Jargon

### Team vs Private Computer
*   **Team Computer**: A shared computer environment accessible by multiple bots within a space, enabling multi-bot collaboration and shared workspace storage (`teamBotWorkspaceDirectory` [packages/adapters/src/executor.ts:226]()).
*   **Private Computer**: A dedicated, fully isolated computer environment allocated exclusively to a single bot.
Distinguished via `computerMode` in `BotSchema` [packages/contracts/src/domain.ts:68]().

### Takeover
A state where a human operator takes control of the bot's graphical desktop via NoVNC (`holdComputerExecutionLeaseForTakeover` [packages/adapters/src/executor.ts:214]()). Autonomous execution is paused while the user performs sensitive operations.

### Sandbox Supervisor
A standalone Hono-based sidecar service (`infra/sandboxes/supervisor`) that interacts directly with the Docker socket. It isolates the main API server from Docker daemon privileges, managing container creation, resource ceilings, and networking. The `supervisorApp` [infra/sandboxes/supervisor/src/index.ts:131]() is the main Hono application.

### Screen Proxy
A service layer responsible for securely streaming the live graphical display of a computer container to web and mobile clients using NoVNC and signed tokens (`screenUrlWithToken` [infra/sandboxes/supervisor/src/computer-spec.ts:51]()).

### Diagram: Natural Language Space to Code Entity Space (Sandbox System)

Title: "Sandbox and Computer System Architecture"

```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        A["Bot Computer"]
        B["Isolation Layer"]
        C["Host Access"]
        D["User Interaction"]
    end

    subgraph "CodeEntitySpace"
        A --- ComputerModeSchema["ComputerModeSchema"]
        B --- SandboxProviderInterface["SandboxProvider"]
        SandboxProviderInterface --- DockerSandboxProvider["DockerSandboxProvider"]
        SandboxProviderInterface --- E2BSandboxProvider["E2BSandboxProvider"]
        C --- DesktopSandboxProvider["DesktopSandboxProvider"]
        D --- TakeoverLease["holdComputerExecutionLeaseForTakeover"]
        D --- ScreenProxy["screenUrlWithToken"]
    end
    
    ComputerModeSchema --> ContractsDomain["packages/contracts/src/domain.ts"]
    SandboxProviderInterface --> AdapterKitTypes["packages/adapter-kit/src/types.ts"]
    DockerSandboxProvider --> AdaptersDockerSandbox["packages/adapters/src/docker-sandbox.ts"]
    DesktopSandboxProvider --> AdaptersDesktopSandbox["packages/adapters/src/desktop-sandbox.ts"]
    TakeoverLease --> AdaptersExecutor["packages/adapters/src/executor.ts"]
    ScreenProxy --> SupervisorComputerSpec["infra/sandboxes/supervisor/src/computer-spec.ts"]

    classDef default fill:#fff,stroke:#333,stroke-width:2px;
    classDef code fill:#f9f9f9,stroke:#666,stroke-width:1px;
    ComputerModeSchema:::code
    SandboxProviderInterface:::code
    DockerSandboxProvider:::code
    E2BSandboxProvider:::code
    DesktopSandboxProvider:::code
    TakeoverLease:::code
    ScreenProxy:::code
```

Sources: [packages/contracts/src/domain.ts:68](), [packages/adapters/src/executor.ts:214](), [packages/adapters/src/executor.ts:226](), [infra/sandboxes/supervisor/src/index.ts:131](), [infra/sandboxes/supervisor/src/computer-spec.ts:51]()

---

## Agent Runtime & LLM Terms

### Pi runtime
The default underlying agent execution engine (`PiAgentRuntime` [packages/adapters/src/pi-runtime.ts:150]()), which wraps `@earendil-works/pi-agent-core` to manage the LLM message loop, thinking levels, tool dispatch, history compaction, and event streaming.

### Skill
A discrete capability or tool made available to a bot. Skills include built-in utilities (`builtinAgentTools` [packages/adapters/src/builtin-tools.ts:144]()), user-taught playbooks (`TaughtSkillSchema` [packages/contracts/src/rpc.ts:75]()), and external integration capabilities.

### Scratchpad
A dedicated temporary storage area and memory context for an agent to record intermediate reasoning steps, notes, or execution observations (`ScratchpadItemSchema` [packages/contracts/src/rpc.ts:62]()).

### MCP (Model Context Protocol)
An open standard protocol used to securely connect LLMs to external data sources and tool servers (`McpServerSchema` [packages/contracts/src/rpc.ts:45]()).

### Connection
An authenticated integration link to a third-party service or API (e.g., via OAuth), managed through connection catalogs (`ConnectionSchema` [packages/contracts/src/rpc.ts:33]()).

### Capability
An installed integration package or tool source that registers tools and skills to a bot's runtime context (`CapabilityInstallSchema` [packages/contracts/src/rpc.ts:27]()).

Sources: [packages/adapters/src/pi-runtime.ts:150](), [packages/adapters/src/builtin-tools.ts:144](), [packages/contracts/src/rpc.ts:27](), [packages/contracts/src/rpc.ts:33](), [packages/contracts/src/rpc.ts:45](), [packages/contracts/src/rpc.ts:62](), [packages/contracts/src/rpc.ts:75]()

---

## Messaging & Real-Time Sync

### ProductEvent
A generic event record (`ProductEventSchema` [packages/contracts/src/rpc.ts:88]()) capturing any state change or communication item in the system (e.g., message creation, run progress, computer status updates) used for server-sent events (SSE) fanout.

### MessageBlock
The structured, atomic content unit inside a thread message. Messages consist of multiple typed blocks such as markdown text, tool calls, images, or interactive cards (`MessageBlock` [packages/db/src/events.ts:6]()).

### clientNonce
A unique client-generated string token (`clientNonce` [packages/contracts/src/rpc.ts:136]()) included in message send requests to guarantee idempotent processing and prevent duplicate submissions during network retries.

Sources: [packages/contracts/src/rpc.ts:88](), [packages/contracts/src/rpc.ts:136](), [packages/db/src/events.ts:6]()

---

## Infrastructure & Tooling

### Wakeup Driver
The mechanism responsible for scheduling and waking up background workers for routines and run continuations. Implemented primarily via Graphile Worker (`routineWakeupJob` [packages/adapters/src/executor.ts:35]()) or in-memory queues for testing.

### Updater
A sidecar container service (`infra/updater`) responsible for checking, planning, and applying server-side updates and image pinning securely via the API (`appContract.updater` [packages/contracts/src/rpc.ts:210]()).

### verify tiers
The structured test suites defined across the monorepo scripts:
*   `verify:fast`: Fast unit and isolated integration tests.
*   `verify`: Comprehensive integration and end-to-end tests.
*   `verify:providers`: External provider and sandbox canary suites.

Sources: [packages/contracts/src/rpc.ts:210](), [packages/adapters/src/executor.ts:35]()