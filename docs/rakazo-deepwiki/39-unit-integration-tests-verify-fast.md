# Unit & Integration Tests (verify:fast)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
- [apps/mobile/components/ChoiceCard.tsx](apps/mobile/components/ChoiceCard.tsx)
- [apps/mobile/components/ComputerCard.tsx](apps/mobile/components/ComputerCard.tsx)
- [apps/mobile/lib/choice-card.test.tsx](apps/mobile/lib/choice-card.test.tsx)
- [apps/mobile/lib/message-presentation.test.ts](apps/mobile/lib/message-presentation.test.ts)
- [apps/mobile/lib/message-presentation.ts](apps/mobile/lib/message-presentation.ts)
- [apps/web/e2e/graphql-integrations.spec.ts](apps/web/e2e/graphql-integrations.spec.ts)
- [packages/adapters/src/computer-idle.test.ts](packages/adapters/src/computer-idle.test.ts)
- [packages/adapters/src/computer-idle.ts](packages/adapters/src/computer-idle.ts)
- [packages/adapters/src/daytona-sandbox.test.ts](packages/adapters/src/daytona-sandbox.test.ts)
- [packages/adapters/src/daytona-sandbox.ts](packages/adapters/src/daytona-sandbox.ts)
- [packages/adapters/src/e2b-sandbox.test.ts](packages/adapters/src/e2b-sandbox.test.ts)
- [packages/adapters/src/e2b-sandbox.ts](packages/adapters/src/e2b-sandbox.ts)
- [packages/adapters/src/extra-displays.ts](packages/adapters/src/extra-displays.ts)
- [packages/adapters/src/fake-sandbox.ts](packages/adapters/src/fake-sandbox.ts)
- [packages/adapters/src/pipedream-connector.test.ts](packages/adapters/src/pipedream-connector.test.ts)
- [packages/adapters/src/pipedream-connector.ts](packages/adapters/src/pipedream-connector.ts)
- [packages/adapters/src/sandbox-faults.test.ts](packages/adapters/src/sandbox-faults.test.ts)
- [packages/adapters/src/test-runtime.ts](packages/adapters/src/test-runtime.ts)
- [packages/adapters/src/third-party-connector-emulator.ts](packages/adapters/src/third-party-connector-emulator.ts)
- [packages/contracts/src/domain.ts](packages/contracts/src/domain.ts)
- [packages/contracts/src/rpc.ts](packages/contracts/src/rpc.ts)
- [packages/db/prisma/schema.prisma](packages/db/prisma/schema.prisma)
- [packages/db/src/repos.test.ts](packages/db/src/repos.test.ts)
- [packages/db/src/repos.ts](packages/db/src/repos.ts)
- [packages/testkit/src/authorization.test.ts](packages/testkit/src/authorization.test.ts)
- [packages/testkit/src/connections.test.ts](packages/testkit/src/connections.test.ts)
- [packages/testkit/src/journeys.test.ts](packages/testkit/src/journeys.test.ts)
- [packages/testkit/src/providers.canary.test.ts](packages/testkit/src/providers.canary.test.ts)
- [vitest.config.ts](vitest.config.ts)

</details>



The `verify:fast` tier represents the core automated testing suite of the Rakazo monorepo. It executes in seconds by substituting heavy external dependencies—such as live LLM providers, container daemons like Docker, and persistent background workers—with high-fidelity emulators and scripted runtimes. This guarantees developer productivity while rigorously verifying business logic and actor data isolation.

---

## Verification Environment & Pinning

To prevent accidental calls to paid LLM endpoints or local Docker sockets during test execution, the test suite forces specific environment variables regardless of local configuration settings.

| Variable | Fast Value | Purpose |
| :--- | :--- | :--- |
| `AGENT_RUNTIME` | `scripted` | Bypasses LLMs for deterministic tool-calling scripts. |
| `SANDBOX_PROVIDER` | `fake` | Replaces container supervisors with in-memory process emulation. |
| `WAKEUP_DRIVER` | `memory` | Replaces Graphile Worker with an in-memory job queue. |
| `COMPOSIO_API_KEY` | `undefined` | Ensures no live plugin connection attempts occur. |

Sources:
- `packages/testkit/src/verify-fast-env.ts:5-10` []()
- `packages/testkit/src/verify-fast-env.test.ts:7-12` []()

---

## Journey Tests (`journeys.test.ts`)

The journey tests serve as the primary integration suite. They execute the full vertical stack from the Hono API down to the database and emulated adapters, verifying end-to-end product flows.

### Data Flow: Journey Execution

```mermaid
graph TD
    TestRunner["TestRunnerJourneysTest"] -->|"signup()"| API["AppHonoApp apps/api/src/app.ts"]
    TestRunner -->|"rpc('bots/create')"| API
    TestRunner -->|"sendAndWait()"| API
    API -->|"createBot()"| Repos["createRepos packages/db/src/repos.ts"]
    API -->|"run.continue"| Executor["RunExecutor packages/adapters"]
    Executor -->|"execute()"| FakeSB["FakeSandboxProvider packages/adapters"]
    Executor -->|"run()"| ScriptedRT["ScriptedAgentRuntime packages/adapters"]
    Executor -->|"wakeup()"| MemWake["InMemoryWakeupDriver packages/adapters"]
    Repos --> DB["PrismaClientDatabase packages/db"]
```
*Diagram 1: Bridging natural language journey definitions to code entities [packages/testkit/src/journeys.test.ts:46-129]().*

Sources:
- `packages/testkit/src/journeys.test.ts:46-129` []()
- `packages/db/src/repos.test.ts:1-50` []()

---

## Sandbox Conformance & Computer Specification Tests

The test suite validates interface consistency across all `SandboxProvider` implementations, handling edge cases such as missing containers and idle state machines.

### Sandbox Lifecycle and Error Recovery

```mermaid
graph LR
    Req["ProvisionRequest"] --> Prov["E2BSandboxProvider packages/adapters/src/e2b-sandbox.ts"]
    Prov -->|Connect| SDK["E2BSandboxSdk"]
    SDK -->|Error| Check["isSandboxGoneError packages/adapters/src/e2b-sandbox.ts"]
    Check -->|Gone| Create["sdk.create"]
    Check -->|Transient| Throw["throwError"]
    Idle["sleepComputerIfIdle packages/adapters/src/computer-idle.ts"] --> Probe["backgroundWorkProbe"]
    Idle --> Stop["sandbox.stop"]
```
*Diagram 2: Bridging sandbox error classification and idle suspension to code entities [packages/adapters/src/e2b-sandbox.ts:55-63](), [packages/adapters/src/computer-idle.ts:15-16]().*

Sources:
- `packages/adapters/src/e2b-sandbox.ts:55-63` []()
- `packages/adapters/src/computer-idle.ts:15-16` []()
- `packages/adapters/src/sandbox-faults.test.ts:1-40` []()

---

## Executor Lifecycle Tests (`executor-lifecycle.test.ts`)

The `createRunExecutor` logic is tested for lease management, fence validation, and effect reconciliation under concurrency.

### Key Scenarios
1. **Single Worker Claim**: Asserts that only a single worker successfully claims a queued run.
2. **Expired Lease Reclamation**: Verifies expired leases are reclaimed by workers with higher fences using the `leaseFence` property.
3. **Terminal Run Prevention**: Confirms completed or cancelled runs are never re-executed.
4. **Uncertain External Effect Reconciliation**: Tests interrupted external effects, recording uncertain results without side-effect duplication.
5. **Approval Pause Recreation**: Recreates approval pauses if interrupted before display cards render.

Sources:
- `packages/testkit/src/executor-lifecycle.test.ts:39-169` []()

---

## Authorization & Resource Isolation Tests (`authorization.test.ts`)

The `authorization.test.ts` suite verifies Hono API access controls across the `appContract` definitions [packages/contracts/src/rpc.ts:159-211]().

### Scenarios
1. **Unauthenticated Access Rejection**: Ensures protected endpoints reject requests lacking session cookies [packages/testkit/src/authorization.test.ts:64-155]().
2. **Space Isolation**: Confirms cross-space resource reads/writes fail securely.
3. **Space Deletion Lifecycle**: Validates ownership rules, claim timeouts, and non-empty block guards.

Sources:
- `packages/testkit/src/authorization.test.ts:64-270` []()
- `packages/contracts/src/rpc.ts:159-211` []()

---

## Fakes and Emulators

The test harness leverages several in-memory emulators:
- **`FakeSandboxProvider`**: Simulates filesystem operations and shell commands in-memory [packages/adapters/src/fake-sandbox.ts]() [packages/testkit/src/journeys.test.ts:8]().
- **`ScriptedAgentRuntime`**: Returns deterministic tool-calling scripts and prompts instead of hitting live LLM providers [packages/adapters/src/scripted-runtime.ts]() [packages/testkit/src/journeys.test.ts:29]().
- **`ComposioEmulator`**: Mocks managed connector tool registration and OAuth loops [packages/adapters/src/third-party-connector-emulator.ts]() [packages/testkit/src/journeys.test.ts:5]().

Sources:
- `packages/testkit/src/journeys.test.ts:5-29` []()
- `packages/adapters/src/fake-sandbox.ts` []()

---

## Computer Replay Fixtures & UI Cards

Replay and component tests cover user-facing prompts like approvals, secrets, and choices rendered via cards.
- **`AskCard` Component**: Renders structured user confirmations, choices, and secret requests [apps/web/src/components/AskCard.tsx]() (and native variants [apps/mobile/components/ChoiceCard.tsx]()).
- **Secret Encryption**: Validates secure storage helpers during interactive prompts [packages/adapters/src/run-secret.test.ts]().

Sources:
- `apps/web/src/components/AskCard.tsx` []()
- `apps/mobile/components/ChoiceCard.tsx` []()
- `packages/adapters/src/run-secret.test.ts` []()

---

## Vitest Configuration

The test runner is configured via `vitest.config.ts`, specifying path resolution aliases, environment settings, and test file inclusion patterns.

```typescript
// vitest.config.ts references
```
- **Environment**: Forces `"node"` environment for execution [vitest.config.ts:40]() [vitest.config.ts:41]().
- **Test Include Paths**: Scans test files across packages, apps, and inframap components [vitest.config.ts:42-54]().
- **Timeouts**: Sets explicit `testTimeout` (30s) and `hookTimeout` (60s) for robust concurrent runs [vitest.config.ts:55-56]().

Sources:
- `vitest.config.ts:1-58` []()

---

