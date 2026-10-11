# Run Executor & Agent Lifecycle

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/app.config.ts](apps/mobile/app.config.ts)
- [apps/mobile/lib/preview.test.ts](apps/mobile/lib/preview.test.ts)
- [apps/mobile/lib/preview.ts](apps/mobile/lib/preview.ts)
- [apps/mobile/modules/rakazo-notifications/android/src/main/java/com/rakazo/notifications/RakazoNotificationService.kt](apps/mobile/modules/rakazo-notifications/android/src/main/java/com/rakazo/notifications/RakazoNotificationService.kt)
- [apps/web/e2e/sidebar-preview-identifiers.spec.ts](apps/web/e2e/sidebar-preview-identifiers.spec.ts)
- [infra/sandboxes/computer/xcapture.c](infra/sandboxes/computer/xcapture.c)
- [packages/adapter-kit/src/types.ts](packages/adapter-kit/src/types.ts)
- [packages/adapters/src/approval-effect.test.ts](packages/adapters/src/approval-effect.test.ts)
- [packages/adapters/src/approval-effect.ts](packages/adapters/src/approval-effect.ts)
- [packages/adapters/src/builtin-tools.ts](packages/adapters/src/builtin-tools.ts)
- [packages/adapters/src/executor-approval-replay.test.ts](packages/adapters/src/executor-approval-replay.test.ts)
- [packages/adapters/src/executor-completion.test.ts](packages/adapters/src/executor-completion.test.ts)
- [packages/adapters/src/executor-computer-safety.test.ts](packages/adapters/src/executor-computer-safety.test.ts)
- [packages/adapters/src/executor-readonly-approval.test.ts](packages/adapters/src/executor-readonly-approval.test.ts)
- [packages/adapters/src/executor.test.ts](packages/adapters/src/executor.test.ts)
- [packages/adapters/src/executor.ts](packages/adapters/src/executor.ts)
- [packages/adapters/src/index.ts](packages/adapters/src/index.ts)
- [packages/adapters/src/lazy-tool-catalog.test.ts](packages/adapters/src/lazy-tool-catalog.test.ts)
- [packages/adapters/src/lazy-tool-catalog.ts](packages/adapters/src/lazy-tool-catalog.ts)
- [packages/adapters/src/pi-runtime-tool-dispatch.test.ts](packages/adapters/src/pi-runtime-tool-dispatch.test.ts)
- [packages/adapters/src/pi-runtime.ts](packages/adapters/src/pi-runtime.ts)
- [packages/adapters/src/release-watch-guidance.test.ts](packages/adapters/src/release-watch-guidance.test.ts)
- [packages/adapters/src/scripted-runtime.test.ts](packages/adapters/src/scripted-runtime.test.ts)
- [packages/adapters/src/scripted-runtime.ts](packages/adapters/src/scripted-runtime.ts)
- [packages/adapters/src/silent-reply.ts](packages/adapters/src/silent-reply.ts)
- [packages/adapters/src/task-catalog.test.ts](packages/adapters/src/task-catalog.test.ts)
- [packages/adapters/src/task-catalog.ts](packages/adapters/src/task-catalog.ts)
- [packages/adapters/src/tool-text.ts](packages/adapters/src/tool-text.ts)
- [packages/core/src/markdown-plain.test.ts](packages/core/src/markdown-plain.test.ts)
- [packages/core/src/markdown-plain.ts](packages/core/src/markdown-plain.ts)
- [packages/db/src/thread-listing.test.ts](packages/db/src/thread-listing.test.ts)
- [packages/db/src/thread-listing.ts](packages/db/src/thread-listing.ts)

</details>



The purpose and scope of this page is to detail the implementation of the **Run Executor**, which powers agent execution in Rakazo via `createRunExecutor` [packages/adapters/src/executor.ts:7](). This encompasses run leasing and fencing, heartbeats, model resolution, tool dispatch, builtin tools, subagent delegation, child bot management, external effects and action approvals, run finalization, and steering message handling.

## Execution Flow & Lease Mechanism

The run executor orchestrates the execution lifecycle of a `Run` record via `createRunExecutor` [packages/adapters/src/executor.ts:7](). To ensure that concurrent workers do not execute the same run twice, Rakazo employs database-backed leasing and fencing strategies.

1. **Lease Acquisition & Fencing**: When a worker attempts to process a run, it acquires an execution lease, advancing fences through lease managers [packages/adapters/src/executor.ts:181-189](), `nextFence` [packages/core:81]().
2. **Attempt Tracking & Lease Renewal**: Active runs maintain lease renewals and computer execution leases via `acquireComputerExecutionLease`, `renewComputerExecutionLease`, and `releaseComputerExecutionLease` [packages/adapters/src/executor.ts:212-218]().

Title: Run Executor Lease & Execution Flow
```mermaid
graph TD
    subgraph "Natural Language Space"
        Q["QueuedRun"] --> W["WorkerClaim"]
        W --> L["LeaseAndFence"]
    end

    subgraph "Code Entity Space"
        Q1["RunRecord"] --> CR["createRunExecutor()"]
        CR --> AC["acquireComputerExecutionLease()"]
        AC --> RT["PiAgentRuntime.run()"]
        RT --> TD["applyTool()"]
    end

    L --> CR
```
Sources: [packages/adapters/src/executor.ts:1-221](), [packages/adapter-kit/src/types.ts:3-20](), [packages/core:81]()

## Model Resolution & Agent Runtime Invocation

Before invoking the agent loop, the executor resolves the appropriate model, streaming configuration, and associated credentials:

1. **Model Selection**: Uses model selection utilities to determine the active LLM provider, model identifier, and runtime capabilities [packages/adapters/src/executor.ts:201]().
2. **Credential Loading**: Looks up encrypted model credentials via `findModelCredential` and `findDefaultModelCredential` [packages/db:107-108]().
3. **Runtime Interface**: Passes resolved configurations, runtime options, and message histories (`loadRunHistoryMessages`) into `PiAgentRuntime` [packages/adapters/src/pi-runtime.ts:150-154](), [packages/db:111]().

Sources: [packages/adapters/src/executor.ts:1-224](), [packages/adapters/src/pi-runtime.ts:150-154](), [packages/db:107-111]()

## Tool Dispatch & Builtin Tools

The executor dispatches tool calls requested by the model across builtin system tools and registered connectors [packages/adapters/src/executor.ts:7]().

### Builtin Tool Categories
* **Computer & Browser Operations**: `computer_observe`, `computer_act`, `browser_navigate`, `browser_snapshot`, `browser_act` [packages/adapters/src/builtin-tools.ts:144-173]()
* **Filesystem & Workspace**: `list_files`, `read_file`, `write_file`, `attach_file`, `shell`, `open_path`, `launch_app` [packages/adapters/src/builtin-tools.ts:1-195]()
* **Agent Control & Delegation**: `request_takeover`, `ask_user`, `run_subagent`, `spawn_bot`, `archive_bot`, `delete_bot`, `handoff_to_bot`, `message_bot` [packages/adapters/src/builtin-tools.ts:64-71](), [packages/adapters/src/builtin-tools.ts:184-195]()

Title: Tool Dispatch Architecture
```mermaid
graph TD
    subgraph "Natural Language Space"
        ModelReq["ModelToolRequest"] --> ToolDispatcher["ToolDispatcher"]
    end

    subgraph "Code Entity Space"
        ToolDispatcher --> Builtin["builtinAgentTools"]
        ToolDispatcher --> Connectors["ConnectedConnector[]"]
        Builtin --> Exec["shell / write_file / computer_act"]
        Connectors --> ExtCall["ConnectorCall / McpConnector"]
    end
```
Sources: [packages/adapters/src/builtin-tools.ts:1-195](), [packages/adapter-kit/src/types.ts:15-205]()

## Approvals, External Effects & Replay Queues

To prevent duplicating side effects when a run pauses for user approval or recovers from an interruption, the executor manages external effects and replay queues.

1. **Idempotency Keys**: Tool calls with external side effects generate idempotency keys via `approvalEffectKey` and `toolEffectIdempotencyKey` [packages/core/node/approval-effect-key.ts:96-101]().
2. **Approval Handling**: Evaluates actions against approval rules (`planActionGate`, `toolRequiresApproval`), pausing runs and surfacing interaction cards [packages/adapters/src/executor.ts:64-94]().
3. **Replay Queues**: Approved effect arguments are stored and replayed via `createApprovedEffectReplayQueue` to ensure consistency upon resume [packages/adapters/src/approval-effect.ts:17-41]().

Sources: [packages/adapters/src/approval-effect.ts:17-41](), [packages/adapters/src/executor.ts:64-94](), [packages/core/node/approval-effect-key.ts:96-101]()

## Subagents & Child Bots

Rakazo supports hierarchical multi-agent architectures where parent bots spawn and manage child bots.

1. **Bot Spawning**: `spawnBot` creates new bot records, initializes private threads, and enqueues background execution jobs [packages/adapters/src/executor.ts:197]().
2. **Archival & Cleanup**: `archiveSpawnedBot` validates confirmation parameters, terminates execution leases, and cleans up agent home storage [packages/adapters/src/executor.ts:197]().

Sources: [packages/adapters/src/executor.ts:197]()

## Steering & Run Finalization

During execution, threads can receive live user steering messages or follow-up prompts.

1. **Steering Ingestion**: The executor polls or listens for steering inputs to inject them into the active agent context during runtime turns [packages/adapters/src/pi-runtime.ts:1-74]().
2. **Run Finalization**: When a run completes, finalization logic updates status attributes, records token usage statistics, releases computer execution leases, and dispatches notifications if enabled [packages/adapters/src/executor.ts:1-227]().

Sources: [packages/adapters/src/executor.ts:1-227](), [packages/adapters/src/pi-runtime.ts:1-74]()

## Entity Mapping: Code to Concept

Title: System Entity Mapping
| Concept | Code Entity | File Path |
| :--- | :--- | :--- |
| **Run Executor** | `createRunExecutor` | [packages/adapters/src/executor.ts:7]() |
| **Pi Runtime Loop** | `PiAgentRuntime` | [packages/adapters/src/pi-runtime.ts:150]() |
| **Builtin Tool Set** | `builtinAgentTools` | [packages/adapters/src/builtin-tools.ts:144]() |
| **Subagent Spawner** | `spawnBot` | [packages/adapters/src/executor.ts:197]() |
| **External Effect Key** | `approvalEffectKey` | [packages/core/node/approval-effect-key.ts:96]() |
| **Approved Replay Queue** | `createApprovedEffectReplayQueue` | [packages/adapters/src/approval-effect.ts:17]() |

Sources: [packages/adapters/src/executor.ts:7](), [packages/adapters/src/pi-runtime.ts:150](), [packages/adapters/src/builtin-tools.ts:144](), [packages/core/node/approval-effect-key.ts:96](), [packages/adapters/src/approval-effect.ts:17]()

---

