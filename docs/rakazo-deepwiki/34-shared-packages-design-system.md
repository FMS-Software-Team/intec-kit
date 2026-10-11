# Shared Packages & Design System

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/lib/message-caption.test.tsx](apps/mobile/lib/message-caption.test.tsx)
- [apps/web/e2e/markdown-images.spec.ts](apps/web/e2e/markdown-images.spec.ts)
- [apps/web/e2e/ui-appearance.spec.ts](apps/web/e2e/ui-appearance.spec.ts)
- [apps/web/src/lib/chat-markdown.test.tsx](apps/web/src/lib/chat-markdown.test.tsx)
- [packages/adapter-kit/src/types.ts](packages/adapter-kit/src/types.ts)
- [packages/adapters/src/builtin-tools.ts](packages/adapters/src/builtin-tools.ts)
- [packages/adapters/src/executor.test.ts](packages/adapters/src/executor.test.ts)
- [packages/adapters/src/executor.ts](packages/adapters/src/executor.ts)
- [packages/adapters/src/index.ts](packages/adapters/src/index.ts)
- [packages/adapters/src/pi-runtime-tool-dispatch.test.ts](packages/adapters/src/pi-runtime-tool-dispatch.test.ts)
- [packages/adapters/src/pi-runtime.ts](packages/adapters/src/pi-runtime.ts)
- [packages/adapters/src/scripted-runtime.test.ts](packages/adapters/src/scripted-runtime.test.ts)
- [packages/adapters/src/scripted-runtime.ts](packages/adapters/src/scripted-runtime.ts)
- [packages/adapters/src/tool-text.ts](packages/adapters/src/tool-text.ts)
- [packages/chat-ui/src/icons.tsx](packages/chat-ui/src/icons.tsx)
- [packages/chat-ui/src/linkify-it.d.ts](packages/chat-ui/src/linkify-it.d.ts)
- [packages/chat-ui/src/markdown.linkified.test.tsx](packages/chat-ui/src/markdown.linkified.test.tsx)
- [packages/chat-ui/src/markdown.native.test.tsx](packages/chat-ui/src/markdown.native.test.tsx)
- [packages/chat-ui/src/markdown.native.tsx](packages/chat-ui/src/markdown.native.tsx)
- [packages/chat-ui/src/markdown.test.ts](packages/chat-ui/src/markdown.test.ts)
- [packages/chat-ui/src/markdown.ts](packages/chat-ui/src/markdown.ts)
- [packages/chat-ui/src/markdown.web.css](packages/chat-ui/src/markdown.web.css)
- [packages/chat-ui/src/markdown.web.test.tsx](packages/chat-ui/src/markdown.web.test.tsx)
- [packages/chat-ui/src/markdown.web.tsx](packages/chat-ui/src/markdown.web.tsx)
- [packages/chat-ui/src/native-test-stubs.tsx](packages/chat-ui/src/native-test-stubs.tsx)

</details>



The Rakazo codebase utilizes a modular architecture where core logic, domain interfaces, and UI components are isolated into shared packages within the `packages/` directory [packages/adapters/src/index.ts:1-136](). This structure ensures consistency across the web, desktop, and mobile applications while providing a clean separation between the infrastructure-agnostic agent logic and platform-specific implementations.

## Package Architecture Overview

The following diagram illustrates the relationship between the shared packages and the consumer applications.

### Shared Package Dependency Graph
```mermaid
graph TD
    subgraph "Applications"
        WEB["apps/web"]
        MOBILE["apps/mobile"]
        DESKTOP["apps/desktop"]
        API["apps/api"]
        WORKER["apps/worker"]
    end

    subgraph "Shared Logic & Infrastructure"
        ADAPTER_KIT["@rakazo/adapter-kit"]
        CONTRACTS["@rakazo/contracts"]
        CORE["@rakazo/core"]
        AUTH["@rakazo/auth"]
        DB["@rakazo/db"]
        MEMORY["@rakazo/memory"]
        LOGGING["@rakazo/logging"]
        ADAPTERS["@rakazo/adapters"]
    end

    subgraph "Design System & UI"
        CHAT_UI["@rakazo/chat-ui"]
        UI_WEB["@rakazo/ui-web"]
        UI_TOKENS["@rakazo/ui-tokens"]
    end

    API --> ADAPTER_KIT
    API --> CORE
    API --> AUTH
    API --> DB
    API --> CONTRACTS
    API --> LOGGING

    WORKER --> ADAPTER_KIT
    WORKER --> CORE
    WORKER --> DB
    WORKER --> LOGGING
    WORKER --> ADAPTERS

    ADAPTERS --> ADAPTER_KIT
    ADAPTERS --> CORE
    ADAPTERS --> DB
    ADAPTERS --> LOGGING
    ADAPTERS --> CONTRACTS

    WEB --> CHAT_UI
    WEB --> UI_WEB
    WEB --> UI_TOKENS
    WEB --> CONTRACTS
    WEB --> AUTH

    MOBILE --> CHAT_UI
    MOBILE --> UI_TOKENS
    MOBILE --> CONTRACTS
    MOBILE --> AUTH

    DESKTOP --> WEB
    DESKTOP --> AUTH

    CHAT_UI --> UI_TOKENS
    UI_WEB --> UI_TOKENS
    ADAPTER_KIT --> CONTRACTS
    CORE --> CONTRACTS
    AUTH --> CONTRACTS
    MEMORY --> CONTRACTS
    MEMORY --> ADAPTER_KIT
```
Sources: [packages/adapter-kit/src/types.ts:1-38](), [packages/adapters/src/executor.ts:1-37]()

---

## 8.1 Adapter Kit, Contracts & Core Utilities
The `@rakazo/adapter-kit`, `@rakazo/contracts`, and `@rakazo/core` packages define the foundational interfaces, data structures, and common utilities used throughout the Rakazo ecosystem.

*   **`@rakazo/adapter-kit`**: This package provides a set of TypeScript interfaces that define how different components of the Rakazo system interact with external services or internal implementations [packages/adapter-kit/src/types.ts:7-38](). Key interfaces include `SandboxProvider` for computer execution, `ConnectorProvider` for tool integrations, and `AgentRuntime` for managing agent loops [packages/adapter-kit/src/types.ts:1-29](). These interfaces ensure that the core logic remains decoupled from specific implementations.
*   **`@rakazo/contracts`**: This package holds shared RPC definitions, domain types, event structures, and desktop-specific contracts [packages/adapters/src/executor.ts:38-53](). It acts as the single source of truth for data exchange between the API, clients, and background workers, ensuring type safety and consistency across the monorepo.
*   **`@rakazo/core`**: This package contains essential helper functions and utilities that are broadly applicable across the codebase [packages/adapters/src/executor.ts:54-94](). Examples include cron utilities for scheduling, event routing, run state management, and secret guards.

For details, see [Adapter Kit, Contracts & Core Utilities](#8.1).

Sources: [packages/adapter-kit/src/types.ts:1-38](), [packages/adapters/src/executor.ts:38-94]()

---

## 8.2 UI Packages: chat-ui, ui-web & ui-tokens
Rakazo's user interface is built upon a set of shared UI packages, ensuring a consistent look and feel across web, desktop, and mobile platforms.

*   **`@rakazo/chat-ui`**: This package is responsible for rendering chat messages and agent interactions [packages/chat-ui/src/markdown.native.tsx:1-50](). It handles markdown rendering for both web and native environments, ensuring a consistent display of rich text, tables, and media. It also incorporates link safety mechanisms to prevent malicious redirects from agent-generated content [packages/chat-ui/src/markdown.native.tsx:34-50](), [packages/chat-ui/src/markdown.web.tsx:103-153]().
*   **`@rakazo/ui-web`**: This package provides a collection of reusable UI components and styles specifically for web applications, leveraging accessible component primitives [packages/chat-ui/src/markdown.web.tsx:10-18]().
*   **`@rakazo/ui-tokens`**: This is the foundational package for the Rakazo design system [packages/chat-ui/src/markdown.native.tsx:1-3](). It defines theme tokens, such as `ColorTokens` and `ResolvedAppearance`, and manages appearance preferences across platforms.

For details, see [UI Packages: chat-ui, ui-web & ui-tokens](#8.2).

Sources: [packages/chat-ui/src/markdown.native.tsx:1-50](), [packages/chat-ui/src/markdown.web.tsx:1-39]()

---

## 8.3 Authentication, Secrets & Logging
These packages handle critical cross-cutting concerns related to security, identity, and observability.

*   **`@rakazo/auth`**: This package centralizes authentication logic, implementing identity trust models, Better Auth integration, and session management policies.
*   **Secrets Management**: The system employs an encrypted secret store and manages run-time secrets, ensuring sensitive information is protected and only accessible when necessary [packages/adapters/src/executor.ts:178-189]().
*   **`@rakazo/logging`**: This package provides structured logging capabilities across the entire codebase [packages/adapters/src/executor.ts:123-123](). It includes features for log redaction to prevent sensitive tokens and credentials from being exposed in operational logs.

For details, see [Authentication, Secrets & Logging](#8.3).

Sources: [packages/adapters/src/executor.ts:123-123](), [packages/adapters/src/executor.ts:178-189]()

---

