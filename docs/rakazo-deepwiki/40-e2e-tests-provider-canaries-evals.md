# E2E Tests, Provider Canaries & Evals

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.github/scripts/capture-mobile-android-screenshots.sh](.github/scripts/capture-mobile-android-screenshots.sh)
- [.github/workflows/mobile-android-screenshots.yml](.github/workflows/mobile-android-screenshots.yml)
- [.github/workflows/nightly-verification.yml](.github/workflows/nightly-verification.yml)
- [apps/mobile/.maestro/notification-demo.yaml](apps/mobile/.maestro/notification-demo.yaml)
- [apps/mobile/.maestro/screenshots.yaml](apps/mobile/.maestro/screenshots.yaml)
- [apps/mobile/.maestro/smoke.yaml](apps/mobile/.maestro/smoke.yaml)
- [apps/mobile/e2e/README.md](apps/mobile/e2e/README.md)
- [apps/web/e2e/bot-crud.spec.ts](apps/web/e2e/bot-crud.spec.ts)
- [apps/web/e2e/golden.spec.ts](apps/web/e2e/golden.spec.ts)
- [apps/web/e2e/helpers.ts](apps/web/e2e/helpers.ts)
- [apps/web/e2e/routine-execution.spec.ts](apps/web/e2e/routine-execution.spec.ts)
- [apps/web/src/pages/PluginsOverlay.tsx](apps/web/src/pages/PluginsOverlay.tsx)
- [docs/agent-verification.md](docs/agent-verification.md)
- [packages/testkit/src/cli/computer.ts](packages/testkit/src/cli/computer.ts)
- [packages/testkit/src/cli/evals.ts](packages/testkit/src/cli/evals.ts)
- [packages/testkit/src/cli/generate-mobile-screenshot-gallery.ts](packages/testkit/src/cli/generate-mobile-screenshot-gallery.ts)
- [packages/testkit/src/cli/harness.ts](packages/testkit/src/cli/harness.ts)
- [packages/testkit/src/cli/mobile-screenshots.ts](packages/testkit/src/cli/mobile-screenshots.ts)
- [packages/testkit/src/computer-replay-fixture.ts](packages/testkit/src/computer-replay-fixture.ts)
- [packages/testkit/src/computer-replay.test.ts](packages/testkit/src/computer-replay.test.ts)
- [packages/testkit/src/computer-test-config.ts](packages/testkit/src/computer-test-config.ts)
- [packages/testkit/src/computer-use.e2e.test.ts](packages/testkit/src/computer-use.e2e.test.ts)
- [packages/testkit/src/evals/cases.ts](packages/testkit/src/evals/cases.ts)
- [packages/testkit/src/evals/cli.test.ts](packages/testkit/src/evals/cli.test.ts)
- [packages/testkit/src/evals/evals.test.ts](packages/testkit/src/evals/evals.test.ts)
- [packages/testkit/src/evals/report.ts](packages/testkit/src/evals/report.ts)
- [packages/testkit/src/evals/runner.test.ts](packages/testkit/src/evals/runner.test.ts)
- [packages/testkit/src/evals/runner.ts](packages/testkit/src/evals/runner.ts)
- [packages/testkit/src/evals/services.ts](packages/testkit/src/evals/services.ts)
- [scripts/publish-mobile-screenshot-gallery.sh](scripts/publish-mobile-screenshot-gallery.sh)

</details>



This page covers the Rakazo end-to-end (E2E) testing infrastructure, focusing on Playwright web/desktop/www suites, mobile Maestro flows, the `testkit` harness CLI, eval runner and cases, nightly verification workflow, and provider canaries. These tests ensure that the entire system—from the React frontend to the agent runtime and sandbox isolation—functions correctly in a production-like environment.

## Playwright E2E Suites

Rakazo uses Playwright for E2E testing across its web, desktop, and marketing website applications. These tests simulate real user interactions to verify critical business logic and UI functionality.

### Web Application E2E Tests (`apps/web/e2e/`)

The web application E2E tests cover core user flows and UI interactions.

#### Golden Spec (`apps/web/e2e/golden.spec.ts`)

The "Golden Spec" serves as the primary E2E validation for the Rakazo web application. It uses Playwright to simulate real user interactions, verifying critical business logic and multi-user isolation.

##### User Isolation and Durable Work
The core test validates that:
1. **Workspace Separation**: Two distinct browser contexts (Ada and Bob) are created. The test ensures that Bob cannot see Ada's bots [apps/web/e2e/golden.spec.ts:19-34]().
2. **End-to-End Execution**: A bot successfully processes a natural language command to write a file to its home directory [apps/web/e2e/golden.spec.ts:35-43]().
3. **Persistence**: The test reloads the page to verify that the agent's progress and messages persist across sessions [apps/web/e2e/golden.spec.ts:44-46]().

##### Feature Reachability
The second major test in the suite exercises the following UI and backend integrations:
* **Computer Takeover**: Verifies the transition from an agent-controlled computer to a user-controlled session via the "Take control" button, handling states like `waiting_takeover` [apps/web/e2e/golden.spec.ts:52-84]().
* **Routine Creation**: Tests the `routines/create` flow by filling out the schedule and instruction forms [apps/web/e2e/golden.spec.ts:121-137]().
* **Plugin Discovery**: Opens the interface for external toolkits and verifies featured connector tiles [apps/web/e2e/golden.spec.ts:139-147](), [apps/web/src/pages/PluginsOverlay.tsx:113-182]().
* **Bot Management**: Navigates to bot settings and verifies overlay states [apps/web/e2e/golden.spec.ts:52-147]().

Sources: [apps/web/e2e/golden.spec.ts:1-147](), [apps/web/src/pages/PluginsOverlay.tsx:113-182]()

Title: "E2E Command Execution Flow (Natural Language to Code Entity)"
```mermaid
sequenceDiagram
    participant P as "Playwright [apps/web/e2e/golden.spec.ts]"
    participant W as "WebUI [apps/web/src/pages/PluginsOverlay.tsx]"
    participant R as "oRPC Router [apps/api/src/app.ts]"
    participant E as "RunExecutor [packages/core]"
    participant S as "SandboxProvider [apps/infra/sandboxes]"

    P->>W: "composer.fill('write file...')"
    P->>W: "keyboard.press('Enter')"
    W->>R: "rpc.threads.send({ botId, text })"
    R->>E: "createRunExecutor()"
    E->>S: "sandbox.writeFile('notes/result.txt')"
    S-->>E: "success"
    E-->>W: "SSE Event (run.completed)"
    W->>P: "expect(getByText('isolation-ok')).toBeVisible()"
```
Sources: [apps/web/e2e/golden.spec.ts:22-28](), [apps/web/src/pages/PluginsOverlay.tsx:113-182](), [packages/testkit/src/journeys.test.ts]()

#### Bot CRUD and Organization (`apps/web/e2e/bot-crud.spec.ts`, `apps/web/e2e/bot-organization.spec.ts`)

These tests cover the lifecycle, organization, and context menu actions of bots within the UI:
* `bot creation, editing, and deletion persist` [apps/web/e2e/bot-crud.spec.ts:10-10]() verifies that bot creation, profile editing (name, title, description, color), and deletion are functional and persistent across page reloads. It also tests error handling during bot creation [apps/web/e2e/bot-crud.spec.ts:20-43]().
* Pinned bots and sidebar sections persist, and bots can be reordered by drag or keyboard and keep that order, validating bot pinning, moving bots between sections, creating new sections, and reordering bots.

Sources: [apps/web/e2e/bot-crud.spec.ts:1-135]()

#### Routine CRUD and Execution (`apps/web/e2e/routine-crud.spec.ts`, `apps/web/e2e/routine-execution.spec.ts`)

These suites test routine scheduling, triggers, and execution workflows:
* Routine editing, timezone preservation, schedule toggling, and deletion persist across reloads.
* Trigger integrations such as Slack messages and GitHub webhooks are tested for proper schema validation and payload mapping [apps/web/e2e/routine-execution.spec.ts:5-88](). Localization edge cases (e.g., maintaining English technical field labels in Korean UI modes) are also verified [apps/web/e2e/routine-execution.spec.ts:90-119]().

Sources: [apps/web/e2e/routine-execution.spec.ts:1-238]()

#### Helpers (`apps/web/e2e/helpers.ts`)

A set of helper functions simplify common E2E test actions:
* `isRealSandboxProvider`: Checks if the current sandbox provider is a real one (e.g., E2B, Daytona, Box) [apps/web/e2e/helpers.ts:3-5]().
* `realSandboxTimeout`: Adjusts timeouts based on whether a real sandbox is used [apps/web/e2e/helpers.ts:7-10]().
* `activeBotId`: Extracts the active bot ID from the current URL [apps/web/e2e/helpers.ts:12-16]().
* `rpc`: Executes an oRPC call directly from Playwright, useful for test setup or assertions [apps/web/e2e/helpers.ts:18-25]().
* `completeOnboarding`: Navigates through the onboarding flow [apps/web/e2e/helpers.ts:27-51]().
* `signup`: Automates user registration [apps/web/e2e/helpers.ts:53-67]().
* `captureScreenshot`: Captures screenshots for test reporting [apps/web/e2e/helpers.ts:69-78]().
* `openNewBot`, `openNewGroup`, `openNewSpace`: UI actions to open creation forms [apps/web/e2e/helpers.ts:80-95]().
* `createBotFromPicker`: Simulates creating a bot via the UI picker [apps/web/e2e/helpers.ts:98-125]().
* `openUserSettings`: Opens the user settings overlay [apps/web/e2e/helpers.ts:128-148]().
* `createNamedBot`: Creates a bot via RPC for faster test setup [apps/web/e2e/helpers.ts:151-166]().

Sources: [apps/web/e2e/helpers.ts:1-166]()

## Mobile Maestro Flows & Screenshot Galleries

The mobile application (`apps/mobile`) uses Maestro for UI automation and generating screenshot galleries. Maestro flows are defined in YAML files and simulate user interactions to capture screenshots of various app states.

### Screenshot Gallery Generation (`apps/mobile/.maestro/screenshots.yaml`, `.github/workflows/mobile-android-screenshots.yml`)

The `screenshots.yaml` [apps/mobile/.maestro/screenshots.yaml:1-239]() file defines a comprehensive Maestro flow to capture screenshots for marketing and documentation.
This flow includes:
* Launching the app and handling initial permissions and launcher ANR edge cases [apps/mobile/.maestro/screenshots.yaml:6-22]().
* Signing up and signing in with custom server URLs [apps/mobile/.maestro/screenshots.yaml:23-38]().
* Navigating through core screens like Inbox, Activity, Search, New Bot/Group/Space creation via deep links (`rakazo:///new`, `rakazo:///new-group`, etc.) [apps/mobile/.maestro/screenshots.yaml:43-73]().
* Accessing and interacting with settings screens (Account, Models, Voice, Integrations, Bot Settings, Group Settings) [apps/mobile/.maestro/screenshots.yaml:74-180]().
* Testing thread interactions, message actions, reactions, and theme changes (light/dark mode) [apps/mobile/.maestro/screenshots.yaml:188-230]().

The `.github/workflows/mobile-android-screenshots.yml` workflow orchestrates containerized Android emulator runs using Gradle, Maestro CLI, and uploads generated screenshot reports [.github/workflows/mobile-android-screenshots.yml:1-160]().

Sources: [apps/mobile/.maestro/screenshots.yaml:1-239](), [.github/workflows/mobile-android-screenshots.yml:1-160]()

## Testkit Harness CLI (`packages/testkit/src/cli/harness.ts`, `packages/testkit/src/cli/computer.ts`)

The `testkit` package provides a command-line interface (`harness.ts`) for running integration and E2E tests in a controlled environment. This harness sets up a temporary PostgreSQL container and configures environment variables for isolated test execution.

The `main` function [packages/testkit/src/cli/harness.ts:44-153]() orchestrates the test run:
1. **Argument Parsing**: Determines whether to run integration (`--integration`) or E2E (`--e2e`) tests, and configures the sandbox provider (`fake`, `e2b`, `daytona`, `box`) and agent runtime (`pi`, `scripted`) [packages/testkit/src/cli/harness.ts:11-33]().
2. **Environment Setup**: Creates a temporary directory for test reports and starts a `PostgreSqlContainer` [packages/testkit/src/cli/harness.ts:46-48]().
3. **Environment Variables**: Sets up critical environment variables like `DATABASE_URL`, `SANDBOX_PROVIDER`, `AGENT_RUNTIME`, `BETTER_AUTH_SECRET`, and `ENCRYPTION_KEY` [packages/testkit/src/cli/harness.ts:55-79]().
4. **Database Migration**: Runs Prisma database generation and migrations [packages/testkit/src/cli/harness.ts:81-86]().
5. **Integration Test Execution**: If `--integration` is specified, it iterates through a list of integration suites, creating an isolated database template copy for each suite [packages/testkit/src/cli/harness.ts:88-146]().
6. **E2E Test Execution**: If `--e2e` is specified, it configures Playwright with `WEB_ORIGIN` and `API_URL` to execute browser suites [packages/testkit/src/cli/harness.ts:51-75]().

The `computer.ts` CLI module (`packages/testkit/src/cli/computer.ts`) similarly boots isolated PostgreSQL instances and invokes real sandbox tests (`computer-use.e2e.test.ts`) [packages/testkit/src/cli/computer.ts:1-67]().

Sources: [packages/testkit/src/cli/harness.ts:1-339](), [packages/testkit/src/cli/computer.ts:1-67]()

Title: "Test Infrastructure Mapping (Harness to Code Entities)"
```mermaid
graph TD
    subgraph "Harness CLI Space"
        H["packages/testkit/src/cli/harness.ts"]
        C["PostgreSqlContainer [testcontainers/postgresql]"]
    end

    subgraph "Test Suites Layer"
        J["packages/testkit/src/journeys.test.ts"]
        G["apps/web/e2e/golden.spec.ts"]
    end

    subgraph "Mock & Implementation Entities"
        F["FakeSandboxProvider"]
        SR["ScriptedAgentRuntime"]
        API["apps/api/src/app.ts"]
    end

    H -->|Starts| C
    H -->|Spawns Vitest / Playwright| J
    H -->|Spawns Playwright| G
    J --> F
    J --> SR
    G --> API
    API --> C
```
Sources: [packages/testkit/src/cli/harness.ts:44-153](), [apps/web/e2e/golden.spec.ts:1-15]()

## Eval Runner and Cases (`packages/testkit/src/evals/`)

The `evals` directory contains infrastructure for evaluating agent quality and behavior against predefined scenarios. These evaluations use either a `ScriptedAgentRuntime` or a real `PiAgentRuntime` with specific model configurations.

### Eval Architecture and Workflow
* **Eval Cases (`cases.ts`)**: Define structured problems, expected tool sequences, file outputs, and grading functions.
* **Eval Services (`services.ts`)**: Provide an isolated harness environment emulating external connectors, records, notes, and messaging endpoints for deterministic agent evaluation.
* **Eval Runner (`runner.ts`)**: Manages trial execution, initializes temporary databases, runs agent turns, gathers evidence, and grades results.
* **Eval CLI (`cli.ts`)**: Exposes commands to list cases and run live evaluations using `--live --provider --model --api-key-env` options [docs/agent-verification.md:117-136]().

Sources: [docs/agent-verification.md:1-136]()

## Nightly Verification Workflow (`.github/workflows/nightly-verification.yml`)

The nightly verification workflow automates the execution of E2E test subsets, containerized replays, and provider canaries on a scheduled basis [docs/agent-verification.md:17-22]().

### Verification Layers Matrix
| Layer | Real Components | Stand-ins | Command |
| :--- | :--- | :--- | :--- |
| **Existing fast tests** | Product functions and contracts | Scripted agent, services, sandbox | `pnpm test` [docs/agent-verification.md:9-11]() |
| **Pi protocol regressions** | Pi agent loop, HTTP/SSE parsing, tool dispatch | Loopback model endpoint, tool effects | `pnpm test:pi` [docs/agent-verification.md:10-12]() |
| **Pi product journey** | API, saved model connection, Postgres, executor, Pi | Model endpoint, sandbox, connectors | `pnpm test:integration` [docs/agent-verification.md:11-13]() |
| **Computer replay** | Pi, browser tool handlers, page state | Model endpoint, browser and sandbox | `pnpm test` [docs/agent-verification.md:12-14]() |
| **Docker computer replay** | Pi, supervisor, Chromium, page helper | Model endpoint, local fixture website | `pnpm test:computer-replay` [docs/agent-verification.md:13-15]() |
| **Agent quality** | Product API, Postgres, executor, Pi, real model | Sandbox and connected services | `pnpm test:evals --live` [docs/agent-verification.md:14-16]() |
| **Vision acceptance** | Product API, Pi, real vision model, Box/E2B | Fixture website | `pnpm test:computer` [docs/agent-verification.md:15-17]() |

Sources: [.github/workflows/nightly-verification.yml](), [docs/agent-verification.md:1-22]()

## Provider Canaries & Computer E2E (`packages/testkit/src/computer-use.e2e.test.ts`)

Provider canaries validate Rakazo's connectivity and execution integrity against live external services and sandbox providers (`box`, `e2b`).

### Computer E2E Acceptance Flow
The `computer-use.e2e.test.ts` suite boots a real sandbox container, installs visual fixtures, sends a user instruction prompt to open a browser, observes visual elements, performs clicks, executes shell commands, and verifies file modifications [packages/testkit/src/computer-use.e2e.test.ts:84-150](). It also tests sandbox recovery workflows by destroying the container externally and verifying that `computer/recover` successfully re-provisions a fresh sandbox instance while restoring checkpoint state [packages/testkit/src/computer-use.e2e.test.ts:178-181]().

Sources: [packages/testkit/src/computer-use.e2e.test.ts:1-181](), [docs/agent-verification.md:94-116]()

---

