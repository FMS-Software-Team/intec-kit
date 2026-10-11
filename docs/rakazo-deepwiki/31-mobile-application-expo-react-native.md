# Mobile Application (Expo / React Native)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/app/_layout.tsx](apps/mobile/app/_layout.tsx)
- [apps/mobile/app/index.tsx](apps/mobile/app/index.tsx)
- [apps/mobile/app/thread.tsx](apps/mobile/app/thread.tsx)
- [apps/mobile/components/connector-icon.tsx](apps/mobile/components/connector-icon.tsx)
- [apps/mobile/lib/api.test.ts](apps/mobile/lib/api.test.ts)
- [apps/mobile/lib/api.ts](apps/mobile/lib/api.ts)
- [apps/mobile/lib/integrations-cache.test.ts](apps/mobile/lib/integrations-cache.test.ts)
- [apps/mobile/lib/integrations-cache.ts](apps/mobile/lib/integrations-cache.ts)
- [apps/mobile/lib/integrations-screen.test.tsx](apps/mobile/lib/integrations-screen.test.tsx)
- [apps/mobile/lib/locales/de.ts](apps/mobile/lib/locales/de.ts)
- [apps/mobile/lib/locales/ru.ts](apps/mobile/lib/locales/ru.ts)
- [apps/mobile/lib/locales/zh.ts](apps/mobile/lib/locales/zh.ts)
- [apps/mobile/lib/session.test.ts](apps/mobile/lib/session.test.ts)
- [apps/mobile/lib/session.ts](apps/mobile/lib/session.ts)
- [apps/web/e2e/team-computer.spec.ts](apps/web/e2e/team-computer.spec.ts)
- [apps/web/src/lib/thread-events.test.ts](apps/web/src/lib/thread-events.test.ts)
- [apps/web/src/lib/thread-events.ts](apps/web/src/lib/thread-events.ts)
- [apps/web/src/pages/Shell.tsx](apps/web/src/pages/Shell.tsx)
- [packages/contracts/src/events.ts](packages/contracts/src/events.ts)
- [packages/core/src/index.ts](packages/core/src/index.ts)

</details>



The Rakazo mobile application is built using **Expo** and **React Native**, providing a native interface for interacting with bots, managing threads, and controlling remote computer sessions. It leverages **Expo Router** for file-based navigation and a custom API client designed for the mobile environment's specific networking and security requirements.

As a parent page, this document provides a high-level overview of the mobile architecture. For detailed breakdowns, refer to the child pages:
- **[Mobile Home, Bots & Settings Screens](#7.1)** — Home/index screen and bot list, sign-in and auth routing, bot-settings, models, routine, integrations, account screens, avatar motion, appearance and native styling helpers.
- **[Mobile Thread, Computer & API Client](#7.2)** — `thread.tsx` and `computer.tsx` screens, `lib/api.ts` (`rpc`, `subscribeThread` SSE, auth, space selection/rollback), endpoint configuration with SecureStore, `applyMobileThreadEvent`, Metro/worklets build plugins, release process.

Sources: [apps/mobile/app.json:1-44](), [apps/mobile/package.json:1-18]()

## Navigation & Layout

The application uses a stack-based navigation system defined in [apps/mobile/app/_layout.tsx:1-177](). Before the UI renders, the app initializes by loading the configured API base URL from secure storage [apps/mobile/app/_layout.tsx:130-149]().

The primary navigation stack includes:
*   **`index`**: The Home screen and bot list defined in [apps/mobile/app/index.tsx:86-188]()
*   **`sign-in`**: Authentication flow with custom server support
*   **`thread`**: The active conversation view defined in [apps/mobile/app/thread.tsx:1-183]()
*   **`computer`**: The interactive remote desktop view

### Code-to-System Mapping: Navigation
The following diagram illustrates how file-based routes in `apps/mobile/app/` map to logical screen components.

```mermaid
graph TD
    subgraph "ExpoRouter [apps/mobile/app/]"
        ROOT["_layout.tsx"]
        HOME["index.tsx"]
        SIGNIN["sign-in.tsx"]
        THREAD["thread.tsx"]
        COMP["computer.tsx"]
    end

    ROOT --> HOME
    HOME --> THREAD
    THREAD --> COMP
    HOME -.-> SIGNIN
```
Sources: [apps/mobile/app/_layout.tsx:1-177](), [apps/mobile/app/index.tsx:86-188](), [apps/mobile/app/thread.tsx:1-183]()

## API Client & Authentication

The mobile app interacts with the Rakazo API through a custom networking layer in [apps/mobile/lib/api.ts:1-185](). Unlike the web app which relies on browser-managed cookies, the mobile app uses **Bearer tokens** stored via `expo-secure-store` [apps/mobile/lib/api.ts:42-59](). `SecureStore` is also used to persist the selected API base URL and space ID [apps/mobile/lib/api.ts:61-132]().

For detailed information on RPC routing, SSE subscriptions, space selection, and endpoint configuration, see [Mobile Thread, Computer & API Client](#7.2).

### Code-to-System Mapping: API Architecture
This diagram bridges mobile networking modules to backend communication handlers.

```mermaid
graph LR
    subgraph "MobileClient [apps/mobile/lib/]"
        API["api.ts"]
        SESSION["session.ts"]
        SECURESTORE["expo-secure-store"]
    end

    subgraph "BackendAPI"
        HEALTH["/rpc/health"]
        AUTH["/api/auth/sign-in"]
        SSE["/rpc/threads/subscribe"]
        RPC["/rpc/*"]
    end

    API -- "POST json" --> HEALTH
    API -- "POST bearer" --> SSE
    API -- "POST email/pass" --> AUTH
    API -- "POST bearer" --> RPC
    SESSION -- "getItemAsync/setItemAsync" --> SECURESTORE
    API -- "getItemAsync/setItemAsync" --> SECURESTORE
```
Sources: [apps/mobile/lib/api.ts:1-185](), [apps/mobile/lib/session.ts:1-50]()

## Main Screens Overview

### Home, Bots & Settings
The entry point handles session verification and displays the user's bots and spaces [apps/mobile/app/index.tsx:86-188](). For full details on the bot list, sign-in routing, bot settings, model selectors, routines, integrations, account screens, avatar motion, and appearance helpers, see [Mobile Home, Bots & Settings Screens](#7.1).

### Thread & Computer Views
The conversation view ([apps/mobile/app/thread.tsx:1-183]()) and the remote computer view handle active agent execution, event reduction via `applyMobileThreadEvent`, and secure token persistence [apps/mobile/lib/api.ts:120-135](). For full details, see [Mobile Thread, Computer & API Client](#7.2).

Sources: [apps/mobile/app/index.tsx:86-188](), [apps/mobile/app/thread.tsx:1-183](), [apps/mobile/lib/api.ts:1-185]()

## Native Modules & Build Configuration

The mobile application leverages several Expo modules and React Native libraries for native functionalities. The package manifest lists dependencies like `expo-secure-store` for secure data storage, `expo-notifications` for push notifications, `expo-audio` for audio playback, and `react-native-reanimated` for animations [apps/mobile/package.json:1-59]().

The Expo configuration in `app.json` specifies autolinking for native modules, pointing to the `./modules` directory [apps/mobile/app.json:1-44](). Custom Metro build plugins ensure compatibility with libraries like `react-native-worklets` [apps/mobile/app.json:42-43]().

Sources: [apps/mobile/app.json:1-44](), [apps/mobile/package.json:1-59]()

## Release Process & Screenshots

The mobile app's release process involves generating screenshots for various app states and publishing them. This is automated using Maestro flows defined in `.maestro/` configuration [apps/mobile/package.json:1-18](). These flows simulate user interactions and capture screenshots, which are then published for documentation and review.

| Feature | Implementation | File |
| :--- | :--- | :--- |
| Navigation | Expo Router (Stack) | [apps/mobile/app/_layout.tsx:1-177]() |
| Token Storage | `expo-secure-store` | [apps/mobile/lib/api.ts:42-59]() |
| Real-time | SSE (Manual Stream Reader) | [apps/mobile/lib/api.ts:1-185]() |
| Notifications | `expo-notifications` | [apps/mobile/lib/push.ts:1-22]() |
| Build Plugins | Metro/Worklets | [apps/mobile/app.json:1-44]() |
| Screenshots | Maestro Flows | `apps/mobile/.maestro/` |

Sources: [apps/mobile/app/_layout.tsx:1-177](), [apps/mobile/lib/api.ts:42-59](), [apps/mobile/app.json:1-44](), [apps/mobile/package.json:1-18]()

---

