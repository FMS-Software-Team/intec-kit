# Getting Started & Self-Hosting

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.env.example](.env.example)
- [.github/workflows/computer-replay.yml](.github/workflows/computer-replay.yml)
- [.github/workflows/publish-server-image.yml](.github/workflows/publish-server-image.yml)
- [README.md](README.md)
- [SETUP_PROMPT.md](SETUP_PROMPT.md)
- [apps/api/src/app.ts](apps/api/src/app.ts)
- [apps/api/src/env.test.ts](apps/api/src/env.test.ts)
- [apps/api/src/env.ts](apps/api/src/env.ts)
- [apps/worker/src/index.ts](apps/worker/src/index.ts)
- [docs/self-host-restricted-network.md](docs/self-host-restricted-network.md)
- [docs/self-host-sandbox-providers.md](docs/self-host-sandbox-providers.md)
- [docs/self-host.md](docs/self-host.md)
- [infra/compose/.env.images.example](infra/compose/.env.images.example)
- [infra/compose/docker-compose.images.yml](infra/compose/docker-compose.images.yml)
- [infra/compose/docker-compose.postgres-host.yml](infra/compose/docker-compose.postgres-host.yml)
- [infra/compose/docker-compose.prod.docker.yml](infra/compose/docker-compose.prod.docker.yml)
- [infra/compose/docker-compose.prod.yml](infra/compose/docker-compose.prod.yml)
- [infra/compose/docker-compose.topology.yml](infra/compose/docker-compose.topology.yml)
- [infra/compose/docker-compose.yml](infra/compose/docker-compose.yml)
- [infra/compose/install-images-curl-proxy.smoke.sh](infra/compose/install-images-curl-proxy.smoke.sh)
- [infra/compose/install-images-env-proxy.smoke.sh](infra/compose/install-images-env-proxy.smoke.sh)
- [infra/compose/install-images-pull-never.smoke.sh](infra/compose/install-images-pull-never.smoke.sh)
- [infra/compose/install-images.sh](infra/compose/install-images.sh)
- [infra/compose/mirror-startup-doc.smoke.sh](infra/compose/mirror-startup-doc.smoke.sh)
- [infra/compose/restrict-computer-egress.sh](infra/compose/restrict-computer-egress.sh)
- [infra/compose/restrict-computer-egress.smoke.sh](infra/compose/restrict-computer-egress.smoke.sh)
- [infra/compose/run-smokes.sh](infra/compose/run-smokes.sh)
- [infra/updater/src/compose-dev-proxy.test.ts](infra/updater/src/compose-dev-proxy.test.ts)
- [infra/updater/src/compose-images.test.ts](infra/updater/src/compose-images.test.ts)
- [packages/testkit/src/compose-installer-smoke.test.ts](packages/testkit/src/compose-installer-smoke.test.ts)

</details>



This page provides a comprehensive technical guide for initializing a Rakazo environment, covering local source-checkout development, containerized production self-hosting, environment configuration variables, cryptographic secret isolation, Docker Compose topologies, automated installer scripts, restricted-network setups, and database schema migrations. Rakazo runs as a multi-process system comprising an API server (`apps/api`), a background worker (`apps/worker`), a sandbox supervisor (`infra/sandboxes/supervisor`), a PostgreSQL database, and various client interfaces.

Sources: [README.md:1-41](), [docs/self-host.md:1-4](), [infra/compose/docker-compose.yml:1-175]()

---

## Environment Configuration & Variables

Rakazo relies on robust environment configuration files (`.env.example`, `infra/compose/.env.images.example`) to govern application behavior, feature flags, sandbox providers, and security secrets. The configuration is loaded and validated at startup by `loadEnv` in `apps/api/src/env.ts` [.env.example:1-132](), [apps/api/src/env.ts:110-157]().

### Core Configuration Variables

| Variable | Code Entity / Scope | Default | Description |
| :--- | :--- | :--- | :--- |
| `SANDBOX_PROVIDER` | `env.sandboxProvider` | `docker` | Sandbox driver (`docker`, `e2b`, `daytona`, `box`, `fake`) [.env.example:52]() |
| `AGENT_RUNTIME` | `env.agentRuntime` | `pi` | Agent execution engine [.env.example:82]() |
| `WAKEUP_DRIVER` | `env.wakeupDriver` | `graphile` | Background task scheduling driver [.env.example:86]() |
| `DATA_DIR` | `env.dataDir` | `./data` | Local storage root for bot homes and artifacts [.env.example:41]() |
| `SANDBOX_IDLE_MS` | `env.sandboxIdleMs` | `600000` | Inactivity duration before pausing bot containers [.env.example:98]() |
| `BETTER_AUTH_SECRET` | Auth session signing | *Required* | Secret used by Better Auth session management [.env.example:19]() |
| `ENCRYPTION_KEY` | Credential store | *Required* | 64-hex key for encrypting stored integration tokens [.env.example:31]() |
| `SCREEN_PROXY_SECRET` | Screen Proxy | *Required* | Secret used to sign short-lived `/novnc/*` capability URLs [.env.example:51]() |
| `SANDBOX_SUPERVISOR_TOKEN` | Supervisor API | *Required* | Token protecting internal supervisor endpoints [.env.example:45]() |

Sources: [.env.example:1-132](), [apps/api/src/env.ts:1-173](), [infra/compose/.env.images.example:1-96]()

### Secret Management & Distinctness Rules
Rakazo enforces strict isolation between cryptographic secrets. The following values must be independently generated using cryptographically secure randomness (`openssl rand -hex`) and must **never** be reused across different keys:
* `BETTER_AUTH_SECRET`: Session and authentication state signing [.env.example:19]().
* `ENCRYPTION_KEY`: At-rest encryption key for external integration credentials [.env.example:31]().
* `SCREEN_PROXY_SECRET`: Secret used to sign short-lived screen proxy capabilities [.env.example:51]().
* `SANDBOX_SUPERVISOR_TOKEN`: Authentication bearer token for API-to-supervisor RPC [.env.example:45]().

Sources: [docs/self-host.md:84](), [.env.example:17-51]()

---

## System Initialization & Natural Language to Code Mapping

The following diagram bridges natural language concepts (such as deployment initialization, database migration, and sandbox supervision) directly to their underlying code entities, files, and runner functions.

```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        LS["LocalSourceCheckout"]
        PI["PublishedImagesInstaller"]
        SB["SandboxSupervisor"]
        MG["DatabaseMigrations"]
    end

    subgraph "CodeEntitySpace"
        CMD["pnpm_dev<br/>package.json"]
        SH["install_images<br/>infra/compose/install-images.sh"]
        SUP["sandbox_supervisor<br/>infra/sandboxes/supervisor/Dockerfile"]
        PRISMA["prisma_migrate_deploy<br/>packages/db"]
    end

    LS -->|Executes| CMD
    PI -->|Invokes| SH
    SB -->|Spawns| SUP
    MG -->|Runs| PRISMA
```
Sources: [README.md:111-146](), [infra/compose/install-images.sh:1-53](), [infra/compose/docker-compose.yml:19-48](), [infra/compose/docker-compose.yml:68]()

---

## Desktop Setup & Client Configuration Mapping

The following diagram maps client initialization and desktop startup targets in `apps/desktop` to their respective code modules, configuration parsers, and validation functions.

```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        DT["DesktopAppLaunch"]
        NC["NewDockerStackChoice"]
        EX["ExistingServerInstance"]
        HP["HealthAndProtocolProbe"]
    end

    subgraph "CodeEntitySpace"
        SRV["resolveStartupTarget<br/>apps/desktop/src/setup-config.ts"]
        ML["managedLocalOpenUrl<br/>apps/desktop/src/setup-config.ts"]
        NRM["normalizeServerUrl<br/>apps/desktop/src/setup-config.ts"]
        HLT["isRakazoHealth<br/>apps/desktop/src/setup-config.ts"]
    end

    DT -->|Evaluates| SRV
    NC -->|Validates| ML
    EX -->|Sanitizes| NRM
    HP -->|Verifies| HLT
```
Sources: [apps/desktop/src/setup-config.ts:22-48](), [apps/desktop/src/setup-config.ts:54-59](), [apps/desktop/src/setup-config.ts:108-123](), [apps/desktop/src/setup-config.ts:173-182]()

---

## Docker Compose Stacks & Topologies

Rakazo provides multiple Docker Compose configurations tailored for different deployment environments.

### 1. Base Development Stack (`docker-compose.yml`)
Used for local source checkouts. It orchestrates PostgreSQL, the sandbox supervisor, the API server, the background worker, and a Vite preview container for the web app [README.md:136-146](), [infra/compose/docker-compose.yml:1-175]().

### 2. Published Images Stack (`docker-compose.images.yml`)
Designed for operators running without a source checkout. It pulls pre-built multi-arch images (`amd64` + `arm64`) from GitHub Container Registry (`ghcr.io/elie222/rakazo/app` and `ghcr.io/elie222/rakazo/computer`) [docs/self-host.md:13-22](), [infra/compose/docker-compose.images.yml:1-41]().

### 3. Production Compose Stack (`docker-compose.prod.yml`)
Configured with strict security constraints (`no-new-privileges`, capability dropping, resource limits) for production environments [infra/compose/docker-compose.prod.yml:1-191]().

### Bot Computer Resource Ceilings
Each Docker computer runs Xvfb, a window manager, and full Chromium driven by an agent. Ceilings are governed by environment variables passed to the supervisor:
* `RAKAZO_COMPUTER_MEMORY`: Defaults to `2g` (minimum `6m`) [docs/self-host.md:83]().
* `RAKAZO_COMPUTER_CPUS`: Defaults to `2` whole or fractional cores [docs/self-host.md:84]().
* `RAKAZO_COMPUTER_PIDS_LIMIT`: Defaults to `2048` processes [docs/self-host.md:85]().

```mermaid
graph TD
    subgraph "ComposeNetworkApp"
        API["api_service<br/>infra/compose/docker-compose.yml:64"]
        Worker["worker_service<br/>infra/compose/docker-compose.yml:114"]
        Web["web_service<br/>infra/compose/docker-compose.yml:160"]
        Supervisor["supervisor_service<br/>infra/compose/docker-compose.yml:19"]
    end

    subgraph "ComposeNetworkData"
        Postgres["postgres_service<br/>infra/compose/docker-compose.yml:2"]
        DataInit["data_init_service<br/>infra/compose/docker-compose.yml:57"]
    end

    subgraph "SandboxDaemon"
        DockerSocket["/var/run/docker.sock"]
        BotContainer["rakazo/computer:local"]
    end

    API -->|Prisma| Postgres
    Worker -->|Graphile| Postgres
    API -->|HTTP REST| Supervisor
    Supervisor -->|Docker API| DockerSocket
    DockerSocket -->|Provision| BotContainer
    DataInit -->|Chown 1000:1000| DataVolume[("appdata_volume")]
```
Sources: [infra/compose/docker-compose.yml:1-175](), [infra/compose/docker-compose.images.yml:1-177](), [docs/self-host.md:75-88]()

---

## Published Images & The Installer Script (`install-images.sh`)

For rapid deployment without cloning the repository, operators use the automated installer script `install-images.sh` [README.md:67-71](), [infra/compose/install-images.sh:1-53]().

### Installer Execution Flow
1. **Prerequisite Check**: Validates that `curl`, `docker`, `docker compose`, and `openssl` are installed on the host [infra/compose/install-images.sh:68-73]().
2. **Proxy Environment Setup**: Parses proxy configurations (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`) from existing `.env` files via `load_proxy_vars_from_env_file` and syncs curl environment [infra/compose/install-images.sh:80-169]().
3. **Environment Generation**: If `.env` is absent, downloads `.env.images.example`, copies it to `.env`, and automatically populates required secrets using `openssl rand -hex` [infra/compose/install-images.sh:213-230]().
4. **Pull & Start**: Pulls the designated image tags (defaulting to `edge` for main builds) and starts the compose stack [README.md:80](), [docs/self-host.md:24-30]().

Supported flags for `install-images.sh`:
* `--prepare-only`: Downloads configuration files and generates `.env` without starting containers [docs/self-host.md:28](), [infra/compose/install-images.sh:34-36]().
* `--local`: Skips remote downloads for Compose files if pre-placed in the working directory [infra/compose/install-images.sh:37-39]().
* `--offline` / `--pull-never`: Air-gap bootstrap mode preserving local files without triggering network image pulls [infra/compose/install-images.sh:43-47]().

Sources: [docs/self-host.md:13-30](), [infra/compose/install-images.sh:1-227]()

---

## Restricted Networks & Computer Egress

For air-gapped environments or restricted networks, Rakazo supports registry mirrors and egress isolation [docs/self-host.md:70-112]().

### Restricted Computer Egress
Docker computers have full outbound access by default. Restricted mode blocks computer traffic to the host, LAN, and cloud metadata endpoints (`169.254.169.254`) while keeping public internet access [docs/self-host.md:91-97]().
1. Set `SANDBOX_COMPUTER_EGRESS=restricted` in `.env` [.env.example:115-118]().
2. Run the host ruleset script once on the Docker host:
   ```bash
   sudo bash infra/compose/restrict-computer-egress.sh
   ```
   [docs/self-host.md:100-107]()

Sources: [docs/self-host.md:70-112](), [.env.example:115-118](), [infra/compose/restrict-computer-egress.sh:1-100]()

---

## Database Migrations & Schema Initialization

Database initialization and schema management are handled via Prisma ORM (`packages/db`) [README.md:141-143]().

* **Local Development**: Executed manually via `pnpm db:generate` and `pnpm db:migrate` [README.md:142-143]().
* **Docker / Production Startup**: The `api` container automatically executes migrations on startup prior to launching the Hono server [infra/compose/docker-compose.yml:68](), [infra/compose/docker-compose.images.yml:105-109]():
  ```bash
  pnpm --filter @rakazo/db exec prisma migrate deploy && pnpm --filter @rakazo/api start
  ```

Sources: [README.md:141-143](), [infra/compose/docker-compose.yml:68](), [infra/compose/docker-compose.images.yml:105-109]()

---

