# Onboarding, Auth & Spaces UI

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/onboarding.ts](apps/api/src/onboarding.ts)
- [apps/mobile/app/sign-in.tsx](apps/mobile/app/sign-in.tsx)
- [apps/mobile/components/native-action-button.ios.tsx](apps/mobile/components/native-action-button.ios.tsx)
- [apps/mobile/components/native-action-button.tsx](apps/mobile/components/native-action-button.tsx)
- [apps/mobile/lib/native-action-button.test.tsx](apps/mobile/lib/native-action-button.test.tsx)
- [apps/mobile/lib/native-controls.test.ts](apps/mobile/lib/native-controls.test.ts)
- [apps/mobile/lib/native-controls.ts](apps/mobile/lib/native-controls.ts)
- [apps/mobile/lib/sign-in.test.tsx](apps/mobile/lib/sign-in.test.tsx)
- [apps/web/e2e/auth-lifecycle.spec.ts](apps/web/e2e/auth-lifecycle.spec.ts)
- [apps/web/e2e/bot-crud.spec.ts](apps/web/e2e/bot-crud.spec.ts)
- [apps/web/e2e/bot-organization.spec.ts](apps/web/e2e/bot-organization.spec.ts)
- [apps/web/e2e/helpers.ts](apps/web/e2e/helpers.ts)
- [apps/web/e2e/new-bot-ux.spec.ts](apps/web/e2e/new-bot-ux.spec.ts)
- [apps/web/e2e/onboarding-conversation.spec.ts](apps/web/e2e/onboarding-conversation.spec.ts)
- [apps/web/e2e/routine-execution.spec.ts](apps/web/e2e/routine-execution.spec.ts)
- [apps/web/src/lib/bot-profile-patch.test.ts](apps/web/src/lib/bot-profile-patch.test.ts)
- [apps/web/src/lib/bot-profile-patch.ts](apps/web/src/lib/bot-profile-patch.ts)
- [apps/web/src/pages/Auth.test.tsx](apps/web/src/pages/Auth.test.tsx)
- [apps/web/src/pages/Auth.tsx](apps/web/src/pages/Auth.tsx)
- [apps/web/src/pages/BotContextMenu.tsx](apps/web/src/pages/BotContextMenu.tsx)
- [apps/web/src/pages/Welcome.tsx](apps/web/src/pages/Welcome.tsx)
- [apps/web/src/pages/shell/bot-panel.test.tsx](apps/web/src/pages/shell/bot-panel.test.tsx)
- [apps/web/src/pages/shell/bot-panel.tsx](apps/web/src/pages/shell/bot-panel.tsx)
- [apps/web/src/pages/shell/bot-picker.tsx](apps/web/src/pages/shell/bot-picker.tsx)
- [apps/web/src/pages/shell/message-cards.tsx](apps/web/src/pages/shell/message-cards.tsx)
- [packages/core/src/model-providers.test.ts](packages/core/src/model-providers.test.ts)
- [packages/core/src/model-providers.ts](packages/core/src/model-providers.ts)

</details>



This page details the user interface and underlying logic for authentication, user onboarding, model selection, and the management of spaces, groups, and bots within the Rakazo web and mobile applications. It covers the initial welcome and sign-in/sign-up flows, onboarding conversation mechanics, model configuration, and CRUD/organization workflows.

## Welcome and Authentication Pages

The Rakazo application provides dedicated pages for welcoming new users, signing in, and signing up. These components handle user authentication lifecycle states, capability queries, password resets, and session initialization.

### Web Application (`apps/web`)

The web application uses `AuthPage` [apps/web/src/pages/Auth.tsx:19-149]() for sign-in (`mode="in"`), sign-up (`mode="up"`), and password reset (`mode="forgot"`) flows.

- **Sign Up (`mode="up"`)**: Users supply their name, email, and password. Registration is processed by `authClient.signUp.email()` [apps/web/src/pages/Auth.tsx:99-104](). If the server enforces email verification, the UI updates via query parameters [apps/web/src/pages/Auth.tsx:110-113]().
- **Sign In (`mode="in"`)**: Authenticates via `authClient.signIn.email()` [apps/web/src/pages/Auth.tsx:105-105](). Successful authentication clears existing space selections [apps/web/src/pages/Auth.tsx:114-114]() and redirects the user to `/onboarding` or `/app` [apps/web/src/pages/Auth.tsx:115-121]().
- **Forgot Password (`mode="forgot"`)**: Uses `authClient.requestPasswordReset()` [apps/web/src/pages/Auth.tsx:86-89]() with capability-configured redirect endpoints [apps/web/src/pages/Auth.tsx:82-85]().
- **SSO**: Single Sign-On flows are coordinated via `runSsoFlow()` [apps/web/src/pages/Auth.tsx:132-144]() interacting with social authentication endpoints.

Sources:
- [apps/web/src/pages/Auth.tsx:19-149]()

### Mobile Application (`apps/mobile`)

The mobile counterpart is implemented in `SignIn` (`apps/mobile/app/sign-in.tsx`) [apps/mobile/app/sign-in.tsx:38-160](). It handles authentication state, custom API base overrides [apps/mobile/app/sign-in.tsx:51-61](), password recovery requests [apps/mobile/app/sign-in.tsx:116-123](), and session token persistence (`loadSessionToken`) [apps/mobile/app/sign-in.tsx:63-68]().

Sources:
- [apps/mobile/app/sign-in.tsx:38-160]()

## Auth Lifecycle and Session Gate

Both web and mobile interfaces enforce session gates to protect deep links and route transitions. If a session is absent, clients redirect to authentication routes [apps/web/e2e/auth-lifecycle.spec.ts:136-138]().

Title: "Auth Lifecycle and Session Gate Sequence"
```mermaid
sequenceDiagram
    actor "User" as User
    participant "AuthPage" as AuthWebApp
    participant "SignIn" as SignInMobile
    participant "AuthClient" as AuthBetterAuth
    participant "RPCServer" as BackendRPC

    User->>AuthWebApp: "Navigate to protected /app route"
    AuthWebApp->>AuthBetterAuth: "Check active session status"
    alt "No Active Session"
        AuthBetterAuth-->>AuthWebApp: "Null session"
        AuthWebApp-->>User: "Redirect to /sign-in"
        User->>AuthWebApp: "Submit credentials (AuthPage.submit)"
        AuthWebApp->>AuthBetterAuth: "authClient.signIn.email()"
        AuthBetterAuth-->>AuthWebApp: "Session established"
        AuthWebApp->>AuthWebApp: "clearSpaceSelection()"
        AuthWebApp-->>User: "Navigate to /app or /onboarding"
    else "Valid Session"
        AuthBetterAuth-->>AuthWebApp: "Session token valid"
        AuthWebApp-->>User: "Render shell surface"
    end

    User->>SignInMobile: "Open mobile application"
    SignInMobile->>SignInMobile: "loadSessionToken()"
    alt "Missing Mobile Token"
        SignInMobile-->>User: "Display sign-in view"
        User->>SignInMobile: "submit()"
        SignInMobile->>AuthBetterAuth: "signUp() or signIn()"
        AuthBetterAuth-->>SignInMobile: "Token stored"
        SignInMobile->>BackendRPC: "rpc('integrationSetup/get')"
        BackendRPC-->>SignInMobile: "Setup state"
        SignInMobile-->>User: "router.replace()"
    end
```

Sources:
- [apps/web/src/pages/Auth.tsx:19-149]()
- [apps/mobile/app/sign-in.tsx:38-160]()
- [apps/web/e2e/auth-lifecycle.spec.ts:136-138]()

## Onboarding Flow and Model Selection

The onboarding sequence configures initial capabilities and establishes the primary user assistant ("Chief").

- **Choice Cards (`ChoiceCard`)**: Rendered inside conversation streams via `apps/web/src/pages/shell/message-cards.tsx` [apps/web/src/pages/shell/message-cards.tsx:15-55](). Users select focus areas (e.g., "Day-to-day work", "Inbox & email") which invoke `rpc.onboarding.choose()` [apps/web/src/pages/shell/message-cards.tsx:30-40]() or `rpc.onboarding.dismissFocus()` [apps/web/src/pages/shell/message-cards.tsx:42-53]().
- **App Connections (`AppConnectCard`)**: Facilitates third-party tool integration authorization (e.g., Slack, Gmail) directly from onboarding chat blocks [apps/web/src/pages/shell/message-cards.tsx:145-188]().

Sources:
- [apps/web/src/pages/shell/message-cards.tsx:15-188]()

## Spaces Creation, Deletion, and Switching

Spaces partition bots, groups, and routine contexts. The web and mobile apps manage space selection via RPC contracts. Switching spaces resets local view states, filters active sidebar rosters, and updates real-time subscriptions.

Sources:
- [apps/web/e2e/helpers.ts:92-95]()

## GroupPanel and Bot CRUD/Organization Flows

Bots, groups, and workspace sections are managed through interactive pickers, forms, and context menus.

- **Bot Creation Form (`CreateBotForm`)**: Located in `apps/web/src/pages/shell/bot-panel.tsx` [apps/web/src/pages/shell/bot-panel.tsx:89-198](). It collects name, title, description, and `ComputerMode` ("team" vs "dedicated") [apps/web/src/pages/shell/bot-panel.tsx:102-126]().
- **Bot Settings (`BotSettings`)**: Exposes instruction configuration, skill toggles, custom avatar styling, and advanced tool management [apps/web/src/pages/shell/bot-panel.tsx:200-225]().
- **Context Menus (`BotContextMenu`)**: Implemented in `apps/web/src/pages/BotContextMenu.tsx` [apps/web/src/pages/BotContextMenu.tsx:31-152](). Provides dropdown actions for pinning bots, moving them across sections, renaming sections, duplicating bots, clearing conversations, archiving, and deletion [apps/web/src/pages/BotContextMenu.tsx:89-150]().

Title: "Bot Creation, Picker and Organization Architecture"
```mermaid
graph TD
    subgraph "UI Component Layer"
        Picker["bot-picker.tsx: BotCreatePicker"]
        CreateForm["bot-panel.tsx: CreateBotForm"]
        ContextMenu["BotContextMenu.tsx: BotContextMenu"]
        SettingsPanel["bot-panel.tsx: BotSettings"]
    end

    subgraph "RPC Client Layer"
        RPCBotsCreate["rpc.bots.create()"]
        RPCBotsUpdate["rpc.bots.update()"]
        RPCBotsReorder["rpc.bots.reorder()"]
        RPCSections["Section & Space Mutations"]
    end

    subgraph "Server Domain & DB Layer"
        BotRepo["Bot Repository & Storage"]
    end

    Picker -->|Trigger New Bot| CreateForm
    CreateForm -->|Submit payload| RPCBotsCreate
    RPCBotsCreate --> BotRepo
    ContextMenu -->|Move / Pin / Rename| RPCSections
    ContextMenu -->|Edit Profile| SettingsPanel
    SettingsPanel -->|Save patch| RPCBotsUpdate
    RPCBotsUpdate --> BotRepo
    Picker -->|Drag & Drop / Reorder| RPCBotsReorder
    RPCBotsReorder --> BotRepo
```

Sources:
- [apps/web/src/pages/shell/bot-panel.tsx:89-225]()
- [apps/web/src/pages/BotContextMenu.tsx:31-152]()

---

