# CI Pipelines & Test Reporting

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.github/ISSUE_TEMPLATE/bug.yml](.github/ISSUE_TEMPLATE/bug.yml)
- [.github/ISSUE_TEMPLATE/config.yml](.github/ISSUE_TEMPLATE/config.yml)
- [.github/ISSUE_TEMPLATE/self-host.yml](.github/ISSUE_TEMPLATE/self-host.yml)
- [.github/workflows/ci.yml](.github/workflows/ci.yml)
- [.github/workflows/computer-replay.yml](.github/workflows/computer-replay.yml)
- [.github/workflows/publish-playwright-report.yml](.github/workflows/publish-playwright-report.yml)
- [.github/workflows/publish-server-image.yml](.github/workflows/publish-server-image.yml)
- [.gitignore](.gitignore)
- [AGENTS.md](AGENTS.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [infra/compose/.env.images.example](infra/compose/.env.images.example)
- [infra/compose/docker-compose.images.yml](infra/compose/docker-compose.images.yml)
- [infra/compose/docker-compose.postgres-host.yml](infra/compose/docker-compose.postgres-host.yml)
- [infra/compose/docker-compose.prod.docker.yml](infra/compose/docker-compose.prod.docker.yml)
- [infra/compose/docker-compose.prod.yml](infra/compose/docker-compose.prod.yml)
- [infra/compose/docker-compose.topology.yml](infra/compose/docker-compose.topology.yml)
- [infra/compose/docker-compose.yml](infra/compose/docker-compose.yml)
- [infra/compose/restrict-computer-egress.sh](infra/compose/restrict-computer-egress.sh)
- [infra/compose/restrict-computer-egress.smoke.sh](infra/compose/restrict-computer-egress.smoke.sh)
- [infra/updater/src/compose-dev-proxy.test.ts](infra/updater/src/compose-dev-proxy.test.ts)
- [infra/updater/src/compose-images.test.ts](infra/updater/src/compose-images.test.ts)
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
- [scripts/extract-playwright-artifacts.py](scripts/extract-playwright-artifacts.py)
- [scripts/publish-playwright-report.sh](scripts/publish-playwright-report.sh)

</details>



This page details the continuous integration (CI) pipelines, Docker container publishing workflows, test reporting dashboard generators, and artifact publication scripts implemented in the Rakazo codebase.

## GitHub Actions Workflows

The repository uses GitHub Actions workflows defined under `.github/workflows/` to handle linting, type-checking, multi-architecture container publishing, test execution, and mobile updates.

### Primary CI Pipeline (`ci.yml`)

The primary continuous integration workflow is defined in [.github/workflows/ci.yml:1-310](). It triggers on pushes to `main` and pull requests [.github/workflows/ci.yml:2-6]().

*   **Lint**: Executes `pnpm lint` to check code style and formatting [.github/workflows/ci.yml:15-29]().
*   **Typecheck**: Executes `pnpm check` and runs `pnpm db:generate` with a temporary `DATABASE_URL` [.github/workflows/ci.yml:30-47]().
*   **Production builds**: Runs `pnpm build` with required environment variables, followed by an Electron smoke test using Playwright [.github/workflows/ci.yml:48-76]().
*   **Unit tests**: Executes `pnpm test` [.github/workflows/ci.yml:77-94]().
*   **Postgres journeys**: Runs integration tests via `pnpm test:integration` against a Testcontainers PostgreSQL instance [.github/workflows/ci.yml:95-110]().
*   **Web E2E**: Invokes the reusable Playwright workflow [.github/workflows/ci.yml:111-116]().
*   **Publish compatible mobile update**: On pushes to `main`, analyzes changed files using `git diff` to determine whether an Over-The-Air (OTA) update can be published or if native changes require a full app build [.github/workflows/ci.yml:117-214]().

```mermaid
graph TD
    A["Push / PR"] --> B["lint ()"]
    A --> C["check ()"]
    A --> D["build ()"]
    A --> E["test ()"]
    A --> F["test-integration ()"]
    A --> G["test-e2e ()"]
    
    B & C & D & E & F & G --> H{"All Jobs Pass?"}
    H -- "Push to main" --> I["publish-mobile-update ()"]
    I --> J{"OTA Eligible?"}
    J -- "Yes" --> K["Publish OTA Update"]
    J -- "No / Blocked" --> L["Skip OTA Update"]
```
Sources:
- [.github/workflows/ci.yml:1-214]()

### Server Image Publishing (`publish-server-image.yml`)

Container images for the application (`app`, `updater`, and `computer`) are built and published using [.github/workflows/publish-server-image.yml:1-179](). 

*   **Multi-Architecture Native Builds**: Leverages native `ubuntu-latest` (amd64) and `ubuntu-24.04-arm` (arm64) runners without QEMU emulation to compile heavy containers like `@rakazo/computer` [.github/workflows/publish-server-image.yml:92-124]().
*   **Push by Digest & Manifest Assembly**: Pushes individual architecture layers by digest (`push-by-digest=true`) and assembles multi-arch manifests for GitHub Container Registry (`ghcr.io`) [.github/workflows/publish-server-image.yml:142-155]().
*   **Pull Request Validation**: Pull requests build images with cache scope rules and verify compose installer smoke scripts (`infra/compose/run-smokes.sh`) without pushing packages [.github/workflows/publish-server-image.yml:36-91]().

```mermaid
graph TD
    A["Workflow Dispatch / Push"] --> B["build (amd64 native runner)"]
    A --> C["build (arm64 native runner)"]
    B --> D["Upload Digest Artifact"]
    C --> E["Upload Digest Artifact"]
    D & E --> F["publish (Assemble Multi-Arch Manifest)"]
    F --> G["Push to GHCR"]
```
Sources:
- [.github/workflows/publish-server-image.yml:1-179]()

---

## Playwright Report Dashboard & Screenshot Artifacts

Rakazo includes a robust test reporting system that aggregates Playwright execution history, classifies failure/checkpoint screenshots, checks visual budgets, and publishes interactive dashboards.

### Dashboard Core Logic (`playwright-report-dashboard.ts`)

The core utility functions for handling run history and screenshot manifests reside in [packages/testkit/src/playwright-report-dashboard.ts:1-196]().

*   `validatePlaywrightScreenshotBudget(count: number, totalBytes: number)`: Enforces `MAX_PLAYWRIGHT_SCREENSHOT_COUNT` (350) and `MAX_PLAYWRIGHT_SCREENSHOT_BYTES` (250MB) limits [packages/testkit/src/playwright-report-dashboard.ts:2-65]().
*   `classifyPlaywrightScreenshot(fileName: string)`: Categorizes screenshot captures into `checkpoint` or `failure`, filtering out automatic successful test finishes [packages/testkit/src/playwright-report-dashboard.ts:67-73]().
*   `compareScreenshotsWithBaseline(screenshots, baseline)`: Matches screenshot hashes (SHA-256) against a stored baseline manifest to label items as `unchanged`, `changed`, `new`, or `unavailable` [packages/testkit/src/playwright-report-dashboard.ts:99-131]().
*   `updatePlaywrightHistory(existingHistory, run)`: Maintains a sorted array of up to `MAX_HISTORY_LENGTH` (100) recent `PlaywrightRun` objects [packages/testkit/src/playwright-report-dashboard.ts:1-147]().
*   `shouldPublishStableMainBaseline(input)`: Determines whether a successful `main` run should overwrite the stable visual regression baseline [packages/testkit/src/playwright-report-dashboard.ts:149-176]().

```mermaid
graph TD
    A["Raw Test Results (.png)"] --> B["collectScreenshots()"]
    B --> C["validatePlaywrightScreenshotBudget()"]
    C --> D["compareScreenshotsWithBaseline()"]
    D --> E["updatePlaywrightHistory()"]
    E --> F["renderPlaywrightDashboard()"]
    D --> G["createScreenshotManifest()"]
```
Sources:
- [packages/testkit/src/playwright-report-dashboard.ts:1-196]()
- [packages/testkit/src/playwright-report-dashboard.test.ts:1-192]()

### CLI Generator Script (`generate-playwright-report-dashboard.ts`)

The CLI script `generate-playwright-report-dashboard.ts` orchestrates artifact generation [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:1-182]():

1.  Traverses test result directories using `findPngFiles()` up to depth limits [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:108-177]().
2.  Validates PNG payloads using `validatePngScreenshot` [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:129]() from [packages/testkit/src/png-validation.ts]().
3.  Computes SHA-256 hashes and copies valid assets into an organized gallery folder [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:134-143]().
4.  Writes `manifest.json`, `index.html`, `review.json`, and the main dashboard history file [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:69-102]().

Sources:
- [packages/testkit/src/cli/generate-playwright-report-dashboard.ts:1-182]()

---

## Issue Templates

Standardized issue reporting templates are housed under `.github/ISSUE_TEMPLATE/` to streamline developer and user feedback:

*   `bug.yml`: Standardized bug report form [.github/ISSUE_TEMPLATE/bug.yml]().
*   `self-host.yml`: Questionnaire for self-hosting environment issues and Docker Compose stack configuration [.github/ISSUE_TEMPLATE/self-host.yml]().
*   `config.yml`: Global issue template settings [.github/ISSUE_TEMPLATE/config.yml]().

Sources:
- [.github/ISSUE_TEMPLATE/bug.yml]()
- [.github/ISSUE_TEMPLATE/self-host.yml]()
- [.github/ISSUE_TEMPLATE/config.yml]()

---

