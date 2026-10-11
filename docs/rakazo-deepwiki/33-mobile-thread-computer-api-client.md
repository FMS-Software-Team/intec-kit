# Mobile Thread, Computer & API Client

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/app/_layout.tsx](apps/mobile/app/_layout.tsx)
- [apps/mobile/app/computer.tsx](apps/mobile/app/computer.tsx)
- [apps/mobile/app/index.tsx](apps/mobile/app/index.tsx)
- [apps/mobile/app/thread.tsx](apps/mobile/app/thread.tsx)
- [apps/mobile/components/ChoiceCard.tsx](apps/mobile/components/ChoiceCard.tsx)
- [apps/mobile/components/ComputerCard.tsx](apps/mobile/components/ComputerCard.tsx)
- [apps/mobile/lib/android-platform-contract.test.ts](apps/mobile/lib/android-platform-contract.test.ts)
- [apps/mobile/lib/api.test.ts](apps/mobile/lib/api.test.ts)
- [apps/mobile/lib/api.ts](apps/mobile/lib/api.ts)
- [apps/mobile/lib/choice-card.test.tsx](apps/mobile/lib/choice-card.test.tsx)
- [apps/mobile/lib/computer-screen.test.tsx](apps/mobile/lib/computer-screen.test.tsx)
- [apps/mobile/lib/endpoint.test.ts](apps/mobile/lib/endpoint.test.ts)
- [apps/mobile/lib/endpoint.ts](apps/mobile/lib/endpoint.ts)
- [apps/mobile/lib/live-notifications-android.test.ts](apps/mobile/lib/live-notifications-android.test.ts)
- [apps/mobile/lib/live-notifications.ts](apps/mobile/lib/live-notifications.ts)
- [apps/mobile/lib/locales/de.ts](apps/mobile/lib/locales/de.ts)
- [apps/mobile/lib/locales/ru.ts](apps/mobile/lib/locales/ru.ts)
- [apps/mobile/lib/locales/zh.ts](apps/mobile/lib/locales/zh.ts)
- [apps/mobile/lib/message-presentation.test.ts](apps/mobile/lib/message-presentation.test.ts)
- [apps/mobile/lib/message-presentation.ts](apps/mobile/lib/message-presentation.ts)
- [apps/web/e2e/mobile-computer-keyboard.spec.ts](apps/web/e2e/mobile-computer-keyboard.spec.ts)
- [apps/web/e2e/team-computer.spec.ts](apps/web/e2e/team-computer.spec.ts)
- [apps/web/src/lib/thread-events.test.ts](apps/web/src/lib/thread-events.test.ts)
- [apps/web/src/lib/thread-events.ts](apps/web/src/lib/thread-events.ts)
- [apps/web/src/pages/Shell.tsx](apps/web/src/pages/Shell.tsx)
- [infra/sandboxes/computer/embed.html](infra/sandboxes/computer/embed.html)
- [infra/sandboxes/computer/mobile-keyboard.d.ts](infra/sandboxes/computer/mobile-keyboard.d.ts)
- [infra/sandboxes/computer/mobile-keyboard.js](infra/sandboxes/computer/mobile-keyboard.js)
- [infra/sandboxes/supervisor/src/mobile-keyboard.test.ts](infra/sandboxes/supervisor/src/mobile-keyboard.test.ts)
- [packages/contracts/src/events.ts](packages/contracts/src/events.ts)
- [packages/core/src/index.ts](packages/core/src/index.ts)
- [vitest.config.ts](vitest.config.ts)

</details>



The mobile application is built using **Expo Router** and provides a native interface for interacting with bots, managing threads, and controlling sandboxed computers. The architecture emphasizes a resilient networking layer that supports custom self-hosted endpoints, persistent authentication via `SecureStore`, real-time state reconciliation for streaming agent events, and robust space selection with rollback handling.

Sources:
* [apps/mobile/app.json:1-90]()
* [apps/mobile/package.json:1-67]()

---

## API Client & Networking Layer

The mobile networking layer is defined in `apps/mobile/lib/api.ts`. It manages the base URL for the API, handles authentication headers, supports robust space selection with rollback safety, and provides wrappers for remote procedure calls (RPC) and Server-Sent Events (SSE) streaming.

### Endpoint Configuration & SecureStore
Rakazo mobile supports dynamic API endpoints, allowing users to connect to the official cloud or a self-hosted instance.
*   **Storage**: The endpoint URL is persisted using `expo-secure-store` under the key `rakazo.api_base` [apps/mobile/lib/api.ts:46-90]().
*   **Normalization**: The `normalizeApiBase` function ensures inputs are trimmed, include a protocol, and are stripped of paths or credentials to maintain a clean origin [apps/mobile/lib/endpoint.ts:17-35]().
*   **Probing**: Before saving a custom server, the app calls `probeApiBase`, which hits the `/rpc/health` endpoint to verify the target is a valid Rakazo server [apps/mobile/lib/endpoint.ts:62-98]().

Sources:
* [apps/mobile/lib/api.ts:46-102]()
* [apps/mobile/lib/endpoint.ts:17-98]()

### Space Selection and Rollback
To maintain data consistency across space switches and deletion fallbacks:
*   **Space Persistence**: Active space selection is stored in `SecureStore` under `rakazo.space_id` [apps/mobile/lib/api.ts:47-115]().
*   **Rollback Protection**: The `SPACE_ROLLBACK_KEY` (`rakazo.space_rollback`) handles scenarios where a space is deleted on the server but local storage fails to update cleanly, allowing graceful recovery on restart [apps/mobile/lib/api.ts:48-97]().
*   **Generation Ownership**: `selectSpace` employs an in-memory generation counter (`spaceSelectionGeneration`) to ensure delayed responses cannot treat a later reselection of the same space ID as its own [apps/mobile/lib/api.ts:56-141]().

Sources:
* [apps/mobile/lib/api.ts:47-141]()

### Authentication Flow
Authentication leverages the `Better Auth` session mechanism shared with the web application.
*   **Sign In**: The `signIn` function sends credentials to `/api/auth/sign-in/email` with a fixed `origin: rakazo://` header to satisfy CORS and session routing [apps/mobile/lib/api.test.ts:67-83]().
*   **Session Persistence**: Tokens are extracted from the authentication response and stored securely via `SecureStore` [apps/mobile/lib/api.test.ts:79-82]().
*   **Auth Headers**: The `authHeaders` function retrieves the token from `SecureStore` and injects it into the `authorization` header for all subsequent authenticated requests [apps/mobile/lib/api.test.ts:146-164]().

Sources:
* [apps/mobile/lib/api.test.ts:67-164]()

### RPC and Streaming
*   **RPC**: The `rpc<T>` function wraps POST requests to `/rpc/{proc}`, handling JSON payload transmission, response size limits (`MAX_MOBILE_RPC_RESPONSE_BYTES`), and error propagation [apps/mobile/lib/api.ts:51-51]() [apps/mobile/lib/api.ts:400-413]().
*   **SSE Subscription**: `subscribeThread` initiates a persistent connection to `/rpc/threads/subscribe`. It utilizes a `ReadableStream` reader and `TextDecoder` to parse incoming chunked event streams into typed `ProductEvent` structures [apps/mobile/lib/api.ts:500-542]().

Sources:
* [apps/mobile/lib/api.ts:51-51]()
* [apps/mobile/lib/api.ts:400-542]()

### Diagram: Mobile Networking & Data Flow

```mermaid
graph TD
    subgraph "MobileClientEntitySpace"
        SS["SecureStore_rakazo_api_base"]
        AC["apiJsRpcAndSubscribeThread"]
        TV["threadTsUI"]
        CV["computerTsUI"]
    end

    subgraph "APIServerSpace"
        RPC["RpcEndpoints"]
        SSE["ThreadsSubscribeSSE"]
        AUTH["AuthEndpoints"]
    end

    TV -- "rpcThreadsGet" --> AC
    AC -- "PostRpcThreadsGet" --> RPC
    TV -- "subscribeThread" --> AC
    AC -- "GetSseThreadsSubscribe" --> SSE
    CV -- "rpcComputerBoot" --> AC
    AC -- "PostRpcComputerBoot" --> RPC
    
    AC -- "loadApiBase" --> SS
    AC -- "authHeaders" --> SS
    
    SSE -- "ProductEvent" --> TV
    TV -- "applyMobileThreadEvent" --> TV
```

Sources:
* [apps/mobile/lib/api.ts:40-413]()
* [apps/mobile/app/computer.tsx:67-68]()

---

## Thread View & Event Reconciliation

The Thread screen (`apps/mobile/app/thread.tsx`) displays conversation history and live agent progress using a dual-synchronization strategy: REST polling for historical consistency and SSE for real-time delta updates.

### State Management
Thread state is encapsulated as a `MobileSnapshot`, which contains the message array, active run status, and associated computer states [apps/mobile/app/thread.tsx:78-79]().

### applyMobileThreadEvent
When a `ProductEvent` arrives via SSE, `applyMobileThreadEvent` reconciles it directly into the mobile snapshot without requiring a full network reload:
*   **thread.progress**: Appends or updates a temporary progress message block associated with the active `runId` [apps/mobile/lib/api.ts:550-563]().
*   **thread.message.created**: Appends newly committed messages to the active transcript stream [apps/mobile/app/thread.tsx:200-200]().
*   **thread.subagent**: Updates the status, task description, and streaming progress of subagent blocks embedded within messages [apps/mobile/lib/api.ts:565-575]().

### Message Rendering
Messages are rendered using `ChatMarkdown` adapted for native platforms, supporting specialized blocks such as `subagent` and `child_bot`:
*   **Subagents**: Displays execution state (running/failed/completed) and live output [apps/mobile/app/thread.tsx:163-199]().
*   **Child Bots**: Renders pressable cards enabling direct navigation to sub-bot threads [apps/mobile/app/thread.tsx:201-218]().

Sources:
* [apps/mobile/app/thread.tsx:1-218]()
* [apps/mobile/lib/api.ts:78-79]()
* [apps/mobile/lib/api.ts:550-575]()

---

## Computer View & Screen Proxy

The Computer screen (`apps/mobile/app/computer.tsx`) provides a remote desktop interface for inspecting and interacting with a bot's sandboxed environment.

### Computer Lifecycle
The mobile client manages container lifecycles via RPC control routines:
1.  **Booting**: Invokes `computer/boot` to initialize or wake the sandbox container [apps/mobile/app/computer.tsx:105-106]().
2.  **Takeover**: Invokes `computer/takeover` to request input control from the bot [apps/mobile/app/computer.tsx:108-108]().
3.  **Heartbeat**: Pings `computer/heartbeat` every `COMPUTER_HEARTBEAT_MS` while running to prevent idle timeout [apps/mobile/app/computer.tsx:138-141]().

### Screen URL Resolution & Host Rewriting
Because mobile devices and emulators often reach the API server through varying local paths (e.g., Android emulator loopback `10.0.2.2`), `embeddableScreenUrl` dynamically rewrites screen proxy URLs to match the active API host [apps/mobile/app/computer.tsx:49-49]() [apps/mobile/lib/computer.test.ts:19-29]().

Sources:
* [apps/mobile/app/computer.tsx:49-141]()
* [apps/mobile/lib/computer.test.ts:19-29]()

---

## Native Modules, Notifications & Build Plugins

The mobile runtime integrates platform-specific capabilities for notifications, background execution, and Expo config compilation:
*   **Live Notifications**: Configured via `configureForegroundNotifications` and managed through `resumeLiveNotifications` [apps/mobile/app/_layout.tsx:37-39]() to maintain SSE synchronization when the app transitions between foreground and background states.
*   **Expo Build Plugins**: Custom configuration plugins in `apps/mobile/app.json` handle native worklet compilation (`react-native-worklets`) and scene lifecycle observers [apps/mobile/app.json:11-44]().

Sources:
* [apps/mobile/app/_layout.tsx:37-49]()
* [apps/mobile/app.json:11-44]()

---

## Component Mapping: Natural Language to Code Entity Space

The following tables and diagrams bridge user-facing mobile capabilities to their underlying codebase implementations.

| Natural Language Concept | Code Symbol / Entity | File Path |
| :--- | :--- | :--- |
| **API Base URL** | `cachedApiBase` | [apps/mobile/lib/api.ts:70]() |
| **RPC Caller** | `rpc<T>` | [apps/mobile/lib/api.ts:400]() |
| **Event Reducer** | `applyMobileThreadEvent` | [apps/mobile/lib/api.ts:544]() |
| **Markdown Renderer** | `ChatMarkdown` | [apps/mobile/app/thread.tsx:3]() |
| **VNC WebView** | `WebView` | [apps/mobile/app/computer.tsx:10]() |
| **Heartbeat Timer** | `COMPUTER_HEARTBEAT_MS` | [apps/mobile/app/computer.tsx:138]() |
| **Space Persistence** | `selectSpace` | [apps/mobile/lib/api.ts:134]() |

Sources:
* [apps/mobile/lib/api.ts:70-400]()
* [apps/mobile/app/thread.tsx:3]()
* [apps/mobile/app/computer.tsx:10]()

### Diagram: Natural Language to Code Entity Bridge 1 (Networking & State)

```mermaid
graph LR
    subgraph "NaturalLanguageSpace1"
        nlEndpoint["CustomServerEndpoint"]
        nlSpace["ActiveSpaceSelection"]
        nlThreadSSE["RealTimeThreadSync"]
    end

    subgraph "CodeEntitySpace1"
        ceLoadBase["loadApiBase"]
        ceSelectSpace["selectSpace"]
        ceSubThread["subscribeThread"]
    end

    nlEndpoint --> ceLoadBase
    nlSpace --> ceSelectSpace
    nlThreadSSE --> ceSubThread
```

Sources:
* [apps/mobile/lib/api.ts:107-175]()
* [apps/mobile/lib/api.ts:500-542]()

### Diagram: Natural Language to Code Entity Bridge 2 (UI & Rendering)

```mermaid
graph LR
    subgraph "NaturalLanguageSpace2"
        nlChatUI["AgentMessageMarkdown"]
        nlComputerVM["ComputerRemoteDesktop"]
        nlForegroundPush["LivePushNotifications"]
    end

    subgraph "CodeEntitySpace2"
        ceChatMarkdown["ChatMarkdown"]
        ceWebView["WebView"]
        ceResumeLive["resumeLiveNotifications"]
    end

    nlChatUI --> ceChatMarkdown
    nlComputerVM --> ceWebView
    nlForegroundPush --> ceResumeLive
```

Sources:
* [apps/mobile/app/thread.tsx:3]()
* [apps/mobile/app/computer.tsx:10]()
* [apps/mobile/lib/live-notifications.ts:1-50]()

---

