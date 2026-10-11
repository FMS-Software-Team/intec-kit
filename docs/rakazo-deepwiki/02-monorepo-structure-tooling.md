# Monorepo Structure & Tooling

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.github/ISSUE_TEMPLATE/bug.yml](.github/ISSUE_TEMPLATE/bug.yml)
- [.github/ISSUE_TEMPLATE/config.yml](.github/ISSUE_TEMPLATE/config.yml)
- [.github/ISSUE_TEMPLATE/self-host.yml](.github/ISSUE_TEMPLATE/self-host.yml)
- [.github/workflows/ci.yml](.github/workflows/ci.yml)
- [.github/workflows/publish-playwright-report.yml](.github/workflows/publish-playwright-report.yml)
- [.gitignore](.gitignore)
- [AGENTS.md](AGENTS.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [apps/api/package.json](apps/api/package.json)
- [apps/api/src/index.ts](apps/api/src/index.ts)
- [apps/mobile/app.json](apps/mobile/app.json)
- [apps/mobile/components/CallCard.tsx](apps/mobile/components/CallCard.tsx)
- [apps/mobile/lib/android-permissions.test.ts](apps/mobile/lib/android-permissions.test.ts)
- [apps/mobile/lib/call-card-keep-awake.test.tsx](apps/mobile/lib/call-card-keep-awake.test.tsx)
- [apps/mobile/package.json](apps/mobile/package.json)
- [apps/web/package.json](apps/web/package.json)
- [apps/worker/package.json](apps/worker/package.json)
- [apps/www/package.json](apps/www/package.json)
- [infra/sandboxes/supervisor/package.json](infra/sandboxes/supervisor/package.json)
- [package.json](package.json)
- [packages/adapter-kit/package.json](packages/adapter-kit/package.json)
- [packages/adapters/package.json](packages/adapters/package.json)
- [packages/adapters/src/pi-runtime-models.test.ts](packages/adapters/src/pi-runtime-models.test.ts)
- [packages/auth/package.json](packages/auth/package.json)
- [packages/contracts/package.json](packages/contracts/package.json)
- [packages/db/package.json](packages/db/package.json)
- [packages/logging/package.json](packages/logging/package.json)
- [packages/testkit/package.json](packages/testkit/package.json)
- [packages/testkit/src/cli/build-playwright-pr-screenshot-comment.ts](packages/testkit/src/cli/build-playwright-pr-screenshot-comment.ts)
- [packages/testkit/src/cli/generate-playwright-report-dashboard.ts](packages/testkit/src/cli/generate-playwright-report-dashboard.ts)
- [packages/testkit/src/playwright-artifact-publication.test.ts](packages/testkit/src/playwright-artifact-publication.test.ts)
- [packages/testkit/src/playwright-pr-screenshot-comment.test.ts](packages/testkit/src/playwright-pr-screenshot-comment.test.ts)
- [packages/testkit/src/playwright-pr-screenshot-comment.ts](packages/testkit/src/playwright-pr-screenshot-comment.ts)
- [packages/testkit/src/playwright-report-dashboard.test.ts](packages/testkit/src/playwright-report-dashboard.test.ts)
- [packages/testkit/src/playwright-report-dashboard.ts](packages/testkit/src/playwright-report-dashboard.ts)
- [packages/testkit/src/png-validation.test.ts](packages/testkit/src/png-validation.test.ts)
- [packages/testkit/src/png-validation.ts](packages/testkit/src/png-validation.ts)
- [packages/ui-web/package.json](packages/ui-web/package.json)
- [pnpm-lock.yaml](pnpm-lock.yaml)
- [scripts/dev-watch.mjs](scripts/dev-watch.mjs)
- [scripts/extract-playwright-artifacts.py](scripts/extract-playwright-artifacts.py)
- [scripts/publish-playwright-report.sh](scripts/publish-playwright-report.sh)

</details>



This page details the structural layout, workspace organization, build tooling, orchestration configuration, agent conventions (`AGENTS.md`), automation skills (`.agents/skills`), scripts, and GitHub Actions CI pipelines (`.github/workflows`) used across the Rakazo repository.

Sources: [AGENTS.md:1-19](), [.github/workflows/ci.yml:1-214](), [package.json:1-57]()

---

## Monorepo Layout & Workspace Organization

Rakazo is structured as a pnpm workspace (`packageManager: pnpm@9.15.0`) managed via Turborepo (`turbo.json`) [package.json:7-42](). The repository divides code into deployable applications under `apps/`, shared reusable libraries and contracts under `packages/`, and infrastructure services under `infra/`.

### Applications (`apps/`)
Deployable units representing entry points, UI clients, and backend services:

| Directory | Purpose | Key Technologies |
| :--- | :--- | :--- |
| `apps/api` | Core backend server handling oRPC routes and business logic. | Hono, oRPC, `@hono/node-server` [pnpm-lock.yaml:44-78]() |
| `apps/worker` | Background job processor for agent routines and wakeups. | Graphile Worker [packages/adapters/package.json:36]() |
| `apps/web` | Primary React-based web single-page application. | Vite, React 19, Tailwind [package.json:12]() |
| `apps/desktop` | Electron wrapper hosting the web UI for desktop platforms. | Electron, electron-builder, electron-updater [apps/desktop/package.json:1-88]() |
| `apps/mobile` | Cross-platform native mobile app. | Expo 57, React Native 0.86, Expo Router [apps/mobile/package.json:1-74]() |
| `apps/www` | Public marketing website and documentation. | Astro 7, React [apps/www/package.json:1-35]() |

Sources: [apps/desktop/package.json:1-88](), [apps/mobile/package.json:1-74](), [apps/www/package.json:1-35](), [package.json:1-57](), [pnpm-lock.yaml:44-78]()

### Packages (`packages/`)
Shared libraries, contracts, and adapters:

| Directory | Purpose |
| :--- | :--- |
| `packages/contracts` | Canonical oRPC contract definitions, domain schemas, and event types. |
| `packages/db` | Prisma schema, database client, and data migrations [package.json:17-18](). |
| `packages/core` | Shared business logic, cron helpers, event bus, and security guards. |
| `packages/adapter-kit` | Abstract interfaces for sandboxes, model runtimes, and wakeup drivers. |
| `packages/adapters` | Concrete implementations (Pi runtime, E2B, Daytona, Slack/Telegram chat adapters). |
| `packages/chat-ui` | Cross-platform markdown rendering components for web and native. |
| `packages/ui-web` | shadcn-style React components based on Radix primitives. |
| `packages/ui-tokens` | Centralized semantic design tokens (`tokens.css`) [AGENTS.md:18](). |
| `packages/auth` | Better Auth setup, identity trust, and signup policies. |
| `packages/logging` | Structured logging with automatic PII/secret redaction. |
| `packages/memory` | Memory providers (Markdown store, Supermemory) and scopes. |
| `packages/testkit` | Test harnesses, model emulators, E2E helpers, and dashboards. |

Sources: [AGENTS.md:18](), [package.json:1-57](), [packages/adapters/package.json:1-56]()

### Infrastructure (`infra/`)
Low-level containers, supervisor daemons, and docker-compose configurations:

| Directory | Purpose | Key Technologies |
| :--- | :--- | :--- |
| `infra/sandboxes/supervisor` | Hono service owning the Docker socket for sandbox isolation. | Hono, Dockerode [infra/sandboxes/supervisor/package.json:1-26]() |
| `infra/updater` | Server-side auto-update sidecar and image pinning manager. | Hono, YAML |
| `infra/compose` | Docker compose stacks and smoke test scripts [package.json:21,34-35](). | |

Sources: [package.json:21,34-35](), [infra/sandboxes/supervisor/package.json:1-26]()

### Workspace Dependency & Code Entity Mapping

The following diagram bridges high-level system components to their concrete code entities within the monorepo workspace structure.

```mermaid
graph TD
    subgraph "Natural Language Space"
        API["API Server"]
        WebClient["Web UI"]
        SandboxSupervisor["Sandbox Supervisor"]
        MobileClient["Mobile App"]
    end

    subgraph "Code Entity Space"
        AppsAPI["apps/api (@hono/node-server + @orpc/server)"]
        AppsWeb["apps/web (Vite + React 19)"]
        InfraSupervisor["infra/sandboxes/supervisor (Dockerode)"]
        AppsMobile["apps/mobile (Expo 57 + React Native)"]
    end

    API --> AppsAPI
    WebClient --> AppsWeb
    SandboxSupervisor --> InfraSupervisor
    MobileClient --> AppsMobile
```
Sources: [apps/mobile/package.json:1-74](), [infra/sandboxes/supervisor/package.json:1-26](), [package.json:1-57](), [pnpm-lock.yaml:44-78]()

---

## Tooling & Turborepo Orchestration

Build caching, parallel execution, and pipeline tasks are coordinated by Turborepo (`turbo.json`) and pnpm workspaces [package.json:1-57](). 

### Task Definitions (`package.json`)
The root package scripts define orchestration entrypoints for building, checking, testing, and running compose stacks [package.json:11-36]():
- **`dev`**: Runs parallel development servers for API, worker, web, and sandbox supervisor [package.json:12]().
- **`build`**: Executes `turbo build` across all workspace packages [package.json:13]().
- **`check`**: Runs static typechecking via `turbo check` [package.json:14]().
- **`lint` / `format`**: Executes Biome static linting and formatting across the monorepo [package.json:15-16]().
- **`db:generate` / `db:migrate`**: Manages Prisma client generation and database migrations [package.json:17-18]().
- **`test`**: Executes test suites using Vitest [package.json:20]().
- **`test:integration`**: Executes Postgres integration journeys via Testcontainers [CONTRIBUTING.md:15]().

```mermaid
graph TD
    Start["pnpm build"] --> Gen["db:generate (Prisma Client)"]
    Gen --> Upstream["turbo build (Shared Packages)"]
    Upstream --> AppBuild["apps/* build tasks"]
    AppBuild --> Cache["Turborepo Cache Output"]
```
Sources: [CONTRIBUTING.md:10-25](), [package.json:11-36]()

---

## Conventions & AI Agent Rules (`AGENTS.md`)

The repository root houses `AGENTS.md`, establishing strict engineering rules for code contributions, security handling, and design consistency [AGENTS.md:1-19]().

### Key Conventions
- **Public Repository Security**: All tracked content is public. Never commit real credentials, `.env` files, production data, or local machine identifiers [AGENTS.md:3,16]().
- **Unified Product Across Surfaces**: Core business logic must be shared in `packages/`, keeping platform-specific code minimal [AGENTS.md:4]().
- **Provider Neutrality**: Vendor SDKs must be isolated behind provider-neutral interfaces (`packages/adapter-kit`) [AGENTS.md:5]().
- **UI Minimalism & Tokens**: All colors must reference semantic tokens in `@rakazo/ui-tokens` (generating `tokens.css`). Hardcoded product hex codes or arbitrary values are prohibited [AGENTS.md:18]().
- **Automated Pull Request Checks**: Developers must run helper skills like `.agents/skills/pr-watch/SKILL.md` to monitor PR checks until terminal [AGENTS.md:14]().

Sources: [AGENTS.md:1-19]()

---

## Scripts & Automation Utilities (`scripts/`)

The repository maintains a robust set of verification CLIs and utility scripts under `packages/testkit/src/cli/` and root configuration directories [package.json:22-31](), [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:1-182]():
- **`test:integration`**: Runs Postgres integration journeys (`packages/testkit/src/cli/harness.ts --integration`) [package.json:22]()
- **`test:e2e`**: Executes Playwright E2E suites against emulated environments (`packages/testkit/src/cli/harness.ts --e2e`) [package.json:23]()
- **`test:evals`**: Runs agent quality evaluation test cases [package.json:29]()
- **`generate-playwright-report-dashboard.ts`**: Aggregates Playwright test results, validates PNG budgets, and builds static report dashboards and screenshot galleries [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:1-146]()

```mermaid
graph TD
    CliEntry["packages/testkit/src/cli/generate-playwright-report-dashboard.ts"] --> Collect["collectScreenshots()"]
    Collect --> Budget["validatePlaywrightScreenshotBudget()"]
    Budget --> Compare["compareScreenshotsWithBaseline()"]
    Compare --> Manifest["createScreenshotManifest()"]
    Manifest --> Render["renderPlaywrightDashboard()"]
```
Sources: [package.json:22-31](), [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:1-146]()

---

## CI Workflows & Automation (`.github/workflows`)

Continuous integration and automated releases are defined in `.github/workflows/` [.github/workflows/ci.yml:1-214](). The primary pipeline `ci.yml` runs on push to `main` and on pull requests [.github/workflows/ci.yml:1-6]().

### CI Jobs & Architecture Mapping
- **`lint`**: Runs Biome static linting and formatting checks [.github/workflows/ci.yml:15-29]().
- **`check`**: Generates the Prisma client and runs TypeScript typechecking (`pnpm check`) [.github/workflows/ci.yml:30-47]().
- **`build`**: Executes production builds across the monorepo, runs Electron smoke tests with `xvfb-run`, and uploads desktop setup screenshots [.github/workflows/ci.yml:48-76]().
- **`test`**: Executes unit test suites (`pnpm test`) [.github/workflows/ci.yml:77-94]().
- **`test-integration`**: Runs Postgres integration journeys (`pnpm test:integration`) [.github/workflows/ci.yml:95-110]().
- **`test-e2e`**: Executes Playwright web E2E tests [.github/workflows/ci.yml:111-116]().
- **`publish-mobile-update`**: Automatically evaluates changes for mobile OTA compatibility on `main` pushes [.github/workflows/ci.yml:117-214]().

```mermaid
graph TD
    subgraph "Natural Language Space"
        LinterJob["Lint Pipeline"]
        TypecheckJob["Typecheck Pipeline"]
        BuildJob["Production Build & Electron Smoke"]
        UnitTestJob["Unit Test Runner"]
        IntegrationJob["Postgres Journeys"]
        E2EJob["Web E2E Tests"]
    end

    subgraph "Code Entity Space"
        CiLint[".github/workflows/ci.yml (job: lint)"]
        CiCheck[".github/workflows/ci.yml (job: check)"]
        CiBuild[".github/workflows/ci.yml (job: build)"]
        CiTest[".github/workflows/ci.yml (job: test)"]
        CiIntegration[".github/workflows/ci.yml (job: test-integration)"]
        CiE2E[".github/workflows/ci.yml (job: test-e2e)"]
    end

    LinterJob --> CiLint
    TypecheckJob --> CiCheck
    BuildJob --> CiBuild
    UnitTestJob --> CiTest
    IntegrationJob --> CiIntegration
    E2EJob --> CiE2E
```
Sources: [.github/workflows/ci.yml:1-214]()

---

