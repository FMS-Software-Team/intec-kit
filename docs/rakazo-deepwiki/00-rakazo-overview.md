# Rakazo Overview

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.env.example](.env.example)
- [README.md](README.md)
- [SETUP_PROMPT.md](SETUP_PROMPT.md)
- [apps/api/src/app.ts](apps/api/src/app.ts)
- [apps/api/src/env.test.ts](apps/api/src/env.test.ts)
- [apps/api/src/env.ts](apps/api/src/env.ts)
- [apps/api/src/memory-provider-config.ts](apps/api/src/memory-provider-config.ts)
- [apps/api/src/router.ts](apps/api/src/router.ts)
- [apps/mobile/app.json](apps/mobile/app.json)
- [apps/mobile/components/CallCard.tsx](apps/mobile/components/CallCard.tsx)
- [apps/mobile/lib/android-permissions.test.ts](apps/mobile/lib/android-permissions.test.ts)
- [apps/mobile/lib/call-card-keep-awake.test.tsx](apps/mobile/lib/call-card-keep-awake.test.tsx)
- [apps/mobile/package.json](apps/mobile/package.json)
- [apps/web/package.json](apps/web/package.json)
- [apps/worker/src/index.ts](apps/worker/src/index.ts)
- [apps/www/package.json](apps/www/package.json)
- [docs/self-host-restricted-network.md](docs/self-host-restricted-network.md)
- [docs/self-host-sandbox-providers.md](docs/self-host-sandbox-providers.md)
- [docs/self-host.md](docs/self-host.md)
- [infra/compose/mirror-startup-doc.smoke.sh](infra/compose/mirror-startup-doc.smoke.sh)
- [package.json](package.json)
- [packages/adapter-kit/package.json](packages/adapter-kit/package.json)
- [packages/adapters/package.json](packages/adapters/package.json)
- [packages/adapters/src/pi-runtime-models.test.ts](packages/adapters/src/pi-runtime-models.test.ts)
- [packages/auth/package.json](packages/auth/package.json)
- [packages/contracts/package.json](packages/contracts/package.json)
- [packages/contracts/src/domain.ts](packages/contracts/src/domain.ts)
- [packages/contracts/src/rpc.ts](packages/contracts/src/rpc.ts)
- [packages/db/prisma/schema.prisma](packages/db/prisma/schema.prisma)
- [packages/db/src/repos.test.ts](packages/db/src/repos.test.ts)
- [packages/db/src/repos.ts](packages/db/src/repos.ts)
- [packages/testkit/src/authorization.test.ts](packages/testkit/src/authorization.test.ts)
- [packages/testkit/src/journeys.test.ts](packages/testkit/src/journeys.test.ts)
- [packages/ui-web/package.json](packages/ui-web/package.json)
- [pnpm-lock.yaml](pnpm-lock.yaml)

</details>



Rakazo is an open-source platform for persistent AI teammates ("bots") equipped with sandboxed computers, spaces, routines, and third-party integrations [README.md:1-16](). Unlike ephemeral chat interfaces, every Rakazo bot maintains a dedicated thread, persistent file storage within an isolated computer sandbox, and autonomous execution capabilities via scheduled routines [README.md:16-23]().

Sources: [README.md:1-23]()

## Core Philosophy

Rakazo is built around data ownership and self-sovereignty: "Your keys, your model, your machine" [README.md:9-10]().
- **Persistence**: Bots retain conversational history, memory, and workspace state across sessions [README.md:16-17]().
- **Multi-Surface**: A unified Hono and oRPC API serves the web application (`apps/web`), the Electron desktop client (`apps/desktop`), and the Expo mobile application (`apps/mobile`) [README.md:31-36]().
- **Isolation**: Untrusted model-generated commands execute within sandboxed environments (`Docker`, `E2B`, `Daytona`, or `Box`) managed via `SandboxProvider` implementations to secure host infrastructure [README.md:23-23]().
- **Extensibility**: Integrates natively with managed tool catalogs (`Composio` and `Pipedream`), Model Context Protocol (MCP) servers, and custom OpenAPI endpoints [README.md:22-23]().

Sources: [README.md:9-36]()

## System Architecture

The ecosystem is organized as a pnpm workspace monorepo containing services, shared core packages, and client frontends [README.md:31-41]().

### Request Execution Flow Architecture
```mermaid
graph TD
    User["UserUI"] -->|"oRPC request"| API["createRouter apps/api/src/router.ts"]
    API -->|"Persist Run"| DB["PrismaSchema packages/db/prisma/schema.prisma"]
    API -->|"Enqueue job"| Worker["GraphileWorker apps/worker"]
    Worker -->|"Execute run"| Executor["createRunExecutor apps/api/src/app.ts"]
    Executor -->|"Pi loop"| Pi["PiAgentRuntime packages/adapters"]
    Pi -->|"Dispatch tool"| Sandbox["SandboxProvider packages/adapter-kit"]
    Sandbox -->|"Docker socket"| Supervisor["infra/sandboxes/supervisor"]
```
Sources: [apps/api/src/router.ts:1-190](), [apps/api/src/app.ts:1-120](), [packages/db/prisma/schema.prisma:1-30]()

### Client-Server & RPC Architecture
```mermaid
graph LR
    subgraph ClientSpace ["Natural Language Client Space"]
        WebUser["BrowserUI"]
        DesktopUser["DesktopWindow"]
        MobileUser["MobileScreen"]
    end
    subgraph CodeSpace ["Code Entity Space"]
        Web["apps/web"]
        Desktop["apps/desktop"]
        Mobile["apps/mobile"]
        API["createApp apps/api/src/app.ts"]
        Router["createRouter apps/api/src/router.ts"]
        Auth["createAuth packages/auth"]
    end
    WebUser --> Web
    DesktopUser --> Desktop
    MobileUser --> Mobile
    Web -->|"appContract rpc"| Router
    Desktop -->|"appContract rpc"| Router
    Mobile -->|"appContract rpc"| Router
    Router --> API
    API --> Auth
```
Sources: [apps/api/src/app.ts:1-100](), [packages/contracts/src/rpc.ts:159-211](), [README.md:18-41]()

## Child Pages & Detailed Documentation

This parent page provides a high-level overview of the Rakazo ecosystem. For deep technical details on specific subsystems, consult the child pages:

- **Getting Started & Self-Hosting**: Covers local development setup, `.env.example` configurations, Docker Compose stacks (`infra/compose/docker-compose.yml`), image installation scripts, migrations, and secret management. For details, see [Getting Started & Self-Hosting](#1.1).
- **Monorepo Structure & Tooling**: Details the pnpm and Turborepo monorepo layout across `apps/` and `packages/`, workspace dependencies, `AGENTS.md` conventions, and GitHub Actions CI workflows. For details, see [Monorepo Structure & Tooling](#1.2).
- **Updater & Release Automation**: Explains the Compose updater sidecar (`infra/updater`), image pinning, server-update RPC contracts, and desktop release pipelines. For details, see [Updater & Release Automation](#1.3).

Sources: [docs/self-host.md:1-50](), [README.md:31-41]()

---

