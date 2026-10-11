# Web Application (React)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/app/_layout.tsx](apps/mobile/app/_layout.tsx)
- [apps/mobile/app/index.tsx](apps/mobile/app/index.tsx)
- [apps/mobile/app/thread.tsx](apps/mobile/app/thread.tsx)
- [apps/mobile/lib/api.test.ts](apps/mobile/lib/api.test.ts)
- [apps/mobile/lib/api.ts](apps/mobile/lib/api.ts)
- [apps/mobile/lib/locales/de.ts](apps/mobile/lib/locales/de.ts)
- [apps/mobile/lib/locales/ru.ts](apps/mobile/lib/locales/ru.ts)
- [apps/mobile/lib/locales/zh.ts](apps/mobile/lib/locales/zh.ts)
- [apps/web/e2e/team-computer.spec.ts](apps/web/e2e/team-computer.spec.ts)
- [apps/web/src/App.tsx](apps/web/src/App.tsx)
- [apps/web/src/lib/session-gate.test.ts](apps/web/src/lib/session-gate.test.ts)
- [apps/web/src/lib/session-gate.ts](apps/web/src/lib/session-gate.ts)
- [apps/web/src/lib/thread-events.test.ts](apps/web/src/lib/thread-events.test.ts)
- [apps/web/src/lib/thread-events.ts](apps/web/src/lib/thread-events.ts)
- [apps/web/src/pages/Shell.tsx](apps/web/src/pages/Shell.tsx)
- [packages/contracts/src/events.ts](packages/contracts/src/events.ts)
- [packages/core/src/index.ts](packages/core/src/index.ts)

</details>



The purpose of this page is to provide a high-level overview of the Rakazo web application (`apps/web`), which is built with **React 19** and **Vite**. It serves as the primary browser-based interface for managing autonomous agents (bots), interacting via threads, and observing sandboxed computer workspaces.

As a parent page, this document outlines the core architecture, routing, session management, and shared components. For detailed technical explorations, please refer to the dedicated child pages.

Sources: [apps/web/src/App.tsx:1-5](), [apps/web/src/pages/Shell.tsx:1-80]()

## Core Architecture & Data Flow

The frontend communicates with the backend via type-safe oRPC bindings and manages authentication states using Better Auth (`authClient`). Real-time synchronization of thread updates and computer statuses relies on Server-Sent Events (SSE) or polling mechanisms managed in core utilities.

```mermaid
graph TD
    subgraph "Browser / Web App"
        A["ShellPage apps/web/src/pages/Shell.tsx"] --> B["oRPC Client rpc"]
        A --> C["TanStack Query"]
        D["authClient apps/web/src/lib/auth.ts"] --> E["Better Auth Session"]
    end

    subgraph "API Server"
        F["Hono Router"]
        G["oRPC Procedures"]
        H["Better Auth Server"]
    end

    B -- "Typed RPC Calls" --> G
    C -- "Cache Management" --> B
    D -- "Session Queries" --> H
    G -- "DB/Worker/Sandbox" --> I["System Logic"]
```
Sources: [apps/web/src/pages/Shell.tsx:173](), [apps/web/src/lib/auth.ts](), [apps/web/src/App.tsx:42]()

### Tech Stack
* **Framework:** React 19
* **Build Tool:** Vite
* **Routing:** React Router (`react-router-dom`)
* **State & Data:** TanStack Query + oRPC client
* **Styling & Components:** Tailwind CSS, `@rakazo/ui-web`, and `@rakazo/chat-ui/web`

Sources: [apps/web/src/App.tsx:33-36](), [apps/web/src/pages/Shell.tsx:4-87]()

---

## Routing & Session Gate

Application routing is initialized in `apps/web/src/App.tsx`, handling unauthenticated welcome screens, onboarding paths, authentication overlays, and the main application shell.

```mermaid
graph TD
    subgraph "Session Gate Logic"
        A["SessionApp apps/web/src/App.tsx"] --> B["sessionGate apps/web/src/lib/session-gate.ts"]
        B --> C{"Gate State?"}
        C -- "authenticated" --> D["Protected Routes Routes"]
        C -- "loading" --> E["Loading Spinner"]
        C -- "unreachable" --> F["SessionUnavailable with Retry Backoff"]
        C -- "anonymous" --> G["Redirect to /sign-in"]
    end
```
Sources: [apps/web/src/App.tsx:33-123](), [apps/web/src/lib/session-gate.ts:1-47]()

Sources: [apps/web/src/App.tsx:33-123](), [apps/web/src/lib/session-gate.ts:1-47]()

---

## Key Sub-Topics & Child Pages

The web application's functionality is partitioned into specialized modules, detailed in the following child pages:

* **[Shell Page & Real-Time Thread UI](#6.1)** — Covers `ShellPage`: sidebar management, spaces, bot picker/panel, thread subscriptions, message block rendering, the rich composer with mentions and slash skills, the interactive computer panel, hover actions, and the live activity list.
* **[Onboarding, Auth & Spaces UI](#6.2)** — Covers welcome and authentication pages, auth lifecycles, session gates, onboarding flows, model selection, spaces, group panels, and bot CRUD/organization workflows.
* **[Settings Overlays & Ask/Approval Cards](#6.3)** — Covers settings overlays (`AccountSettingsOverlay`, `ModelSettingsOverlay`, memory settings, `ApprovalRulesSettings`), software update sections, interactive cards (`AskCard`, choice cards, secret cards), and subscription gates.
* **[Internationalization (Lingui) & Locale Catalogs](#6.4)** — Covers web internationalization (`lingui.config.ts`), i18n activation, UI-locale detection and RTL layout support, `.po` catalogs, script translations, and mobile/www locale integration.
* **[Desktop App (Electron)](#6.5)** — Covers `apps/desktop`: main Electron process, setup wizards, local stores, the `LocalStackController` Docker stack, preload bridges, session permissions, OAuth callbacks, and auto-update mechanisms.

Sources: [packages/core/src/index.ts]()

---

## Child Pages

- [Shell Page & Real-Time Thread UI](#6.1)
- [Onboarding, Auth & Spaces UI](#6.2)
- [Settings Overlays & Ask/Approval Cards](#6.3)
- [Internationalization (Lingui) & Locale Catalogs](#6.4)
- [Desktop App (Electron)](#6.5)

---

