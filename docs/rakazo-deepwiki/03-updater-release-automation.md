# Updater & Release Automation

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.github/workflows/desktop-macos-screenshot.yml](.github/workflows/desktop-macos-screenshot.yml)
- [.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml)
- [CHANGELOG.md](CHANGELOG.md)
- [apps/desktop/assets/README.md](apps/desktop/assets/README.md)
- [apps/desktop/assets/icon-macos.png](apps/desktop/assets/icon-macos.png)
- [apps/desktop/src/auto-update.test.ts](apps/desktop/src/auto-update.test.ts)
- [apps/desktop/src/auto-update.ts](apps/desktop/src/auto-update.ts)
- [apps/desktop/src/release-workflow.test.ts](apps/desktop/src/release-workflow.test.ts)
- [apps/mobile/assets/adaptive-icon.png](apps/mobile/assets/adaptive-icon.png)
- [apps/mobile/assets/icon-background.png](apps/mobile/assets/icon-background.png)
- [apps/mobile/assets/icon.png](apps/mobile/assets/icon.png)
- [apps/mobile/assets/monochrome-icon.png](apps/mobile/assets/monochrome-icon.png)
- [apps/web/e2e/desktop-update.spec.ts](apps/web/e2e/desktop-update.spec.ts)
- [apps/web/src/components/DesktopUpdates.tsx](apps/web/src/components/DesktopUpdates.tsx)
- [infra/updater/package.json](infra/updater/package.json)
- [infra/updater/src/compose-service.test.ts](infra/updater/src/compose-service.test.ts)
- [infra/updater/src/fork-recovery.test.ts](infra/updater/src/fork-recovery.test.ts)
- [infra/updater/src/index.test.ts](infra/updater/src/index.test.ts)
- [infra/updater/src/index.ts](infra/updater/src/index.ts)
- [infra/updater/src/updater-logic.test.ts](infra/updater/src/updater-logic.test.ts)
- [infra/updater/src/updater-logic.ts](infra/updater/src/updater-logic.ts)
- [packages/core/src/compose-update.test.ts](packages/core/src/compose-update.test.ts)
- [packages/core/src/compose-update.ts](packages/core/src/compose-update.ts)

</details>



## Purpose and Scope
This page documents Rakazo’s updater sidecar architecture (`infra/updater`), Docker Compose image pinning and production topologies (`infra/compose`), core update logic (`packages/core`), server-update RPC routes and web UI components, desktop release workflows and auto-update logic (`apps/desktop`), and the CHANGELOG release documentation (`CHANGELOG.md`). It provides full technical depth on how self-hosted and official installations manage versions, execute atomic container recreates, publish multi-architecture container images, and secure desktop auto-updates.

Sources: [infra/updater/src/index.ts:1-125](), [infra/compose/docker-compose.prod.yml:1-152](), [packages/core/src/compose-update.ts:1-160](), [apps/desktop/src/auto-update.ts:1-50](), [.github/workflows/release-desktop.yml:1-100]()

---

## 1. Updater Sidecar Architecture (`infra/updater`)

The updater service (`infra/updater`) is an isolated Hono HTTP server running as root inside a dedicated container (`infra/updater/Dockerfile`) with direct access to the Docker socket (`/var/run/docker.sock`). Because Docker socket access is root-equivalent on the host, the updater is strictly opt-in (`profiles: [updater]`), publishes no ports to the host, and communicates exclusively over an internal Docker network (`control`) shared with the API server [infra/updater/src/compose-service.test.ts:48-61](), [infra/updater/src/index.ts:165-184]().

### Security Boundaries & Environment Sanitization
Child processes spawned by the updater (such as `git` or `docker compose`) do not inherit the application's secret-filled environment variables. `commandEnvironment()` constructs an explicit allowlist of passthrough environment variables (`PATH`, `HOME`, `HTTP_PROXY`, `DOCKER_HOST`, etc.) and automatically configures `git` safe directory ownership for `RAKAZO_DEPLOY_DIR` to prevent exit code `128` "dubious ownership" errors when running as root against a bind-mounted non-root workspace [infra/updater/src/index.ts:70-125]().

Diagram: Updater Request Execution Flow
```mermaid
graph TD
    subgraph NaturalLanguageSpace ["Natural Language Space"]
      API["API Server Request"] -->|HTTP / Bearer Token| UpdaterApp["Updater Service"]
      UpdaterApp -->|Executes Child Process| GitDocker["Git & Docker Compose CLI"]
    end

    subgraph CodeEntitySpace ["Code Entity Space"]
      API_Client["apps/api/src/server-update.ts"] -->|POST /plan, /apply, /rollback| HonoApp["createUpdaterApp() in infra/updater/src/index.ts"]
      HonoApp -->|commandEnvironment()| EnvSanitizer["commandEnvironment() in infra/updater/src/index.ts:91"]
      HonoApp -->|runCommand()| Runner["execFile() with shell: false in infra/updater/src/index.ts:132"]
      Runner -->|Docker API| DockerSock["/var/run/docker.sock"]
    end

    API --> API_Client
    UpdaterApp --> HonoApp
    GitDocker --> Runner
```
Sources: [infra/updater/src/index.ts:1-163](), [infra/updater/src/compose-service.test.ts:34-82]()

---

## 2. Compose Image Pinning & Stack Topologies

Rakazo provides production Compose configurations [infra/compose/docker-compose.prod.yml:1-152]() where images can be built locally or pulled from a registry.

### Service Isolation & Image Tags
Services are pinned independently to prevent circular recreation loops:
* The `updater` service pins its own image tag (`RAKAZO_UPDATER_IMAGE_TAG`) separately from the application image (`RAKAZO_IMAGE_TAG`) so that an update can never pull and recreate the updater container underneath an active update run [infra/updater/src/compose-service.test.ts:91-96]().
* Third-party dependencies such as `postgres` are pinned by SHA256 image digests for supply-chain integrity [infra/updater/src/compose-service.test.ts:100-103]().

Diagram: Production Topology & Control Network
```mermaid
graph TD
    subgraph NaturalLanguageSpace ["Natural Language Space"]
      ExternalClient["External Client / Browser"] -->|HTTPS / Edge Proxy| Caddy["Caddy Edge Router"]
      Caddy -->|/api/*| API["API Service"]
      API -->|Docker Control Network| Updater["Updater Sidecar"]
      Updater -->|Docker Socket| DockerSocket["/var/run/docker.sock"]
    end

    subgraph CodeEntitySpace ["Code Entity Space"]
      CaddyEdge["infra/compose/docker-compose.prod.yml:caddy"] -->|Network 'edge'| WebUI["apps/web"]
      WebUI -->|Network 'app'| APIService["infra/compose/docker-compose.prod.yml:api"]
      APIService -->|Network 'control'| UpdaterService["infra/compose/docker-compose.prod.yml:updater"]
      UpdaterService -->|Volume Mount| Sock["/var/run/docker.sock"]
    end
```
Sources: [infra/compose/docker-compose.prod.yml:1-152](), [infra/updater/src/compose-service.test.ts:34-140]()

---

## 3. Core Update Logic & Strategies (`packages/core`)

Update planning and strategy resolution reside in `packages/core/src/compose-update.ts`. The core module validates image names, tags, and compose project names using strict regular expressions to block command injection or path traversal attempts via configuration variables.

### Strategy Selection: Pull vs Build
`chooseUpdateStrategy()` determines whether an update should execute a registry pull or a local source build:
* **Pull Strategy**: Used when targeting the official repository (`PUBLISHED_IMAGE_REPO = "elie222/rakazo"`), downloading pre-compiled multi-architecture images from GitHub Container Registry (GHCR).
* **Build Strategy**: Used for forks (`official: false`), where local checkouts must be compiled because no external registry publishes images for custom namespaces.

| Helper Function | Purpose | Validation Rule |
|----------------|---------|-----------------|
| `isValidImageTag(tag)` | Validates image tag strings | Alphanumeric, underscores, dots, hyphens (max 128 chars) |
| `isValidImageName(name)`| Validates registry repository paths | Host/namespace/repository segment compliance |
| `forkImageTag(commit)` | Generates local tag for fork builds | `local-<40-char-hex-commit>` |
| `commitImageTag(commit)`| Generates source-addressed SHA tag | `sha-<40-char-hex-commit>` |

Sources: [packages/core/src/compose-update.ts:1-160](), [packages/core/src/compose-update.test.ts:1-92]()

---

## 4. Server-Update RPC, API & Web UI Integration

The API server exposes update capabilities to the web interface via oRPC and internal endpoints, which proxy requests to the updater sidecar (`http://updater:7092`) using the shared bearer token [infra/updater/src/compose-service.test.ts:138](), [infra/updater/src/index.ts:185-194]().

### Web UI Overlays & Recreate Flow
The software update section and management scripts manage state transitions in the browser:
1. **Plan (`POST /plan`)**: Validates repository state, computes diffs, and returns an update plan (`ComposeUpdateStep[]`) [infra/updater/src/index.ts:215]().
2. **Apply (`POST /apply`)**: Triggers sequential execution of git fetch/checkout/merge, image pulling or building, and container recreation (`RECREATED_SERVICES = ["api", "worker", "web"]`) [packages/core/src/compose-update.ts:46]().
3. **Rollback (`POST /rollback`)**: Reverts `RAKAZO_IMAGE_TAG` to `RAKAZO_IMAGE_TAG_PREVIOUS` stored in the deployment `.env` file [packages/core/src/compose-update.ts:30-31]().

Sources: [infra/updater/src/index.ts:175-216](), [packages/core/src/compose-update.ts:1-47](), [infra/updater/src/compose-service.test.ts:135-140]()

---

## 5. Desktop Release Workflow & Auto-Update (`apps/desktop`)

Desktop releases and auto-updates are handled via Electron's built-in update mechanisms combined with GitHub Actions workflows (`.github/workflows/release-desktop.yml`).

### Release Validation & Artifact Signing
The stable release workflow (`release-desktop.yml`) validates tags, checks version number alignment between git tags and `apps/desktop/package.json`, ensures strict ancestry against `main`, and manages signing/notarization across macOS, Linux, and Windows platforms [.github/workflows/release-desktop.yml:1-100]().
* **macOS**: Signed and notarized using short-lived App Store Connect API keys with strict file permission checks (`chmod 600`) and secure cleanup [.github/workflows/release-desktop.yml:127-163]().
* **Windows**: Built with Authenticode code-signing when configured via repository secrets (`DESKTOP_WIN_CSC_LINK`) [.github/workflows/release-desktop.yml:92-98]().

Diagram: Desktop Release & Auto-Update Architecture
```mermaid
graph TD
    subgraph NaturalLanguageSpace ["Natural Language Space"]
      TagPush["Push Tag v*"] -->|Triggers| Workflow["GitHub Actions release-desktop.yml"]
      Workflow -->|Validates Ancestry| PlatformBuild["Multi-Platform Build Job"]
      PlatformBuild -->|Code Signing & Notarization| ReleaseArtifacts["Signed YML & Installers"]
    end

    subgraph CodeEntitySpace ["Code Entity Space"]
      WorkflowJob[".github/workflows/release-desktop.yml:validate"] -->|Check Version Match| PkgJson["apps/desktop/package.json"]
      PkgJson --> BuildMatrix[".github/workflows/release-desktop.yml:build"]
      BuildMatrix --> ElectronBuilder["electron-builder in apps/desktop"]
      ElectronProvider["apps/desktop/src/auto-update.ts"] -->|Electron AutoUpdater| ReleaseFeed["latest.yml / latest-mac.yml"]
    end
```
Sources: [.github/workflows/release-desktop.yml:1-100](), [apps/desktop/src/auto-update.ts:1-50](), [apps/desktop/src/auto-update.test.ts:1-100]()

---

## 6. Changelog & Release Documentation (`CHANGELOG.md`)

Rakazo maintains a rigorous changelog adhering to the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format (`CHANGELOG.md`). Notable product changes, fixes, security upgrade notes, and version increments are documented per tagged release and unreleased staging state [CHANGELOG.md:1-45]().

Sources: [CHANGELOG.md:1-45]()

---

