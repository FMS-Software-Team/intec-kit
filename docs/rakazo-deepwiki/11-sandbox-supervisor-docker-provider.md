# Sandbox Supervisor & Docker Provider

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [infra/sandboxes/computer/Dockerfile](infra/sandboxes/computer/Dockerfile)
- [infra/sandboxes/computer/control.py](infra/sandboxes/computer/control.py)
- [infra/sandboxes/computer/rakazo-browser](infra/sandboxes/computer/rakazo-browser)
- [infra/sandboxes/computer/rakazo-focus-or-launch](infra/sandboxes/computer/rakazo-focus-or-launch)
- [infra/sandboxes/computer/start.sh](infra/sandboxes/computer/start.sh)
- [infra/sandboxes/computer/test_focus_or_launch.py](infra/sandboxes/computer/test_focus_or_launch.py)
- [infra/sandboxes/supervisor/src/computer-loopback.test.ts](infra/sandboxes/supervisor/src/computer-loopback.test.ts)
- [infra/sandboxes/supervisor/src/computer-spec.test.ts](infra/sandboxes/supervisor/src/computer-spec.test.ts)
- [infra/sandboxes/supervisor/src/computer-spec.ts](infra/sandboxes/supervisor/src/computer-spec.ts)
- [infra/sandboxes/supervisor/src/control-argv.test.ts](infra/sandboxes/supervisor/src/control-argv.test.ts)
- [infra/sandboxes/supervisor/src/focus-or-launch.test.ts](infra/sandboxes/supervisor/src/focus-or-launch.test.ts)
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
- [packages/adapters/src/linux-desktop.focus.test.ts](packages/adapters/src/linux-desktop.focus.test.ts)
- [packages/adapters/src/sandbox-conformance.test.ts](packages/adapters/src/sandbox-conformance.test.ts)

</details>



## Purpose and Scope

This page covers the technical implementation of `infra/sandboxes/supervisor`, the Hono-based service that owns the Docker socket to provision, isolate, and control graphical bot computers. It details resource ceilings, network isolation, screen allocation, the container image (`rakazo/computer`), and the client-side `DockerSandboxProvider` adapter.

Sources: [infra/sandboxes/supervisor/src/index.ts:1-148](), [packages/adapters/src/docker-sandbox.ts:103-127]()

---

## System Architecture & Code-Entity Mapping

The sandbox system bridges high-level agent operations to containerized Linux desktop environments using a dedicated supervisor service and container image.

### Diagram: Natural Language Space to Code Entity Space (Supervisor & Spec)

```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        A["SandboxSupervisorService"]
        B["SocketResolver"]
        C["ResourceCeilings"]
    end

    subgraph "CodeEntitySpace"
        D["supervisorApp<br/>[infra/sandboxes/supervisor/src/index.ts:129-131]()"]
        E["resolveDockerSocketPath<br/>[infra/sandboxes/supervisor/src/index.ts:135-146]()"]
        F["computerResourceLimits<br/>[infra/sandboxes/supervisor/src/computer-spec.ts:123-144]()"]
    end

    A --> D
    B --> E
    C --> F
```
Sources: [infra/sandboxes/supervisor/src/index.ts:129-146](), [infra/sandboxes/supervisor/src/computer-spec.ts:123-144]()

### Diagram: Natural Language Space to Code Entity Space (Provider & Image)

```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        G["DockerProviderClient"]
        H["ComputerImageSpec"]
    end

    subgraph "CodeEntitySpace"
        I["DockerSandboxProvider<br/>[packages/adapters/src/docker-sandbox.ts:103-127]()"]
        J["COMPUTER_IMAGE<br/>[infra/sandboxes/supervisor/src/computer-spec.ts:6-6]()"]
    end

    G --> I
    H --> J
```
Sources: [packages/adapters/src/docker-sandbox.ts:103-127](), [infra/sandboxes/supervisor/src/computer-spec.ts:6-6]()

---

## Sandbox Supervisor & Docker Socket Management

The supervisor runs as a privileged HTTP service (or sidecar) with access to the Docker socket. It exposes an authenticated REST API for container lifecycle operations.

### Key Implementation Details
*   **Docker Connection**: Uses `dockerode` to interact with the Docker daemon, resolving the socket path dynamically via `resolveDockerSocketPath` [infra/sandboxes/supervisor/src/index.ts:94-95](), [infra/sandboxes/supervisor/src/index.ts:135-146]().
*   **Request Body Limits**: Enforces strict size limits using middleware, allocating larger limits specifically for file transfers (`/computers/:id/files`) via `supervisorRequestBodyLimit` [infra/sandboxes/supervisor/src/index.ts:116-120]().
*   **Bearer Token Authentication**: Validates all `/computers/*` routes against a shared supervisor token (`hasValidBearerToken`) [infra/sandboxes/supervisor/src/index.ts:150-161]().

Sources: [infra/sandboxes/supervisor/src/index.ts:94-161]()

---

## Computer Spec, Resource Ceilings & Network Isolation

Every bot computer operates under strict resource controls to protect the host node and sibling containers from runaway resource consumption.

### Resource Ceilings
The function `computerResourceLimits` configures container bounds [infra/sandboxes/supervisor/src/computer-spec.ts:123-144]():
*   **Memory**: Defaults to `2g` (`Memory` and `MemorySwap` are locked together) [infra/sandboxes/supervisor/src/computer-spec.ts:56-140]().
*   **CPU**: NanoCPUs configuration defaulting to `2` CPUs via `parseNanoCpus` [infra/sandboxes/supervisor/src/computer-spec.ts:94-105]().
*   **Processes**: `PidsLimit` set to `2048` via `parsePidsLimit` [infra/sandboxes/supervisor/src/computer-spec.ts:107-114]().

### Network Isolation
The sandbox supports multiple network modes via `resolveScreenNetworkMode` (`published`, `internal`, or `isolated`) [infra/sandboxes/supervisor/src/computer-spec.ts:146-150](). Per-bot isolated networks are named deterministically using `computerNetworkNameFor` [infra/sandboxes/supervisor/src/computer-spec.ts:28]().

Sources: [infra/sandboxes/supervisor/src/computer-spec.ts:28-150]()

---

## Docker Sandbox Provider Client

The `DockerSandboxProvider` implements the `SandboxProvider` contract on the client side (`@rakazo/adapter-kit`), enabling the API server and worker to dispatch execution commands [packages/adapters/src/docker-sandbox.ts:103-127]().

### Methods
*   `provision`: Sends a `POST /computers` request containing the `botId`, `homePath`, and `spaceId` [packages/adapters/src/docker-sandbox.ts:145-180]().
*   `execute`: Dispatches shell command execution requests to `/computers/:id/exec` with a bounded timeout [packages/adapters/src/docker-sandbox.ts:189-196]().
*   `releaseScreen`: Cleans up active screen leases via container screen termination [packages/adapters/src/docker-sandbox.ts:103-127]().

Sources: [packages/adapters/src/docker-sandbox.ts:103-196]()

---

## Computer Image & Startup Lifecycle

The sandbox image (`rakazo/computer:local`) is built from a Debian Bookworm slim base image and provisions a complete graphical environment [infra/sandboxes/computer/Dockerfile:1-140]().

### Container Software Stack
*   **Display & VNC**: `Xvfb` running on `:1` paired with `x11vnc` and `websockify` + `noVNC` [infra/sandboxes/computer/start.sh:1-122]().
*   **Window Manager**: `fluxbox` lightweight window manager [infra/sandboxes/computer/Dockerfile:20-45]().
*   **Browser**: Chromium configured via custom application wrappers (`rakazo-browser`) [infra/sandboxes/computer/Dockerfile:35-45](), [infra/sandboxes/computer/rakazo-browser:1-182]().

### Initialization Flow (`start.sh`)
1. Creates necessary runtime directories and environment bindings [infra/sandboxes/computer/start.sh:1-12]().
2. Launches `Xvfb` on display `:1` and validates readiness using `xdpyinfo` [infra/sandboxes/computer/start.sh:36-53]().
3. Boots `fluxbox` and registers `rakazo-browser` as the default web handler [infra/sandboxes/computer/start.sh:55-100]().
4. Starts `x11vnc` and `websockify` to serve noVNC on port `6080` [infra/sandboxes/computer/start.sh:102-121]().

Sources: [infra/sandboxes/computer/Dockerfile:1-140](), [infra/sandboxes/computer/start.sh:1-125]()

---

## Command Execution & Data Flow

### Diagram: Command Execution Sequence

```mermaid
sequenceDiagram
    participant Agent as "AgentRuntime"
    participant Provider as "DockerSandboxProvider"
    participant Supervisor as "supervisorApp"
    participant Docker as "DockerEngine"
    participant Container as "ComputerContainer"

    Agent->>Provider: "execute(computer, request, ctx)"
    Provider->>Supervisor: "POST /computers/:id/exec"
    Note over Provider,Supervisor: "Auth: Bearer Token + Headers"
    Supervisor->>Docker: "container.exec(Cmd, Env, Cwd)"
    Docker->>Container: "Spawn process"
    Container-->>Docker: "Process Output"
    Docker-->>Supervisor: "Stream data"
    Supervisor-->>Provider: "JSON {stdout, stderr, code}"
    Provider-->>Agent: "Yield ProcessEvent"
```
Sources: [packages/adapters/src/docker-sandbox.ts:189-196](), [infra/sandboxes/supervisor/src/index.ts:150-161]()

---

