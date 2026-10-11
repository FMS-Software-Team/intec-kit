# Computer Screen Proxy & NoVNC

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/screen-proxy.test.ts](apps/api/src/screen-proxy.test.ts)
- [apps/api/src/screen-proxy.ts](apps/api/src/screen-proxy.ts)
- [apps/mobile/app/computer.tsx](apps/mobile/app/computer.tsx)
- [apps/mobile/lib/computer-refresh.test.ts](apps/mobile/lib/computer-refresh.test.ts)
- [apps/mobile/lib/computer-refresh.ts](apps/mobile/lib/computer-refresh.ts)
- [apps/mobile/lib/computer-screen.test.tsx](apps/mobile/lib/computer-screen.test.tsx)
- [apps/mobile/lib/computer.test.ts](apps/mobile/lib/computer.test.ts)
- [apps/mobile/lib/computer.ts](apps/mobile/lib/computer.ts)
- [apps/web/e2e/mobile-computer-keyboard.spec.ts](apps/web/e2e/mobile-computer-keyboard.spec.ts)
- [apps/web/e2e/screen-proxy-isolation.spec.ts](apps/web/e2e/screen-proxy-isolation.spec.ts)
- [apps/web/src/screen-proxy.test.ts](apps/web/src/screen-proxy.test.ts)
- [apps/web/src/screen-proxy.ts](apps/web/src/screen-proxy.ts)
- [apps/web/vite.config.ts](apps/web/vite.config.ts)
- [docs/computer-runtime.md](docs/computer-runtime.md)
- [infra/sandboxes/computer/clipboard-bridge.d.ts](infra/sandboxes/computer/clipboard-bridge.d.ts)
- [infra/sandboxes/computer/clipboard-bridge.js](infra/sandboxes/computer/clipboard-bridge.js)
- [infra/sandboxes/computer/embed.html](infra/sandboxes/computer/embed.html)
- [infra/sandboxes/computer/fluxbox.menu](infra/sandboxes/computer/fluxbox.menu)
- [infra/sandboxes/computer/mobile-keyboard.d.ts](infra/sandboxes/computer/mobile-keyboard.d.ts)
- [infra/sandboxes/computer/mobile-keyboard.js](infra/sandboxes/computer/mobile-keyboard.js)
- [infra/sandboxes/computer/test_team_desktops.py](infra/sandboxes/computer/test_team_desktops.py)
- [infra/sandboxes/supervisor/src/clipboard-bridge.test.ts](infra/sandboxes/supervisor/src/clipboard-bridge.test.ts)
- [infra/sandboxes/supervisor/src/mobile-keyboard.test.ts](infra/sandboxes/supervisor/src/mobile-keyboard.test.ts)
- [infra/sandboxes/supervisor/src/team-desktops.docker.test.ts](infra/sandboxes/supervisor/src/team-desktops.docker.test.ts)
- [packages/adapters/src/computer-support.ts](packages/adapters/src/computer-support.ts)
- [packages/adapters/src/computer-tools.test.ts](packages/adapters/src/computer-tools.test.ts)
- [packages/adapters/src/computer-tools.ts](packages/adapters/src/computer-tools.ts)
- [packages/adapters/src/linux-desktop.ts](packages/adapters/src/linux-desktop.ts)
- [packages/core/package.json](packages/core/package.json)
- [packages/core/src/node/desktop-runtime.test.ts](packages/core/src/node/desktop-runtime.test.ts)
- [packages/core/src/node/desktop-runtime.ts](packages/core/src/node/desktop-runtime.ts)
- [packages/core/src/node/screen-capability.test.ts](packages/core/src/node/screen-capability.test.ts)
- [packages/core/src/node/screen-capability.ts](packages/core/src/node/screen-capability.ts)

</details>



The live desktop view in Rakazo is delivered through a secure proxy mechanism that bridges isolated sandbox environments and user browsers or mobile clients. The architecture uses **noVNC** for VNC-over-WebSockets combined with a cryptographic capability-based signing mechanism (`sealScreenCapability` / `openScreenCapability`) handled in `packages/core/src/node/screen-capability.ts` [packages/core/src/node/screen-capability.ts:42-138](), verified by the API server in `apps/api/src/screen-proxy.ts` [apps/api/src/screen-proxy.ts:27-75](), and terminated at the web frontend proxy in `apps/web/vite.config.ts` [apps/web/vite.config.ts:62-187]() or mobile clients (`apps/mobile/app/computer.tsx` [apps/mobile/app/computer.tsx:1-171](), `apps/mobile/lib/computer.ts` [apps/mobile/lib/computer.ts:1-181]()).

## Architecture & Data Flow

The live desktop delivery pipeline involves four primary modules: the **Sandbox Supervisor**, the **API Server**, the **Web Frontend Proxy** (`apps/web`), and the **Mobile Client** (`apps/mobile`).

### Screen Delivery Sequence
```mermaid
sequenceDiagram
    participant WebBrowser as "Browser"
    participant attachNovncProxy as "attachNovncProxy"
    participant mountScreenTarget as "mountScreenTarget"
    participant openScreenCapability as "openScreenCapability"
    participant DockerSandboxProvider as "DockerSandboxProvider"

    WebBrowser->>mountScreenTarget: "RPC computer/screenUrl"
    mountScreenTarget->>DockerSandboxProvider: "GET /computers/:id/screen"
    DockerSandboxProvider-->>mountScreenTarget: "internal URL (http://127.0.0.1:49152/embed.html)"
    mountScreenTarget->>openScreenCapability: "sealScreenCapability()"
    openScreenCapability-->>mountScreenTarget: "Signed URL (/novnc/session/...)"
    mountScreenTarget-->>WebBrowser: "Return screenUrl"
    
    WebBrowser->>attachNovncProxy: "GET /novnc/session/..."
    attachNovncProxy->>mountScreenTarget: "POST /api/internal/screen-target"
    mountScreenTarget->>openScreenCapability: "openScreenCapability()"
    openScreenCapability-->>attachNovncProxy: "ScreenProxyTarget metadata"
    attachNovncProxy-->>WebBrowser: "Valid Target JSON"
    attachNovncProxy->>DockerSandboxProvider: "Proxy HTTP / WS to container"
    DockerSandboxProvider-->>WebBrowser: "VNC Stream / noVNC Assets"
```
Sources: `packages/core/src/node/screen-capability.ts` [packages/core/src/node/screen-capability.ts:42-138](), `apps/api/src/screen-proxy.ts` [apps/api/src/screen-proxy.ts:27-75](), `apps/web/src/screen-proxy.ts` [apps/web/src/screen-proxy.ts:18-38](), `apps/web/vite.config.ts` [apps/web/vite.config.ts:62-187]()

## Cryptographic Screen Capabilities & Isolation Tests

Screen URLs are protected using authenticated encryption (`aes-256-gcm`) via `sealScreenCapability` [packages/core/src/node/screen-capability.ts:42-77]() and validated via `openScreenCapability` [packages/core/src/node/screen-capability.ts:79-138]().

- **Policy Binding**: Encodes `view` or `control` policies and expiration timestamps (`SCREEN_PROXY_TTL_MS`, defaulting to 60 minutes) into the Additional Authenticated Data (AAD) [packages/core/src/node/screen-capability.ts:3](), [packages/core/src/node/screen-capability.ts:52-58]().
- **Scope Verification**: Binds tokens to specific `botId`, `computerId`, generation numbers (`botGeneration`, `computerGeneration`), and active `controlLeaseId` [packages/core/src/node/screen-capability.ts:7-13](), [packages/core/src/node/screen-capability.ts:104-113]().
- **Path Rewriting**: Automatically adjusts `noVNC` socket targets so clients access proxies securely without exposing raw provider authentication tokens [packages/core/src/node/screen-capability.ts:66-76]().
- **Isolation Enforcement**: Verified through Playwright E2E suites (`apps/web/e2e/screen-proxy-isolation.spec.ts`) that test response isolation, preventing unauthenticated access or credential leakage across development and preview modes [apps/web/e2e/screen-proxy-isolation.spec.ts:1-155]().

```mermaid
classDiagram
    class ScreenCapabilityScope {
        +string botId
        +string computerId
        +number botGeneration
        +number computerGeneration
        +string controlLeaseId
    }
    class ScreenProxyTarget {
        +protocol protocol
        +string hostname
        +number port
        +string path
        +boolean interactive
    }
    class ScreenCapabilityModule {
        +sealScreenCapability(url, secret, origin, scope, now) string
        +openScreenCapability(path, secret, now) Object
        +isScreenProxyTarget(value) boolean
    }
    class ScreenProxyClient {
        +resolveNovncTarget(url, secret, api) ScreenProxyTarget
        +safeProxyHeaders(headers) Object
        +watchScreenAuthorization(check, revoke) Function
    }

    ScreenCapabilityModule --> ScreenCapabilityScope : "validates scope"
    ScreenCapabilityModule --> ScreenProxyTarget : "resolves target"
    ScreenProxyClient --> ScreenProxyTarget : "requests/queries"
```
Sources: `packages/core/src/node/screen-capability.ts` [packages/core/src/node/screen-capability.ts:7-138](), `apps/web/src/screen-proxy.ts` [apps/web/src/screen-proxy.ts:1-82](), `apps/web/e2e/screen-proxy-isolation.spec.ts` [apps/web/e2e/screen-proxy-isolation.spec.ts:1-155]()

## API Server Screen Target Endpoint

The API server mounts an internal endpoint at `SCREEN_TARGET_ENDPOINT` (`/api/internal/screen-target`) via `mountScreenTarget` [apps/api/src/screen-proxy.ts:27-75]().

- **Secret Validation**: Compares the supplied `authorization` header against the system secret using `timingSafeEqual` to prevent timing attacks [apps/api/src/screen-proxy.ts:30-33]().
- **Database Reconciliation**: Queries Prisma to confirm that the bot and computer are currently in a `running` or `booting` state, match the requested `screenGeneration`, and possess valid control leases if interactive access is requested [apps/api/src/screen-proxy.ts:39-72]().

Sources: `apps/api/src/screen-proxy.ts` [apps/api/src/screen-proxy.ts:27-75]()

## NoVNC Embedding & Web Proxy Middleware

The Vite and production Node servers implement proxy routing for `/novnc/` streams in `apps/web/vite.config.ts` [apps/web/vite.config.ts:62-187]().

- **Target Resolution**: `resolveNovncTarget` calls the internal screen-target API endpoint with a 2-second timeout, failing closed if validation fails [apps/web/src/screen-proxy.ts:18-38]().
- **Continuous Authorization**: `watchScreenAuthorization` polls stream validity every `SCREEN_RECHECK_MS` (1,000ms), immediately destroying upstreams and sockets upon revocation [apps/web/src/screen-proxy.ts:5-7](), [apps/web/src/screen-proxy.ts:57-82]().
- **Header Sanitization**: `safeProxyHeaders` strips sensitive routing cookies, credentials, and HTTP/2 pseudo-headers before forwarding upstream [apps/web/src/screen-proxy.ts:9-15](), [apps/web/src/screen-proxy.ts:44-54]().
- **WebSocket Upgrade**: Handles HTTP `upgrade` handshakes by tunneling binary streams through TLS/net sockets while stripping sensitive handshake headers [apps/web/vite.config.ts:117-186](), [apps/web/src/screen-proxy.ts:11]().

Sources: `apps/web/vite.config.ts` [apps/web/vite.config.ts:62-187](), `apps/web/src/screen-proxy.ts` [apps/web/src/screen-proxy.ts:1-82]()

## Mobile Client Screen Handling & URL Resolution

Mobile apps handle screen capability tokens and streaming differently when running on devices or emulators via `apps/mobile/lib/computer.ts` [apps/mobile/lib/computer.ts:1-181]().

- **Loopback Rewriting**: `embeddableScreenUrl` maps loopback URLs (e.g., `127.0.0.1` or `localhost`) to the active API base hostname so Android emulators and physical devices can reach the screen gateway [apps/mobile/lib/computer.ts:57-70]().
- **Stream Identity & Retention**: `screenStreamKey` normalizes streaming paths to ignore rotating capability tokens, while `retainScreenSource` maintains existing live connections until capability expiration approaches the renewal window (`SCREEN_SOURCE_RENEW_REMAINING_MS`) [apps/mobile/lib/computer.ts:76-139]().
- **Loaded Screen Continuity**: `nextLoadedScreenUrl` ensures active WebView screens do not unnecessarily reload when a background capability token refreshes [apps/mobile/lib/computer.ts:146-155]().

Sources: `apps/mobile/lib/computer.ts` [apps/mobile/lib/computer.ts:1-181](), `apps/mobile/lib/computer.test.ts` [apps/mobile/lib/computer.test.ts:1-147]()

## Mobile Keyboard, Trackpad & Clipboard Bridges

The mobile and touch computer experience (`infra/sandboxes/computer/embed.html` and `infra/sandboxes/computer/mobile-keyboard.js`) provides native-like ergonomics on touch browsers [infra/sandboxes/computer/embed.html:1-121](), [infra/sandboxes/computer/mobile-keyboard.js:1-344]().

- **Touch Browser Detection**: `isTouchBrowser` identifies touch-capable clients using `maxTouchPoints` or `ontouchstart` checks [infra/sandboxes/computer/mobile-keyboard.js:25-27]().
- **Mobile Input Parsing**: `mobileInputChanges` tracks cursor positioning, insertions, and backspace counts from input events to send correct remote keysym sequences [infra/sandboxes/computer/mobile-keyboard.js:4-22]().
- **Relative Trackpad Bridge**: `attachMobileTrackpad` manages relative pointer movement and canvas scaling for touch navigation without breaking edge constraints [infra/sandboxes/computer/mobile-keyboard.js:39-114]().
- **Clipboard Integration**: `attachMobilePaste` and host clipboard bridges allow users to send text payloads securely without relying on keyboard chord shortcuts [infra/sandboxes/computer/embed.html:101-115]().

Sources: `infra/sandboxes/computer/embed.html` [infra/sandboxes/computer/embed.html:1-169](), `infra/sandboxes/computer/mobile-keyboard.js` [infra/sandboxes/computer/mobile-keyboard.js:1-344](), `apps/web/e2e/mobile-computer-keyboard.spec.ts` [apps/web/e2e/mobile-computer-keyboard.spec.ts:1-178]()

---

