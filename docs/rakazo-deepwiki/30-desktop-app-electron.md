# Desktop App (Electron)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [.github/workflows/desktop-macos-screenshot.yml](.github/workflows/desktop-macos-screenshot.yml)
- [.github/workflows/release-desktop.yml](.github/workflows/release-desktop.yml)
- [apps/desktop/assets/README.md](apps/desktop/assets/README.md)
- [apps/desktop/assets/icon-macos.png](apps/desktop/assets/icon-macos.png)
- [apps/desktop/e2e/local-stack.spec.ts](apps/desktop/e2e/local-stack.spec.ts)
- [apps/desktop/e2e/setup.spec.ts](apps/desktop/e2e/setup.spec.ts)
- [apps/desktop/e2e/smoke.spec.ts](apps/desktop/e2e/smoke.spec.ts)
- [apps/desktop/package.json](apps/desktop/package.json)
- [apps/desktop/scripts/copy-static.mjs](apps/desktop/scripts/copy-static.mjs)
- [apps/desktop/src/auto-update.test.ts](apps/desktop/src/auto-update.test.ts)
- [apps/desktop/src/auto-update.ts](apps/desktop/src/auto-update.ts)
- [apps/desktop/src/browser-auth.test.ts](apps/desktop/src/browser-auth.test.ts)
- [apps/desktop/src/browser-auth.ts](apps/desktop/src/browser-auth.ts)
- [apps/desktop/src/local-stack.test.ts](apps/desktop/src/local-stack.test.ts)
- [apps/desktop/src/local-stack.ts](apps/desktop/src/local-stack.ts)
- [apps/desktop/src/main.ts](apps/desktop/src/main.ts)
- [apps/desktop/src/oauth-callback.test.ts](apps/desktop/src/oauth-callback.test.ts)
- [apps/desktop/src/oauth-callback.ts](apps/desktop/src/oauth-callback.ts)
- [apps/desktop/src/package-metadata.test.ts](apps/desktop/src/package-metadata.test.ts)
- [apps/desktop/src/preload.cjs](apps/desktop/src/preload.cjs)
- [apps/desktop/src/preload.test.ts](apps/desktop/src/preload.test.ts)
- [apps/desktop/src/release-workflow.test.ts](apps/desktop/src/release-workflow.test.ts)
- [apps/desktop/src/session-permissions.test.ts](apps/desktop/src/session-permissions.test.ts)
- [apps/desktop/src/session-permissions.ts](apps/desktop/src/session-permissions.ts)
- [apps/desktop/src/setup-config.test.ts](apps/desktop/src/setup-config.test.ts)
- [apps/desktop/src/setup-config.ts](apps/desktop/src/setup-config.ts)
- [apps/desktop/src/setup-preload.cjs](apps/desktop/src/setup-preload.cjs)
- [apps/desktop/src/setup-store.test.ts](apps/desktop/src/setup-store.test.ts)
- [apps/desktop/src/setup-store.ts](apps/desktop/src/setup-store.ts)
- [apps/desktop/src/setup.css](apps/desktop/src/setup.css)
- [apps/desktop/src/setup.html](apps/desktop/src/setup.html)
- [apps/desktop/src/setup.js](apps/desktop/src/setup.js)
- [apps/mobile/assets/adaptive-icon.png](apps/mobile/assets/adaptive-icon.png)
- [apps/mobile/assets/icon-background.png](apps/mobile/assets/icon-background.png)
- [apps/mobile/assets/icon.png](apps/mobile/assets/icon.png)
- [apps/mobile/assets/monochrome-icon.png](apps/mobile/assets/monochrome-icon.png)
- [apps/web/e2e/browser-auth.spec.ts](apps/web/e2e/browser-auth.spec.ts)
- [apps/web/e2e/desktop-update.spec.ts](apps/web/e2e/desktop-update.spec.ts)
- [apps/web/src/components/DesktopUpdates.tsx](apps/web/src/components/DesktopUpdates.tsx)
- [apps/web/src/lib/desktop.test.ts](apps/web/src/lib/desktop.test.ts)
- [apps/web/src/lib/desktop.ts](apps/web/src/lib/desktop.ts)
- [apps/web/src/lib/use-model-oauth-signin.ts](apps/web/src/lib/use-model-oauth-signin.ts)
- [packages/contracts/src/desktop.ts](packages/contracts/src/desktop.ts)

</details>



The desktop application for Rakazo is an Electron-based wrapper (`apps/desktop`) around the core web application (`apps/web`), delivering native OS integrations, custom window controls, safe preload bridges, localized session permissions, and managed Docker Compose runtimes.

Sources:
* [apps/desktop/package.json:1-88]()
* [apps/desktop/src/main.ts:1-70]()

---

## Main Process Architecture

The Electron main process (`apps/desktop/src/main.ts`) initializes application lifecycle hooks, tracks performance metrics, coordinates configuration targets, and manages multiple window types (`mainWindow`, `setupWindow`, `settingsWindow`) `[apps/desktop/src/main.ts:70-98]()`.

### Window Configuration & Chrome
Window creation options are dynamically generated using `browserWindowOptions` (`apps/desktop/src/window-options.ts`) depending on the execution platform `[apps/desktop/src/main.ts:63-68]()`:
* **macOS (`darwin`)**: Utilizes native frameless styling with a `hiddenInset` title bar, allowing native traffic-light buttons while custom UI components accommodate spacing.
* **Windows / Linux**: Employs a frameless window layout (`frame: false`), requiring the renderer application to supply custom titlebar controls and drag regions (`app-drag`, `app-no-drag`) `[apps/web/src/lib/desktop.test.ts:41-79]()`.

### IPC Handlers
The main process exposes native capabilities to the renderer via `ipcMain.handle` bindings `[apps/desktop/src/main.ts:11-17]()`:
* `desktop.platform`: Reports `process.platform` via `apps/desktop/src/preload.cjs` `[apps/desktop/src/preload.test.ts:31-33]()`.
* `desktop.window.close`, `desktop.window.minimize`, `desktop.window.toggleMaximize`, `desktop.window.state`: Manages window geometry and bounds `[apps/desktop/src/preload.test.ts:41-54]()`.

**Natural Language to Code Entity Mapping: Window Control Flow**
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        A["Close Window Action"]
        B["Minimize Window Action"]
    end
    subgraph "CodeEntitySpace"
        C["desktopBridge [apps/web/src/lib/desktop.ts]"]
        D["contextBridge [apps/desktop/src/preload.cjs]"]
        E["ipcMain [apps/desktop/src/main.ts]"]
    end
    A --> C
    B --> C
    C --> D
    D --> E
```
Sources:
* [apps/desktop/src/main.ts:1-144]()
* [apps/desktop/src/preload.cjs:1-20]()
* [apps/desktop/src/preload.test.ts:31-54]()

---

## Preload Bridges & Security Contexts

To prevent security vulnerabilities like `nodeIntegration`, Rakazo isolates renderer contexts through strict preload bridges exposed via `contextBridge.exposeInMainWorld` `[apps/desktop/src/preload.test.ts:12-24]()`.

* **`rakazoDesktop` (`apps/desktop/src/preload.cjs`)**: Exposed to the main application shell, offering window management, update controls, local settings queries, and OAuth callback listeners `[apps/desktop/src/preload.test.ts:26-40]()`.
* **`rakazoSetup` (`apps/desktop/src/setup-preload.cjs`)**: Restricted exclusively to the first-run configuration wizard, granting methods to test connectivity (`test`), save configuration (`save`), and control the local stack (`stack`) `[packages/contracts/src/desktop.ts:134-151]()`. This prevents a connected remote server from arbitrarily re-pointing or re-configuring the local installation `[apps/desktop/src/preload.test.ts:73-83]()`.

**Natural Language to Code Entity Mapping: Bridge Architecture**
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        A["Main App Window"]
        B["First-Run Setup Window"]
    end
    subgraph "CodeEntitySpace"
        C["rakazoDesktop [apps/desktop/src/preload.cjs]"]
        D["rakazoSetup [apps/desktop/src/setup-preload.cjs]"]
    end
    A --> C
    B --> D
```
Sources:
* [apps/desktop/src/preload.cjs:1-15]()
* [apps/desktop/src/setup-preload.cjs:1-15]()
* [apps/desktop/src/preload.test.ts:26-150]()

---

## Setup Wizard, Config & Stores

When launching without a validated local configuration, the app displays the first-run setup wizard managed by `resolveStartupTarget` (`apps/desktop/src/setup-config.ts`) `[apps/desktop/src/setup-config.ts:108-123]()`.

### Configuration Lifecycle
1. **Startup Resolution**: `resolveStartupTarget` checks for an environment variable override (`RAKAZO_WEB_URL`), a saved configuration file (`setup.json`), or defaults to starting the setup window `[apps/desktop/src/setup-config.ts:108-123]()`.
2. **Server Validation**: Input URLs are parsed and normalized via `normalizeServerUrl`, verifying loopback constraints for local modes and HTTPS enforcement for remote endpoints `[apps/desktop/src/setup-config.ts:22-48]()`.
3. **Persistence**: Valid setups are written using `writeSetup` and stored in `setup.json` within user data directories `[apps/desktop/src/setup-store.ts:1-30]()`.

**Setup Wizard Flow**
```mermaid
graph TD
    subgraph "CodeEntitySpace"
        S1["resolveStartupTarget [apps/desktop/src/setup-config.ts]"]
        S2["normalizeServerUrl [apps/desktop/src/setup-config.ts]"]
        S3["writeSetup [apps/desktop/src/setup-store.ts]"]
    end
    Start["App Launch"] --> S1
    S1 -->|Setup Needed| SetupWin["Setup Window"]
    SetupWin -->|Existing URL| S2
    S2 --> S3
    S3 --> AppWin["Main App Window"]
```
Sources:
* [apps/desktop/src/main.ts:61-87]()
* [apps/desktop/src/setup-config.ts:22-123]()
* [apps/desktop/src/setup-store.ts:1-30]()

---

## LocalStackController (Docker Compose Stack)

For users selecting `mode: "new"` during setup, the desktop application directly controls a local Docker Compose stack via `LocalStackController` (`apps/desktop/src/local-stack.ts`) `[apps/desktop/src/local-stack.ts:11-15]()`.

### Key Components
* **`resolveImageTag`**: Pins container images to match the exact app version for packaged releases or uses `edge` for development builds `[apps/desktop/src/local-stack.ts:46-62]()`.
* **`ensureStackEnv`**: Generates cryptographic secrets (Postgres password, Better Auth secret, encryption keys, proxy tokens) inside a private `.env` file with restrictive `0600` permissions `[apps/desktop/src/local-stack.ts:64-131]()`.
* **`ensureStackToken`**: Creates an app-private identity token (`.desktop-stack-token`) passed to the stack via the `x-rakazo-desktop-stack-token` header to authenticate internal desktop requests `[apps/desktop/src/main.ts:75-76]`, `[apps/desktop/src/local-stack.ts:133-173]()`.

**Local Stack Controller Lifecycle**
```mermaid
stateDiagram
    direction LR
    [*] --> Idle
    Idle --> CheckingDocker: "Start"
    CheckingDocker --> DockerMissing: "Docker not found"
    CheckingDocker --> Preparing: "Docker OK"
    Preparing --> Pulling: "Prepared"
    Pulling --> Starting: "Images pulled"
    Starting --> WaitingHealthy: "Services started"
    WaitingHealthy --> Ready: "Health check OK"
    Ready --> [*]
```
Sources:
* [apps/desktop/src/local-stack.ts:1-175]()
* [packages/contracts/src/desktop.ts:104-126]()

---

## Session Partitioning and Permissions

To ensure data separation and security across multiple server origins, the desktop application assigns isolated Electron sessions:
* **`sessionPartitionForServerUrl`**: Computes a SHA-256 hash of the server origin, generating a dedicated partition key (`persist:rakazo-<digest>`) `[apps/desktop/src/setup-config.ts:157-167]()`.
* **`resolveSessionForTarget`**: Inspects legacy storage and cookies, defaulting to `session.defaultSession` when existing storage is present for seamless upgrades, or assigning an isolated partition for fresh connections `[apps/desktop/src/main.ts:169-183]()`.
* **`installSessionPermissions`**: Intercepts `session-created` events to enforce restrictive permission checks on remote web contents `[apps/desktop/src/main.ts:125-126]`, `[apps/desktop/src/session-permissions.ts:1-50]()`.

Sources:
* [apps/desktop/src/main.ts:125-183]()
* [apps/desktop/src/setup-config.ts:157-167]()
* [apps/desktop/src/session-permissions.ts:1-50]()

---

## OAuth Callback and Browser Auth

External authentication flows are delegated securely to the operating system's default browser via `openBrowserAuth` (`apps/desktop/src/browser-auth.ts`) using `shell.openExternal` `[apps/desktop/src/main.ts:26-37]`, `[apps/desktop/src/browser-auth.ts:1-50]()`. 
* **Loopback Redirection**: The local callback listener (`apps/desktop/src/oauth-callback.ts`) catches the authorization code redirected to the local loopback port `[apps/desktop/src/oauth-callback.ts:1-38]()`.
* **Renderer Coordination**: The captured code and state parameters are forwarded through IPC events to renderer webhooks (`useModelOAuthSignIn`) to finalize authentication tokens `[apps/web/src/lib/use-model-oauth-signin.ts:19-192]()`.

Sources:
* [apps/desktop/src/main.ts:26-37]()
* [apps/desktop/src/browser-auth.ts:1-50]()
* [apps/desktop/src/oauth-callback.ts:1-38]()
* [apps/web/src/lib/use-model-oauth-signin.ts:19-192]()

---

## Auto-Update and Release Automation

Desktop updates are handled by `DesktopUpdateController` (`apps/desktop/src/auto-update.ts`), integrating with `electron-updater` to check, download, and install signed binaries `[apps/desktop/src/main.ts:99-114]`, `[apps/desktop/src/auto-update.ts:1-114]()`.

* **Release Workflow**: GitHub Actions (`.github/workflows/release-desktop.yml`) validates semantic release tags against package metadata, builds universal macOS binaries with strict code-signing and notarization, compiles Linux AppImages, and packages Authenticode-signed Windows installers `[.github/workflows/release-desktop.yml:1-102]()`.

Sources:
* [apps/desktop/src/auto-update.ts:1-114]()
* [packages/contracts/src/desktop.ts:6-32]()
* [.github/workflows/release-desktop.yml:1-102]()

---

