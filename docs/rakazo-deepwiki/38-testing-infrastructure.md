# Testing Infrastructure

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.github/workflows/nightly-verification.yml](.github/workflows/nightly-verification.yml)
- [apps/mobile/components/ChoiceCard.tsx](apps/mobile/components/ChoiceCard.tsx)
- [apps/mobile/components/ComputerCard.tsx](apps/mobile/components/ComputerCard.tsx)
- [apps/mobile/lib/choice-card.test.tsx](apps/mobile/lib/choice-card.test.tsx)
- [apps/mobile/lib/message-presentation.test.ts](apps/mobile/lib/message-presentation.test.ts)
- [apps/mobile/lib/message-presentation.ts](apps/mobile/lib/message-presentation.ts)
- [docs/agent-verification.md](docs/agent-verification.md)
- [packages/testkit/src/cli/computer.ts](packages/testkit/src/cli/computer.ts)
- [packages/testkit/src/cli/evals.ts](packages/testkit/src/cli/evals.ts)
- [packages/testkit/src/cli/harness.ts](packages/testkit/src/cli/harness.ts)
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
- [vitest.config.ts](vitest.config.ts)

</details>



Rakazo employs a tiered testing strategy designed to balance developer velocity with system reliability. The testing infrastructure ranges from fast, isolated unit tests using emulators to full end-to-end (E2E) verification against live LLM providers and sandbox environments [docs/agent-verification.md:5-18]().

This parent page provides a high-level overview of the test tiers, the `packages/testkit` harness, and test categories. For deep technical details, see the child pages:
- [Unit & Integration Tests (verify:fast)](#9.1) — Fakes and emulators, testkit journeys and authorization tests, executor lifecycle tests, computer replay fixtures, vitest config.
- [E2E Tests, Provider Canaries & Evals](#9.2) — Playwright web/desktop/www e2e suites and helpers, mobile Maestro flows and screenshot galleries, testkit harness CLI, eval runner and cases, nightly verification.
- [CI Pipelines & Test Reporting](#9.3) — GitHub Actions workflows, Playwright report dashboard generator and artifact publication scripts, issue templates, scripts/ directory.

---

## Three-Tier Test Strategy

The codebase defines three primary test tiers, accessible via `pnpm` workspace commands. This structure ensures that the local development inner loop remains fast while maintaining a strict bar for production releases [docs/agent-verification.md:5-23]().

| Command | Tier | Description |
| :--- | :--- | :--- |
| `pnpm verify:fast` | **Unit & Integration** | Uses emulators for all external dependencies. Forced isolation via test environment pins. |
| `pnpm verify` | **Integration & API** | Uses Docker for Postgres (via Testcontainers) and runs full API and Playwright suites. |
| `pnpm verify:providers` | **Provider Canaries** | Executes tests against live OpenRouter, E2B, and Composio endpoints. |

For details on executing and authoring tests within these tiers, see [Unit & Integration Tests (verify:fast)](#9.1) and [E2E Tests, Provider Canaries & Evals](#9.2).

**Sources:**
- [docs/agent-verification.md:5-23]()

---

## The Testkit Package & Environment Harness

The `packages/testkit` package provides foundational emulators, environment overrides, and CLI harnesses used to simulate Rakazo's complex runtime dependencies without relying on external cloud infrastructure [packages/testkit/src/cli/harness.ts:1-80]().

To prevent accidental leakage of production secrets or live provider usage during local testing, `packages/testkit/src/cli/harness.ts` pins execution variables to emulated drivers unless explicitly configured otherwise [packages/testkit/src/cli/harness.ts:20-68]().

Title: Test Execution Environment Mapping
```mermaid
graph TD
    subgraph NaturalLanguageSpace["Natural Language Space"]
        TestHarness["Test Harness CLI"]
        AgentRuntime["Agent Runtime"]
        SandboxProvider["Sandbox Provider"]
        WakeupDriver["Wakeup Driver"]
    end

    subgraph CodeEntitySpace["Code Entity Space"]
        HARNESS["packages/testkit/src/cli/harness.ts"]
        SR["ScriptedAgentRuntime"]
        FS["FakeSandboxProvider"]
        IM["InMemoryWakeupDriver"]
        COMPOSIO["COMPOSIO_API_KEY"]
        CURSOR["CURSOR_API_KEY"]
    end

    TestHarness --> HARNESS
    AgentRuntime --> SR
    SandboxProvider --> FS
    WakeupDriver --> IM

    HARNESS -->|"Sets AGENT_RUNTIME = \"scripted\""| SR
    HARNESS -->|"Sets SANDBOX_PROVIDER = \"fake\""| FS
    HARNESS -->|"Sets WAKEUP_DRIVER = \"memory\""| IM
    HARNESS -->|"Clears COMPOSIO_API_KEY"| COMPOSIO
    HARNESS -->|"Clears CURSOR_API_KEY"| CURSOR
```
**Sources:**
- [packages/testkit/src/cli/harness.ts:1-80]()
- [packages/testkit/src/cli/harness.ts:20-68]()

---

## Test Categories Overview

Rakazo's testing architecture is categorized into distinct layers, each targeting specific system boundaries and guarantees.

### Unit & Integration Tests (`verify:fast`)
These tests focus on isolated modules or small groups of components using fakes and emulators. Key entities include `FakeSandboxProvider`, `ScriptedAgentRuntime` [packages/testkit/src/cli/harness.ts:20-20](), `ThirdPartyConnectorEmulator` [packages/adapters/src/third-party-connector-emulator.ts:25-25](), and `ComposioEmulator` [packages/testkit/src/connections.test.ts:5-5](). For details, see [Unit & Integration Tests (verify:fast)](#9.1).

### E2E Tests & Evals
End-to-end tests simulate real user interactions across web, desktop, and mobile surfaces using Playwright [apps/web/e2e/golden.spec.ts:19-500]() and Maestro. Evaluative tests assess agent task quality using synthetic services and isolated Postgres databases via `packages/testkit/src/evals/runner.ts` and `packages/testkit/src/evals/cases.ts` [packages/testkit/src/evals/cases.ts:31-48](). For details, see [E2E Tests, Provider Canaries & Evals](#9.2).

### Provider Canaries & CI Reporting
Provider canaries validate live integrations with third-party endpoints like OpenRouter, E2B, and Composio. CI workflows in `.github/workflows/` orchestrate test execution, artifact collection, and dashboard generation. For details, see [CI Pipelines & Test Reporting](#9.3).

Title: Test Infrastructure Architecture and Code Entities
```mermaid
graph TD
    subgraph NaturalLanguageSpace["Natural Language Space"]
        UnitTests["Unit & Integration Tests"]
        E2ETests["E2E Tests"]
        Canaries["Provider Canaries"]
        Evals["Agent Evals"]
        CI["CI Workflows"]
    end

    subgraph CodeEntitySpace["Code Entity Space"]
        FAKE_SANDBOX["FakeSandboxProvider"]
        SCRIPTED_AGENT["ScriptedAgentRuntime"]
        THIRD_PARTY_EMULATOR["ThirdPartyConnectorEmulator"]
        COMPOSIO_EMULATOR["ComposioEmulator"]
        EMAIL_EMULATOR["EmailEmulator"]
        PLAYWRIGHT_WEB["apps/web/e2e/*.spec.ts"]
        PLAYWRIGHT_DESKTOP["apps/desktop/e2e/*.spec.ts"]
        OPENROUTER_API["OpenRouter API"]
        E2B_API["E2B API"]
        EVAL_CLI["packages/testkit/src/cli/evals.ts"]
        EVAL_CASES["packages/testkit/src/evals/cases.ts"]
        GITHUB_ACTIONS[".github/workflows/nightly-verification.yml"]
    end

    UnitTests --> FAKE_SANDBOX
    UnitTests --> SCRIPTED_AGENT
    UnitTests --> THIRD_PARTY_EMULATOR
    UnitTests --> COMPOSIO_EMULATOR
    UnitTests --> EMAIL_EMULATOR

    E2ETests --> PLAYWRIGHT_WEB
    E2ETests --> PLAYWRIGHT_DESKTOP

    Canaries --> OPENROUTER_API
    Canaries --> E2B_API

    Evals --> EVAL_CLI
    Evals --> EVAL_CASES

    CI --> GITHUB_ACTIONS
```
**Sources:**
- [packages/testkit/src/cli/harness.ts:20-20]()
- [packages/adapters/src/third-party-connector-emulator.ts:25-25]()
- [packages/testkit/src/connections.test.ts:5-5]()
- [apps/web/e2e/golden.spec.ts:19-500]()
- [packages/testkit/src/evals/cases.ts:31-48]()
- [packages/testkit/src/cli/evals.ts:18-27]()

---

## Child Pages

*   **[Unit & Integration Tests (verify:fast)](#9.1)** — Fakes and emulators, testkit journeys and authorization tests, executor lifecycle tests, computer replay fixtures, vitest config.
*   **[E2E Tests, Provider Canaries & Evals](#9.2)** — Playwright web/desktop/www e2e suites and helpers, mobile Maestro flows and screenshot galleries, testkit harness CLI, eval runner and cases, nightly verification.
*   **[CI Pipelines & Test Reporting](#9.3)** — GitHub Actions workflows, Playwright report dashboard generator and artifact publication scripts, issue templates, scripts/ directory.

---

