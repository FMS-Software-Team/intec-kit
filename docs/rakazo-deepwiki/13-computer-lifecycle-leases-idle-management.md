# Computer Lifecycle, Leases & Idle Management

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [packages/adapter-kit/src/interfaces.ts](packages/adapter-kit/src/interfaces.ts)
- [packages/adapters/src/child-bots.test.ts](packages/adapters/src/child-bots.test.ts)
- [packages/adapters/src/child-bots.ts](packages/adapters/src/child-bots.ts)
- [packages/adapters/src/computer-control.test.ts](packages/adapters/src/computer-control.test.ts)
- [packages/adapters/src/computer-control.ts](packages/adapters/src/computer-control.ts)
- [packages/adapters/src/computer-idle.test.ts](packages/adapters/src/computer-idle.test.ts)
- [packages/adapters/src/computer-idle.ts](packages/adapters/src/computer-idle.ts)
- [packages/adapters/src/computer-lifecycle.test.ts](packages/adapters/src/computer-lifecycle.test.ts)
- [packages/adapters/src/computer-lifecycle.ts](packages/adapters/src/computer-lifecycle.ts)
- [packages/adapters/src/computer-recovery.test.ts](packages/adapters/src/computer-recovery.test.ts)
- [packages/adapters/src/computer-reuse.test.ts](packages/adapters/src/computer-reuse.test.ts)
- [packages/adapters/src/computer-update.test.ts](packages/adapters/src/computer-update.test.ts)
- [packages/adapters/src/computer-update.ts](packages/adapters/src/computer-update.ts)
- [packages/adapters/src/computer-workspace.test.ts](packages/adapters/src/computer-workspace.test.ts)
- [packages/adapters/src/computer-workspace.ts](packages/adapters/src/computer-workspace.ts)
- [packages/adapters/src/daytona-sandbox.test.ts](packages/adapters/src/daytona-sandbox.test.ts)
- [packages/adapters/src/daytona-sandbox.ts](packages/adapters/src/daytona-sandbox.ts)
- [packages/adapters/src/docker-sandbox.test.ts](packages/adapters/src/docker-sandbox.test.ts)
- [packages/adapters/src/docker-sandbox.ts](packages/adapters/src/docker-sandbox.ts)
- [packages/adapters/src/e2b-sandbox.test.ts](packages/adapters/src/e2b-sandbox.test.ts)
- [packages/adapters/src/e2b-sandbox.ts](packages/adapters/src/e2b-sandbox.ts)
- [packages/adapters/src/extra-displays.ts](packages/adapters/src/extra-displays.ts)
- [packages/adapters/src/fake-sandbox.ts](packages/adapters/src/fake-sandbox.ts)
- [packages/adapters/src/host-aware-sandbox.ts](packages/adapters/src/host-aware-sandbox.ts)
- [packages/adapters/src/job-reconciler.test.ts](packages/adapters/src/job-reconciler.test.ts)
- [packages/adapters/src/job-reconciler.ts](packages/adapters/src/job-reconciler.ts)
- [packages/adapters/src/sandbox-faults.test.ts](packages/adapters/src/sandbox-faults.test.ts)
- [packages/testkit/src/providers.canary.test.ts](packages/testkit/src/providers.canary.test.ts)

</details>



### Purpose and Scope
This page details the technical architecture of computer resource management in Rakazo. It covers the database state machine governing sandboxed environments, execution leases, concurrency fences, user/bot control takeovers, idle sleep detection, background work tracking, extra display handling, and the computer status API.

Sources: `packages/adapters/src/computer-lifecycle.ts`(), `packages/adapters/src/computer-idle.ts`(), `packages/adapters/src/docker-sandbox.ts`(), `packages/adapters/src/e2b-sandbox.ts`()

---

## 1. Computer Lifecycle & Provisioning

Sandboxed computers progress through a deterministic state machine managed by `provisionComputer` in `packages/adapters/src/computer-lifecycle.ts` [packages/adapters/src/computer-lifecycle.ts:151]() and provider-specific implementations such as `DockerSandboxProvider` in `packages/adapters/src/docker-sandbox.ts` [packages/adapters/src/docker-sandbox.ts:103]() and `E2BSandboxProvider` in `packages/adapters/src/e2b-sandbox.ts` [packages/adapters/src/e2b-sandbox.ts:69]().

### Computer State Machine & Implementation
The database model tracks computer states via the `Computer` Prisma model, transitioning through:
* `stopped`: The sandbox is unallocated or fully destroyed.
* `booting`: Provisioning or recovery is actively spinning up the environment.
* `running`: The computer is active, responsive, and processing commands or screen sessions.
* `suspending`: An idle or explicit sleep routine is checkpointing files before termination.
* `suspended`: The sandbox is paused or stopped, with workspace artifacts safely persisted to storage.
* `error`: Provisioning failed, requiring operator intervention or automatic reset.

Provisioning handles concurrency races by checking maintenance locks (`maintenanceId`) and validating execution claims (`heldByNobodyElse`) [packages/adapters/src/computer-lifecycle.ts:88-97](). If an abandoned `booting` state exceeds `BOOT_CLAIM_STALE_MS` (aligned with the 5-minute execution lease TTL), the runtime reclaims the row and coordinates workspace recovery using helper predicates [packages/adapters/src/computer-lifecycle.ts:40-58](). Provider error validation via `isSandboxGoneError` determines whether a missing sandbox triggers a clean replacement or throws an unrecoverable failure [packages/adapters/src/e2b-sandbox.ts:55-63]().

```mermaid
graph TD
    subgraph Natural[""Natural Language Space""]
        A[""Computer Provisioning & Startup""]
        B[""Sandbox Verification & Recovery""]
    end
    subgraph Code[""Code Entity Space""]
        C[""provisionComputer() in computer-lifecycle.ts""] --> D[""DockerSandboxProvider.provision() in docker-sandbox.ts""]
        C --> E[""E2BSandboxProvider.provision() in e2b-sandbox.ts""]
        D --> F[""isSandboxGoneError() in e2b-sandbox.ts""]
        E --> F
    end
    A --> C
    B --> F
```

Sources: `packages/adapters/src/computer-lifecycle.ts`(), `packages/adapters/src/docker-sandbox.ts`(), `packages/adapters/src/e2b-sandbox.ts`(), `packages/adapters/src/computer-workspace.ts`()

---

## 2. Execution Leases, Fences & Run Concurrency

To prevent split-brain execution across distributed workers, Rakazo ties sandbox actions to scoped execution leases and run fences.

### Lease Mechanics & Fencing
* **Execution Leases (`ComputerExecutionLease`)**: Workers acquire ephemeral execution leases on computers for short intervals (`EXECUTION_LEASE_MS = 5 * 60_000` ms) [packages/adapters/src/computer-lifecycle.ts:40](). Leases are continuously renewed during agent run loops.
* **Fencing**: Runs include a monotonic `fence` integer. When a run worker attempts to write data or execute commands against a sandbox, the operation validates that the run's lease is still valid and un-superseded.
* **Orphaned Boots**: Dedicated boots (which operate without an initial execution lease row) utilize timestamp comparison (`BOOT_CLAIM_STALE_MS`) to safely reclaim wedged states without violating active provisions [packages/adapters/src/computer-lifecycle.ts:43-50](). Foreign execution leases are checked via `hasForeignExecutionLease` to prevent cross-bot resource collision [packages/adapters/src/computer-lifecycle.ts:105-115]().

Sources: `packages/adapters/src/computer-lifecycle.ts`()

---

## 3. Computer Control, Takeover & Release

Computers can be controlled by bots or directly taken over by human users via web/mobile UI sessions.

### Control Lease Architecture
* **Control Holder (`controlHolder`)**: Tracks whether control is assigned to a bot, none, or managed via explicit user leases.
* **Takeover and Release**: Functions like `holdComputerExecutionLeaseForTakeover` and `setScreenControl` permit human operators to interrupt or share graphical displays [packages/adapters/src/e2b-sandbox.test.ts:40-71]().
* **Background Job Reconciliation**: Expired control leases are automatically reclaimed by background workers via database state checks and cleanup handlers [packages/adapters/src/computer-lifecycle.ts:168-174]().

```mermaid
graph TD
    subgraph Natural[""Natural Language Space""]
        G[""User Takeover & Screen Control""]
        H[""Lease Release & Revocation""]
    end
    subgraph Code[""Code Entity Space""]
        I[""SandboxProvider.setScreenControl() in interfaces.ts""] --> J[""holdComputerExecutionLeaseForTakeover() in computer-lifecycle.ts""]
        I --> K[""SandboxProvider.releaseScreen() in interfaces.ts""]
        J --> L[""expireComputerControl() in computer-control.ts""]
        K --> L
    end
    G --> I
    H --> K
```

Sources: `packages/adapter-kit/src/interfaces.ts`(), `packages/adapters/src/computer-lifecycle.ts`(), `packages/adapters/src/e2b-sandbox.test.ts`(), `packages/adapters/src/computer-control.ts`()

---

## 4. Idle Detection, Sleep & Workspace Checkpointing

To optimize resource consumption, sandboxes that remain idle beyond `SANDBOX_IDLE_MS` (defaulting to 10 minutes) are automatically put to sleep [packages/adapters/src/computer-idle.test.ts:29-33]().

### Idle Sleep Flow
1. **Active Run Check**: `sleepComputerIfIdle` verifies that no active runs or waiting takeovers exist for the computer [packages/adapters/src/computer-idle.test.ts:78-87]().
2. **Background Work Probing**: The runtime executes `BACKGROUND_WORK_PROBE` inside the sandbox to check if any user-spawned background shell processes (`BACKGROUND_WORK_LAUNCH`) are still running [packages/adapters/src/computer-idle.test.ts:100-113]().
3. **Workspace Checkpointing**: Before stopping or pausing the provider instance, `checkpointComputerWorkspace` exports dirty state and commits files to the `AgentHomeStore` [packages/adapters/src/computer-idle.test.ts:146-158]().
4. **State Update**: The computer state transitions from `suspending` to `suspended`, clearing active control lease references [packages/adapters/src/computer-idle.test.ts:141-144]().

Sources: `packages/adapters/src/computer-idle.ts`(), `packages/adapters/src/computer-idle.test.ts`()

---

## 5. Extra Displays & Multi-Screen Operations

Certain providers support multi-screen configurations (`multiScreen: true`), allowing agents or human observers to inspect and interact with auxiliary virtual framebuffers [packages/adapters/src/e2b-sandbox.ts:103-106]().

### Auxiliary Display Commands
* **Observation**: `observeExtraDisplayCommand` queries `xdotool` for cursor positions and captures screenshots via `scrot` or `import` scoped to specific `DISPLAY` environment variables [packages/adapters/src/extra-displays.ts:8-18]().
* **Action & Input Dispatch**: `extraDisplayActionCommand` and `extraDisplayInputCommand` translate high-level pointer, keyboard, scroll, and clipboard inputs to target secondary displays (`:1`, `:2`, etc.) [packages/adapters/src/extra-displays.ts:40-96]().

Sources: `packages/adapters/src/extra-displays.ts`(), `packages/adapters/src/e2b-sandbox.ts`()

---

## 6. Computer Status API & Operational Client Integration

The web application and mobile clients query computer health and operational status through dedicated Hono RPC endpoints and helper modules.

### Status Integration & Refresh Logic
* **Polling & Caching**: Clients monitor status transitions without excessively rotating capability URLs.
* **URL Retries & Token Rotation**: Connection helper modules handle network retries and capability renewal windows to ensure unbroken streaming via NoVNC or embedded WebViews.

Sources: `packages/adapter-kit/src/interfaces.ts`(), `packages/adapters/src/docker-sandbox.ts`()

---

