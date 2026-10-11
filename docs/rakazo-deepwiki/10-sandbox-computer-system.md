# Sandbox & Computer System

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [infra/sandboxes/computer/Dockerfile](infra/sandboxes/computer/Dockerfile)
- [infra/sandboxes/computer/rakazo-browser](infra/sandboxes/computer/rakazo-browser)
- [infra/sandboxes/computer/start.sh](infra/sandboxes/computer/start.sh)
- [infra/sandboxes/supervisor/src/computer-loopback.test.ts](infra/sandboxes/supervisor/src/computer-loopback.test.ts)
- [infra/sandboxes/supervisor/src/computer-spec.test.ts](infra/sandboxes/supervisor/src/computer-spec.test.ts)
- [infra/sandboxes/supervisor/src/computer-spec.ts](infra/sandboxes/supervisor/src/computer-spec.ts)
- [infra/sandboxes/supervisor/src/index.test.ts](infra/sandboxes/supervisor/src/index.test.ts)
- [infra/sandboxes/supervisor/src/index.ts](infra/sandboxes/supervisor/src/index.ts)
- [infra/sandboxes/supervisor/src/supervisor-logic.ts](infra/sandboxes/supervisor/src/supervisor-logic.ts)
- [packages/adapter-kit/src/interfaces.ts](packages/adapter-kit/src/interfaces.ts)
- [packages/adapters/src/child-bots.test.ts](packages/adapters/src/child-bots.test.ts)
- [packages/adapters/src/child-bots.ts](packages/adapters/src/child-bots.ts)
- [packages/adapters/src/computer-lifecycle.test.ts](packages/adapters/src/computer-lifecycle.test.ts)
- [packages/adapters/src/computer-lifecycle.ts](packages/adapters/src/computer-lifecycle.ts)
- [packages/adapters/src/computer-reuse.test.ts](packages/adapters/src/computer-reuse.test.ts)
- [packages/adapters/src/computer-workspace.test.ts](packages/adapters/src/computer-workspace.test.ts)
- [packages/adapters/src/computer-workspace.ts](packages/adapters/src/computer-workspace.ts)
- [packages/adapters/src/docker-sandbox.test.ts](packages/adapters/src/docker-sandbox.test.ts)
- [packages/adapters/src/docker-sandbox.ts](packages/adapters/src/docker-sandbox.ts)
- [packages/adapters/src/host-aware-sandbox.ts](packages/adapters/src/host-aware-sandbox.ts)
- [packages/adapters/src/sandbox-conformance.test.ts](packages/adapters/src/sandbox-conformance.test.ts)

</details>



The Sandbox & Computer System provides isolated execution environments where bots run shell commands, manage files, and operate a graphical Linux desktop. This system abstracts the underlying infrastructure—such as Docker, E2B, Daytona, or the local host—through a unified interface, ensuring that the agent runtime can interact with a "computer" without needing to know its hosting details.

### The Sandbox Abstraction

All sandbox interactions are governed by the `SandboxProvider` interface [packages/adapter-kit/src/interfaces.ts:89-174](), implemented by `DockerSandboxProvider` [packages/adapters/src/docker-sandbox.ts:103-127]() and other providers. This allows Rakazo to swap execution environments based on deployment needs—ranging from local development to secure multi-tenant cloud hosting.

| Component | Responsibility |
| :--- | :--- |
| **Provisioning** | Creating a new instance (container or VM) and mounting the bot's home directory. |
| **Execution** | Running shell commands and streaming `stdout`/`stderr` back to the agent. |
| **Lifecycle** | Managing `pause`, `resume`, and `destroy` operations to save resources. |
| **Screen Access** | Providing a URL for the live NoVNC graphical desktop view. |

The system uses a **Home Store** mechanism to ensure bot persistence. Regardless of the provider, a bot's files are stored in a dedicated directory and mounted into the sandbox during provisioning.

Diagram: Sandbox Provider Architecture
```mermaid
graph TD
  subgraph "Code Entity Space"
    API["apps/api"]
    Worker["apps/worker"]
    DSP["DockerSandboxProvider"]
    E2BSP["E2BSandboxProvider"]
    DSKP["DesktopSandboxProvider"]
    FSP["FakeSandboxProvider"]
  end

  API --> DSP
  API --> E2BSP
  API --> DSKP
  Worker --> DSP
  Worker --> E2BSP
  Worker --> DSKP
  
  DSP -- "HTTP/JSON" --> Supervisor["supervisorApp"]
  Supervisor -- "Docker Socket" --> Containers["rakazo/computer:local"]
  
  E2BSP -- "SDK" --> E2BCloud["@e2b/desktop"]
  
  DSKP -- "Child Process" --> LocalOS["Host OS Shell"]
```
Sources: [packages/adapters/src/docker-sandbox.ts:103-127](), [packages/adapter-kit/src/interfaces.ts:89-174]()

---

## [3.1] Sandbox Supervisor & Docker Provider
The **Docker Provider** is the default for local and single-machine self-hosting. Because the main API process should not have unrestricted access to the Docker socket, Rakazo uses a **Sandbox Supervisor**.

- **Supervisor**: A standalone Hono service (`infra/sandboxes/supervisor`) that owns the Docker socket via `supervisorApp` [infra/sandboxes/supervisor/src/index.ts:131](). It handles container creation, resource limits (memory, CPUs, pids limit), and port mapping [infra/sandboxes/supervisor/src/computer-spec.ts:123-144]().
- **Computer Image**: Bots run inside the `rakazo/computer:local` image, which includes a full X11 desktop environment (`Xvfb`), Chromium, and `xdotool` for automation [infra/sandboxes/supervisor/src/computer-spec.ts:6](), [infra/sandboxes/computer/Dockerfile:20-56]().
- **Networking**: The supervisor detects networks like `rakazo_default` to allow bots to communicate with the API while remaining isolated from the host [infra/sandboxes/supervisor/src/computer-spec.test.ts:118]().

For details, see [Sandbox Supervisor & Docker Provider](#3.1).

Sources: [infra/sandboxes/supervisor/src/index.ts:17-47](), [infra/sandboxes/supervisor/src/computer-spec.ts:123-144]()

---

## [3.2] E2B, Daytona, Box, Desktop & Fake Providers
Rakazo supports several alternative execution environments to suit different security and performance profiles.

- **E2B Provider**: Uses `E2BSandboxProvider` to run bot computers in secure cloud VMs via the `@e2b/desktop` SDK.
- **Daytona & Box Providers**: Alternative cloud infrastructure adapters for managing isolated sandboxes.
- **Desktop Provider**: Also known as "This Mac" mode. It runs commands directly on the host machine's OS as the current user, providing write containment and path handling.
- **Fake Provider**: An in-memory emulator (`FakeSandboxProvider`) used for `verify:fast` tests. It simulates command execution without requiring external runtimes [packages/adapters/src/fake-sandbox.js]().

For details, see [E2B, Daytona, Box, Desktop & Fake Providers](#3.2).

Sources: [packages/adapter-kit/src/interfaces.ts:89-174]()

---

## [3.3] Computer Lifecycle, Leases & Idle Management
Computer instances undergo a carefully orchestrated lifecycle managed by `provisionComputer` and related modules [packages/adapters/src/computer-lifecycle.ts:151]().

- **Execution Leases**: Workflows acquire execution leases to ensure single-writer safety and prevent concurrent conflicting runs on the same bot computer [packages/adapters/src/computer-lifecycle.ts:40]().
- **Takeover & Release**: Users can take control of a session, temporarily pausing automated tasks while retaining state through `revokeScreenControl` [packages/adapters/src/computer-control.ts]().
- **Idle Management**: The system monitors inactivity via workspace checkpointing and automatic container suspension after a configurable idle period [packages/adapters/src/computer-workspace.ts]().
- **Extra Displays & Status API**: Manages multi-screen environments and reports real-time telemetry through status APIs.

For details, see [Computer Lifecycle, Leases & Idle Management](#3.3).

Sources: [packages/adapters/src/computer-lifecycle.ts:151-177]()

---

## [3.4] Computer Screen Proxy & NoVNC
The graphical interface of the bot is delivered via a web-based desktop view using NoVNC and signed screen proxies.

Diagram: Screen Access Flow
```mermaid
sequenceDiagram
  participant User as "Web Browser (apps/web)"
  participant API as "API Server (apps/api)"
  participant Supervisor as "supervisorApp"
  participant Browser as "Chromium (Inside Sandbox)"

  User->>API: GET /rpc/computer.screenUrl
  API-->>User: Returns Signed Capability URL
  User->>User: Renders <iframe> with NoVNC
  User->>Supervisor: WebSocket via Signed Path
  Supervisor->>Browser: Proxy to VNC (Port 5900)
  Browser-->>User: Interactive Desktop Stream
```
Sources: [infra/sandboxes/computer/start.sh:102-121](), [packages/adapters/src/docker-sandbox.ts:103-143]()

- **NoVNC**: A VNC client implemented in JavaScript that runs in the browser, connecting to a `websockify` instance inside the sandbox via `start.sh` [infra/sandboxes/computer/start.sh:102-121]().
- **Screen Proxy**: The API generates short-lived, signed URLs that grant temporary access to a specific bot's screen without exposing raw infrastructure credentials.
- **Interaction**: Input events (clicks, typing) are sent via the RPC layer and translated into commands inside the sandbox using tools like `xdotool` [infra/sandboxes/supervisor/src/computer-spec.ts:48]().

For details, see [Computer Screen Proxy & NoVNC](#3.4).

Sources: [infra/sandboxes/computer/start.sh:102-121](), [packages/adapters/src/docker-sandbox.ts:103-143]()

---

