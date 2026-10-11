# E2B, Daytona, Box, Desktop & Fake Providers

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [packages/adapters/src/box-errors.test.ts](packages/adapters/src/box-errors.test.ts)
- [packages/adapters/src/box-errors.ts](packages/adapters/src/box-errors.ts)
- [packages/adapters/src/box-sandbox.test.ts](packages/adapters/src/box-sandbox.test.ts)
- [packages/adapters/src/box-sandbox.ts](packages/adapters/src/box-sandbox.ts)
- [packages/adapters/src/computer-idle.test.ts](packages/adapters/src/computer-idle.test.ts)
- [packages/adapters/src/computer-idle.ts](packages/adapters/src/computer-idle.ts)
- [packages/adapters/src/daytona-sandbox.test.ts](packages/adapters/src/daytona-sandbox.test.ts)
- [packages/adapters/src/daytona-sandbox.ts](packages/adapters/src/daytona-sandbox.ts)
- [packages/adapters/src/desktop-sandbox-paths.test.ts](packages/adapters/src/desktop-sandbox-paths.test.ts)
- [packages/adapters/src/desktop-sandbox-paths.ts](packages/adapters/src/desktop-sandbox-paths.ts)
- [packages/adapters/src/desktop-sandbox-win32-path.ts](packages/adapters/src/desktop-sandbox-win32-path.ts)
- [packages/adapters/src/desktop-sandbox-write-containment.test.ts](packages/adapters/src/desktop-sandbox-write-containment.test.ts)
- [packages/adapters/src/desktop-sandbox.ts](packages/adapters/src/desktop-sandbox.ts)
- [packages/adapters/src/e2b-sandbox.test.ts](packages/adapters/src/e2b-sandbox.test.ts)
- [packages/adapters/src/e2b-sandbox.ts](packages/adapters/src/e2b-sandbox.ts)
- [packages/adapters/src/extra-displays.ts](packages/adapters/src/extra-displays.ts)
- [packages/adapters/src/fake-sandbox.ts](packages/adapters/src/fake-sandbox.ts)
- [packages/adapters/src/file-handle-path.test.ts](packages/adapters/src/file-handle-path.test.ts)
- [packages/adapters/src/file-handle-path.ts](packages/adapters/src/file-handle-path.ts)
- [packages/adapters/src/home-races.test.ts](packages/adapters/src/home-races.test.ts)
- [packages/adapters/src/home.test.ts](packages/adapters/src/home.test.ts)
- [packages/adapters/src/home.ts](packages/adapters/src/home.ts)
- [packages/adapters/src/sandbox-faults.test.ts](packages/adapters/src/sandbox-faults.test.ts)
- [packages/testkit/src/providers.canary.test.ts](packages/testkit/src/providers.canary.test.ts)

</details>



## Purpose and Scope

Rakazo supports multiple execution environments beyond standard supervisor-managed Docker containers. By implementing the `SandboxProvider` interface [packages/adapters/src/desktop-sandbox.ts:27-30](), the agent runtime can execute code, stream screens, and manage files across diverse isolation layers—ranging from remote cloud virtual machines (E2B, Daytona, Box) to the user's host machine (`DesktopSandboxProvider`) and testing stubs (`FakeSandboxProvider`). This page details the implementation, security constraints, path handling, and conformance guarantees of these alternative providers.

Sources: [packages/adapters/src/desktop-sandbox.ts:27-30](), [packages/adapters/src/e2b-sandbox.ts:13-16]()

---

## E2B Sandbox Provider

The `E2BSandboxProvider` integrates with the `@e2b/desktop` SDK to provide cloud-isolated remote Linux environments equipped with graphical display streaming [packages/adapters/src/e2b-sandbox.ts:1-16]().

### Key Classes and Functions
- `E2BSandboxProvider`: Implements `SandboxProvider` using an underlying `LinuxDesktop` helper and `E2BSandboxSdk` [packages/adapters/src/e2b-sandbox.ts:69-92]().
- `e2bCreateOptions(botId, apiKey)`: Configures sandbox timeouts, metadata (`rakazo: "computer"`), screen resolution (`[1280, 800]`), and automatic pause behavior [packages/adapters/src/e2b-sandbox.ts:37-45]().
- `isSandboxGoneError(error)`: Detects whether a cached sandbox has expired or been terminated by checking for `SandboxNotFoundError` or specific timeout patterns [packages/adapters/src/e2b-sandbox.ts:55-63]().

### Data Flow: E2B Provisioning & Execution
Title: E2BSandboxProvider Provisioning and Execution Flow
```mermaid
sequenceDiagram
    participant RunExecutor as "RunExecutor"
    participant E2BSandboxProvider as "E2BSandboxProvider"
    participant E2BSandboxSdk as "E2BSandboxSdk"

    RunExecutor->>E2BSandboxProvider: "provision({botId, homePath}, context)"
    alt Reconnecting Existing Ref
        E2BSandboxProvider->>E2BSandboxSdk: "connect(id, options)"
    else Creating New Sandbox
        E2BSandboxProvider->>E2BSandboxSdk: "create(e2bCreateOptions)"
    end
    E2BSandboxSdk-->>E2BSandboxProvider: "Sandbox"
    E2BSandboxProvider-->>RunExecutor: "ComputerRef (kind: \"e2b\")"

    RunExecutor->>E2BSandboxProvider: "execute(computer, request, context)"
    E2BSandboxProvider->>E2BSandboxSdk: "box.commands.run(argv)"
    E2BSandboxSdk-->>E2BSandboxProvider: "CommandResult"
    E2BSandboxProvider-->>RunExecutor: "AsyncIterable<ProcessEvent>"
```
Sources: [packages/adapters/src/e2b-sandbox.ts:108-184](), [packages/adapters/src/e2b-sandbox.ts:69-92]()

---

## Daytona and Box Sandbox Providers

In addition to E2B, Rakazo provides client integrations for cloud sandbox providers like Daytona (`DaytonaSandboxProvider`) and Box (`BoxSandboxProvider`) [packages/adapters/src/daytona-sandbox.ts:40](), [packages/adapters/src/box-sandbox.ts:71]().

### Box Sandbox Provider
The `BoxSandboxProvider` integrates with the `@asciidev/box-sdk` to manage remote execution boxes [packages/adapters/src/box-sandbox.ts:1-26]().
- **Provisioning**: Creates boxes with `noEnv: true` and environment variables `RAKAZO_BOT_ID` and `RAKAZO_SANDBOX` [packages/adapters/src/box-sandbox.test.ts:32-41](). Resumes archived boxes when `providerRef` is supplied [packages/adapters/src/box-sandbox.test.ts:89-108]().
- **Artifact Downloads**: Handles binary files exceeding JSON payload limits via direct artifact endpoints [packages/adapters/src/box-sandbox.test.ts:125-158]().
- **LinuxDesktop Integration**: Shares the `LinuxDesktop` helper class to manage VNC screen streaming and workspace preparation under `/home/user/rakazo-home` [packages/adapters/src/box-sandbox.ts:35-113]().

### Daytona Sandbox Provider
The `DaytonaSandboxProvider` integrates with `@daytona/sdk` to provide cloud development environments with persistent homes, multi-screen VNC capabilities, and snapshot support [packages/adapters/src/daytona-sandbox.ts:40-120]().

Sources: [packages/adapters/src/box-sandbox.ts:1-122](), [packages/adapters/src/box-sandbox.test.ts:20-105](), [packages/adapters/src/daytona-sandbox.ts:40-120]()

---

## Desktop Sandbox Provider ("This Mac") & Write Containment

The `DesktopSandboxProvider` runs agent commands directly on the host operating system, mapping a bot's home to a local directory under `data/desktop-computers/{botId}` [packages/adapters/src/desktop-sandbox.ts:62-117]().

### Security, Path Handling and Write Containment
Because the desktop provider executes commands and file writes directly on the host user's machine, it enforces strict path safety:
- **Root Validation**: `execute` checks that the working directory resolves within allowed host roots using `isAllowedDesktopPath` [packages/adapters/src/desktop-sandbox.ts:38](), [packages/adapters/src/desktop-sandbox.ts:132-137]().
- **Write Containment**: `writeFile` guards against symlink attacks and directory escapes. On Windows hosts, it utilizes native NT APIs (`NtCreateFile`, `GetFinalPathNameByHandleW`) via `desktop-sandbox-win32-path.ts` to ensure that opened file handles stay anchored within the workspace, preventing race conditions where paths are swapped with symlinks after initial inspection [packages/adapters/src/desktop-sandbox.ts:38-47](), [packages/adapters/src/desktop-sandbox-win32-path.ts:61-141]().

### Data Flow: Desktop Sandbox File Operations & Code Mapping
Title: DesktopSandboxProvider Write Containment & Path Resolution Flow
```mermaid
sequenceDiagram
    participant DesktopSandboxProvider as "DesktopSandboxProvider"
    participant localWorkspaceTarget as "localWorkspaceTarget"
    participant win32NtRelative as "win32NtRelativeAvailable"
    participant NodeFs as "node:fs/promises"

    DesktopSandboxProvider->>localWorkspaceTarget: "resolve target path"
    alt Windows Platform with NT APIs
        DesktopSandboxProvider->>win32NtRelative: "win32NtRelativeAvailable()"
        win32NtRelative-->>DesktopSandboxProvider: "ContainedHandle (Win32FileHandle)"
    else POSIX Platform
        DesktopSandboxProvider->>NodeFs: "open(target, constants.O_NOFOLLOW)"
        NodeFs-->>DesktopSandboxProvider: "ContainedHandle (FileHandle)"
    end
    DesktopSandboxProvider->>NodeFs: "writeFile(handle, content)"
    NodeFs-->>DesktopSandboxProvider: "persist bytes securely inside home"
```
Sources: [packages/adapters/src/desktop-sandbox.ts:213-222](), [packages/adapters/src/desktop-sandbox-win32-path.ts:61-197]()

---

## Fake Providers & Sandbox Conformance Suite

To ensure all sandbox implementations adhere to a uniform contract, Rakazo maintains test suites and mock implementations like `FakeSandboxProvider` [packages/adapters/src/fake-sandbox.ts]() to verify sandbox behavior across operations.

### Conformance Suite Guarantees
The conformance suite tests sandbox providers against identical assertions, verifying:
- Graphical command execution (`execute`) [packages/adapters/src/desktop-sandbox.ts:121-147]().
- File creation, listing, reading, and binary safety (`writeFile`, `readFile`, `listFiles`) [packages/adapters/src/desktop-sandbox.ts:185-222]().
- Timeout handling and process termination for runaway tasks.

Sources: [packages/adapters/src/desktop-sandbox.ts:121-222]()

---

