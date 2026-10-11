# Background Worker & Wakeup Drivers

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.env.example](.env.example)
- [README.md](README.md)
- [SETUP_PROMPT.md](SETUP_PROMPT.md)
- [apps/api/src/app.ts](apps/api/src/app.ts)
- [apps/api/src/env.test.ts](apps/api/src/env.test.ts)
- [apps/api/src/env.ts](apps/api/src/env.ts)
- [apps/worker/src/index.ts](apps/worker/src/index.ts)
- [docs/self-host-restricted-network.md](docs/self-host-restricted-network.md)
- [docs/self-host-sandbox-providers.md](docs/self-host-sandbox-providers.md)
- [docs/self-host.md](docs/self-host.md)
- [infra/compose/mirror-startup-doc.smoke.sh](infra/compose/mirror-startup-doc.smoke.sh)
- [packages/adapters/src/background-job-handlers.test.ts](packages/adapters/src/background-job-handlers.test.ts)
- [packages/adapters/src/background-job-handlers.ts](packages/adapters/src/background-job-handlers.ts)
- [packages/adapters/src/computer-control.test.ts](packages/adapters/src/computer-control.test.ts)
- [packages/adapters/src/computer-control.ts](packages/adapters/src/computer-control.ts)
- [packages/adapters/src/computer-recovery.test.ts](packages/adapters/src/computer-recovery.test.ts)
- [packages/adapters/src/computer-update.test.ts](packages/adapters/src/computer-update.test.ts)
- [packages/adapters/src/computer-update.ts](packages/adapters/src/computer-update.ts)
- [packages/adapters/src/deployment-model.test.ts](packages/adapters/src/deployment-model.test.ts)
- [packages/adapters/src/deployment-model.ts](packages/adapters/src/deployment-model.ts)
- [packages/adapters/src/history-compaction.test.ts](packages/adapters/src/history-compaction.test.ts)
- [packages/adapters/src/history-compaction.ts](packages/adapters/src/history-compaction.ts)
- [packages/adapters/src/job-reconciler.test.ts](packages/adapters/src/job-reconciler.test.ts)
- [packages/adapters/src/job-reconciler.ts](packages/adapters/src/job-reconciler.ts)

</details>



The background worker (`apps/worker`) is a standalone service responsible for executing long-running agent tasks, managing routine schedules, reconciling orphaned states, and handling resource lifecycle management (such as sandbox idling and computer control expiration). It decouples the API server from heavy execution tasks, ensuring that user requests remain responsive while complex reasoning, tool execution, and background maintenance occur asynchronously.

---

## Worker Architecture & Initialization

The worker entry point initializes the core execution stack, constructs adapters like `RunExecutor`, and starts a `JobWorkerHost` backed by a `WakeupDriver` to listen for jobs [apps/worker/src/index.ts:64-172]().

### Initialization Flow & Execution Binding
1. **Environment & Root Loading**: Loads environment variables and root configuration [apps/worker/src/index.ts:6-6]().
2. **Database & Realtime Fanout**: Initializes Prisma client, PostgreSQL connection pool, and realtime fanout [apps/worker/src/index.ts:72-81]().
3. **Secret Store & Thread Events**: Sets up encrypted secrets and thread event publishers [apps/worker/src/index.ts:82-88]().
4. **Agent Runtime & Sandbox**: Selects either `ScriptedAgentRuntime` or `PiAgentRuntime` and provisions the run sandbox provider [apps/worker/src/index.ts:90-104]().
5. **Connectors & Memory**: Configures MCP connectors, integration providers, memory stores, and artifact stores [apps/worker/src/index.ts:107-163]().
6. **Job Publisher & Worker Host**: Resolves the job queue (`InMemoryJobQueue` if configured, otherwise `GraphileJobPublisher` and `GraphileJobWorkerHost`) [apps/worker/src/index.ts:164-170]().
7. **Run Executor & Background Handlers**: Constructs run execution handlers and binds background job handlers [packages/adapters/src/background-job-handlers.ts:24-115]().

### Worker Execution and Job Flow Diagram

```mermaid
graph TD
    subgraph "WakeupDriverHost"
        A["GraphileJobWorkerHost"] -->|"Polls/Fetches Job"| B["Job Queue"]
    end

    subgraph "Job Handlers"
        B -->|"run.continue"| C["executor.continueRun()"]
        B -->|"routine.wakeup"| D["executor.wakeRoutine()"]
        B -->|"computer.sleep"| E["sleepComputerIfIdle()"]
        B -->|"computer.control-expire"| F["expireComputerControl()"]
        B -->|"messaging.deliver"| G["deliverMessagingOutbound()"]
        B -->|"history.compact"| H["compactHistory()"]
    end

    subgraph "State Layer"
        C --> I["RunExecutor"]
        E --> J["SandboxProvider.stop()"]
        F --> K["PrismaClient"]
    end
```
Sources: [apps/worker/src/index.ts:64-172](), [packages/adapters/src/background-job-handlers.ts:24-115]()

---

## Wakeup Drivers & Job Queues

Rakazo abstracts job publishing and worker hosting through `JobPublisher` and `JobWorkerHost` interfaces, supporting both persistent database-backed scheduling and in-memory testing queues.

### Graphile Job Publisher & Worker Host
In production, Rakazo uses `GraphileJobPublisher` and `GraphileJobWorkerHost`, which leverage `graphile-worker` for PostgreSQL-backed job queuing [apps/worker/src/index.ts:165-170]().
- **Persistence**: Jobs are stored in PostgreSQL tables managed by graphile-worker, sharing the main application pool to avoid connection exhaustion [apps/worker/src/index.ts:67-75]().
- **Job Keys & Replacement**: Supports `replaceKey` to debounce or replace existing scheduled tasks (e.g., refreshing sleep timers or run continuations) [packages/adapter-kit/src/background-jobs.ts:66-149]().
- **Delayed Jobs**: Supports `availableAt` for scheduling future tasks like routine wakeups and computer sleep timers [packages/adapter-kit/src/background-jobs.ts:74-81]().

### InMemoryJobQueue
Used for local testing and fast verification suites (`WAKEUP_DRIVER=memory`) [apps/worker/src/index.ts:164-164]().
- **Implementation**: Uses standard JavaScript `setTimeout` timers to manage delayed execution.
- **Job Key Management**: Maintains a map of replacement keys to active timers, supporting cancellation and replacement.

### Comparison Table

| Feature | `GraphileJobPublisher` / `GraphileJobWorkerHost` | `InMemoryJobQueue` |
| :--- | :--- | :--- |
| **Backend** | PostgreSQL (`graphile-worker`) [apps/worker/src/index.ts:165-170]() | In-memory `setTimeout` map [apps/worker/src/index.ts:164-164]() |
| **Durability** | Survives worker restarts | Lost on process restart |
| **Concurrency** | Configurable concurrency [apps/worker/src/index.ts:169-169]() | Event-loop based execution |
| **Best For** | Production deployments | Local development and tests (`verify:fast`) |

Sources: [apps/worker/src/index.ts:164-170](), [packages/adapter-kit/src/background-jobs.ts:34-149]()

---

## Background Job Handlers

The worker defines handlers for all asynchronous background operations in `createBackgroundJobHandlers` [packages/adapters/src/background-job-handlers.ts:24-115]().

### Supported Job Types
- **`run.continue`**: Resumes or continues an active agent run via `executor.continueRun`, triggering automated messaging mirrors if required [packages/adapters/src/background-job-handlers.ts:55-69]().
- **`messaging.deliver`**: Delivers queued outbound messaging payloads to external chat adapters [packages/adapters/src/background-job-handlers.ts:70-72]().
- **`routine.wakeup`**: Wakes up a scheduled routine via `executor.wakeRoutine` [packages/adapters/src/background-job-handlers.ts:73-75]().
- **`computer.update`**: Performs software or configuration updates on leased computers [packages/adapters/src/background-job-handlers.ts:76-78]().
- **`computer.sleep`**: Invokes `sleepComputerIfIdle` to suspend inactive sandboxes [packages/adapters/src/background-job-handlers.ts:79-81]().
- **`computer.control-expire`**: Expires user or bot control leases on a computer screen and reschedules sleep timers [packages/adapters/src/background-job-handlers.ts:82-86]().
- **`skill.teaching-expire`**: Cleans up expired skill-teaching sessions [packages/adapters/src/background-job-handlers.ts:87-89]().
- **`cloud_agent.poll`**: Polls remote cloud agent statuses [packages/adapters/src/background-job-handlers.ts:90-100]().
- **`history.compact`**: Compacts message thread history to optimize LLM token usage [packages/adapters/src/background-job-handlers.ts:101-113]().

Sources: [packages/adapters/src/background-job-handlers.ts:24-115](), [packages/adapter-kit/src/background-jobs.ts:9-25]()

---

## Job Reconciler & Leadership

To ensure system resilience against missed events or crashed worker nodes, the background system includes a `JobReconciler` managed by PostgreSQL advisory locks (`createPostgresReconciliationLeadership`) [packages/adapters/src/job-reconciler.ts:37-111]().

### Reconciliation Logic
- **Advisory Locks**: Uses `pg_try_advisory_lock` with a dedicated namespace (`RECONCILIATION_LOCK_NAMESPACE`) to ensure only one worker node acts as the reconciliation leader at a time [packages/adapters/src/job-reconciler.ts:21-65]().
- **Stuck Run Scanning**: Scans for runs in `queued` status or active runs (`leased`, `running`) whose leases have expired, re-enqueuing `run.continue` jobs [packages/adapters/src/job-reconciler.ts:169-187]().
- **Routine Lookahead**: Scans for active routines with `nextRunAt` approaching within lookahead bounds, ensuring wake-up jobs are scheduled [packages/adapters/src/job-reconciler.ts:188-204]().
- **Control Lease Expiry**: Scans for expired computer control leases and ensures `computer.control-expire` jobs are queued [packages/adapters/src/job-reconciler.ts:205-225]().
- **Outbound Message Recovery**: Recovers unmirrored messaging runs and due outbound message queues [packages/adapters/src/job-reconciler.ts:168-168]().

### Job Reconciler Flow

```mermaid
graph TD
    subgraph "ReconciliationLeader"
        A["createJobReconciler()"] -->|"Acquire pg_try_advisory_lock"| B["createPostgresReconciliationLeadership()"]
        B --> C["Prisma Query Scan"]
        C -->|"Stuck Runs"| D["enqueue(run.continue)"]
        C -->|"Due Routines"| E["enqueue(routine.wakeup)"]
        C -->|"Expired Leases"| F["enqueue(computer.control-expire)"]
        C -->|"Unmirrored Outbox"| G["enqueue(messaging.deliver)"]
    end
```
Sources: [packages/adapters/src/job-reconciler.ts:27-111](), [packages/adapters/src/job-reconciler.ts:168-230]()

---

## Idle Management, Computer Sleep & Control Expiration

To optimize resource usage, sandboxed computers transition between `running` and `suspended` states based on activity.

### Logic Flow: `sleepComputerIfIdle`
Triggered by the `computer.sleep` background job [packages/adapters/src/background-job-handlers.ts:79](), `sleepComputerIfIdle` evaluates whether a computer can be safely stopped:
1. **Activity Verification**: Checks for active runs associated with the bot (`queued`, `leased`, `running`, `waiting_input`, `waiting_takeover`).
2. **Rescheduling**: If active runs exist, the sleep job is automatically rescheduled.
3. **Suspension**: If no active runs are found, it invokes `sandbox.stop()` and transitions the computer record status to `suspended`.

### Control Lease Expiration (`expireComputerControl`)
When a user or bot takes over control of a computer screen, a lease timer is established. When `computer.control-expire` fires:
1. **Verification**: Confirms the lease ID matches the active database record [packages/adapters/src/computer-control.test.ts:44-64]().
2. **Revocation**: If expired, screen control interactive mode is disabled, the holder is reset to `none`, and control release events are published [packages/adapters/src/computer-control.test.ts:66-89]().
3. **Continuation**: Resumes the waiting agent run that held the takeover or yielded for the user [packages/adapters/src/computer-control.test.ts:90-95]().

### Computer State Transitions

```mermaid
stateDiagram-v2
    [*] --> Running: UserInteractionOrRunStart
    Running --> Running: touchRunningComputer()
    Running --> Suspended: computer.sleepJob
    Suspended --> Running: SandboxProvider.provision()
    Running --> Leased: UserOrBotTakesControl
    Leased --> Running: computer.control-expire / LeaseRelease
```
Sources: [packages/adapters/src/computer-idle.ts:1-167](), [packages/adapters/src/computer-control.test.ts:45-120]()

---

