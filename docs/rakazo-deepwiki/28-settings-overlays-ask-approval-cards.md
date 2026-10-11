# Settings Overlays & Ask/Approval Cards

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/bot-secrets-router.test.ts](apps/api/src/bot-secrets-router.test.ts)
- [apps/mobile/components/AppConnectCard.tsx](apps/mobile/components/AppConnectCard.tsx)
- [apps/mobile/components/AskActions.tsx](apps/mobile/components/AskActions.tsx)
- [apps/mobile/lib/app-connect.test.ts](apps/mobile/lib/app-connect.test.ts)
- [apps/mobile/lib/app-connect.ts](apps/mobile/lib/app-connect.ts)
- [apps/mobile/lib/last-bot.ts](apps/mobile/lib/last-bot.ts)
- [apps/web/e2e/choice-card.spec.ts](apps/web/e2e/choice-card.spec.ts)
- [apps/web/e2e/consequential-approval.spec.ts](apps/web/e2e/consequential-approval.spec.ts)
- [apps/web/src/components/AskCard.test.tsx](apps/web/src/components/AskCard.test.tsx)
- [apps/web/src/components/AskCard.tsx](apps/web/src/components/AskCard.tsx)
- [apps/web/src/components/SubscriptionGate.test.tsx](apps/web/src/components/SubscriptionGate.test.tsx)
- [apps/web/src/components/SubscriptionGate.tsx](apps/web/src/components/SubscriptionGate.tsx)
- [apps/web/src/lib/auth-capabilities.test.ts](apps/web/src/lib/auth-capabilities.test.ts)
- [apps/web/src/lib/auth-capabilities.ts](apps/web/src/lib/auth-capabilities.ts)
- [apps/web/src/pages/AccountSettingsOverlay.tsx](apps/web/src/pages/AccountSettingsOverlay.tsx)
- [docs/bot-secrets.md](docs/bot-secrets.md)
- [packages/adapters/src/agent-environment.test.ts](packages/adapters/src/agent-environment.test.ts)
- [packages/adapters/src/agent-environment.ts](packages/adapters/src/agent-environment.ts)
- [packages/adapters/src/bot-secrets.test.ts](packages/adapters/src/bot-secrets.test.ts)
- [packages/adapters/src/bot-secrets.ts](packages/adapters/src/bot-secrets.ts)
- [packages/contracts/src/bot-secrets.test.ts](packages/contracts/src/bot-secrets.test.ts)
- [packages/contracts/src/bot-secrets.ts](packages/contracts/src/bot-secrets.ts)

</details>



This page details the implementation of user-facing configuration surfaces, overlays, and interactive transcript components within the Rakazo web application (`apps/web`). This includes `AccountSettingsOverlay`, `ModelSettingsOverlay`, memory configurations, `ApprovalRulesSettings`, software update management sections, the `SubscriptionGate`, and the `AskCard` component family handling choices, sensitive secrets, and tool execution approvals.

---

## Purpose and Scope

Section 6.3 covers the web application's settings and interactive prompt components. It bridges user-driven preferences and authentication capabilities with backend contracts, execution controls, and real-time thread transcripts.

Sources:
- [apps/web/src/pages/AccountSettingsOverlay.tsx:1-179]()
- [apps/web/src/components/AskCard.tsx:1-235]()

---

## Account Settings Overlay & General Panels

The `AccountSettingsOverlay` component, rendered via `GeneralSettingsPanels` [apps/web/src/pages/AccountSettingsOverlay.tsx:38-52](), provides a centralized interface for users to manage account-related preferences. This includes personal identification, appearance settings, UI localization, and avatar styles (`robot` vs `organic`), alongside integration entrypoints and advanced security options.

The `GeneralSettingsPanels` component coordinates local component state for localization (`locale`) [apps/web/src/pages/AccountSettingsOverlay.tsx:55-55]() and visual preference (`appearance`) [apps/web/src/pages/AccountSettingsOverlay.tsx:57-59](), while routing updates via helper functions like `chooseLocale` [apps/web/src/pages/AccountSettingsOverlay.tsx:75-83]() and `chooseAvatarStyle` [apps/web/src/pages/AccountSettingsOverlay.tsx:85-96]().

```mermaid
graph TD
    AccountSettingsOverlay["AccountSettingsOverlay"] --> GeneralSettingsPanels["GeneralSettingsPanels"]
    GeneralSettingsPanels --> AccountSection["Account & Access Section"]
    GeneralSettingsPanels --> MessagingSec["Messaging Section"]
    GeneralSettingsPanels --> AppearanceSec["AppearancePicker"]
    GeneralSettingsPanels --> LanguageSec["UiLocalePicker"]
    GeneralSettingsPanels --> AvatarSec["Avatar Style Selector"]
    GeneralSettingsPanels --> AdvancedSec["Advanced / ApprovalRulesSettings"]
```
**Diagram 6.3.1: Account Settings Overlay Code Structure**

Sources:
- [apps/web/src/pages/AccountSettingsOverlay.tsx:34-179]()

---

## Software Update Sections

The settings interface integrates mechanisms for monitoring and executing software updates across desktop and server environments.

### Desktop Update Section

The `DesktopUpdateSection` component [apps/web/src/pages/AccountSettingsOverlay.tsx:12]() renders update state indicators and controls. Desktop auto-updates are orchestrated by `DesktopUpdateController` [apps/desktop/src/auto-update.ts:426](), which coordinates state transitions using `reduceUpdateState` [apps/desktop/src/auto-update.ts:94-98]() over incoming `UpdaterEvent` objects [apps/desktop/src/auto-update.ts:85-92](). Failures are mapped through `classifyUpdaterFailure` [apps/desktop/src/auto-update.ts:62-83]() to supply localized feedback.

### Server Update Section

The `SoftwareUpdateSection` component [apps/web/src/pages/AccountSettingsOverlay.tsx:13]() manages server-side deployment upgrades. It interfaces with API server routes to query sidecar status via `UpdaterProxyConfig` [apps/api/src/server-update.ts:29-39]() and `readServerUpdateStatus` [apps/api/src/server-update.ts:90-203](), generating fallback CLI commands for self-hosted container stacks.

```mermaid
graph TD
    UserTrigger["User clicks Check Update"] --> SoftwareUpdate["SoftwareUpdateSection"]
    SoftwareUpdate --> ServerRPC["readServerUpdateStatus"]
    ServerRPC --> ProxyConfig["UpdaterProxyConfig"]
    ProxyConfig --> Sidecar["Sidecar /state Endpoint"]
    Sidecar -- "Returns Git/Image info" --> ServerRPC
    ServerRPC --> RenderStatus["Display Strategy & Upgrade Instructions"]
```
**Diagram 6.3.2: Server Update Pipeline (Natural Language to Code Entity Space)**

Sources:
- [apps/web/src/pages/AccountSettingsOverlay.tsx:12-13]()
- [apps/api/src/server-update.ts:29-203]()

---

## Approval Rules Settings & Consequential Controls

The `ApprovalRulesSettings` component [apps/web/src/pages/AccountSettingsOverlay.tsx:9]() is embedded within the advanced configuration panels. It exposes toggles for consequential action confirmations, allowing users to override default automatic execution policies for sensitive tool invocations (such as external messaging or financial writes).

This is validated via end-to-end suites like `consequential-approval.spec.ts` [apps/web/e2e/consequential-approval.spec.ts:11-23](), which verify that rules added via `approvalRules/set` successfully intercept tool execution and prompt users via interactive confirmation cards.

Sources:
- [apps/web/src/pages/AccountSettingsOverlay.tsx:9]()
- [apps/web/e2e/consequential-approval.spec.ts:11-57]()

---

## Ask Cards: Choice, Secret, and Approval

The `AskCard` component [apps/web/src/components/AskCard.tsx:50-58]() renders interactive form blocks inside thread transcripts, allowing bots to request user clarification, decision choices, website sign-in credentials, shell command variables, or security approvals.

The component accepts an `AskBlock` contract [apps/web/src/components/AskCard.tsx:11]() and branches its UI rendering:
*   **Choice Cards**: Render options derived from `block.actions` [apps/web/src/components/AskCard.tsx:67]().
*   **Secret Cards**: Identified via `isSecretAskBlock` [apps/web/src/components/AskCard.tsx:68](), rendering password input fields and credential origin indicators [apps/web/src/components/AskCard.tsx:106-115]() while sanitizing input logging [apps/web/src/components/AskCard.tsx:87-92]().
*   **Approval Cards**: Identified via `isApprovalAskBlock` [apps/web/src/components/AskCard.tsx:66](), offering actions such as "Allow once", "Always allow this tool", or "Deny" [apps/web/e2e/consequential-approval.spec.ts:60-62]().

```mermaid
graph TD
    ThreadFeed["Thread Message Stream"] --> AskCard["AskCard Component"]
    AskCard --> CheckSecret["isSecretAskBlock"]
    AskCard --> CheckApproval["isApprovalAskBlock"]
    CheckSecret -- "true" --> SecretForm["Credential Input Form"]
    CheckApproval -- "true" --> ApprovalButtons["Allow/Deny Action Buttons"]
    CheckApproval -- "false" --> ChoiceButtons["Standard Choice Buttons"]
    SecretForm --> SubmitHandler["onAnswer callback"]
    ApprovalButtons --> SubmitHandler
    ChoiceButtons --> SubmitHandler
    SubmitHandler -- "RPC / Transmission" --> AgentRuntime["Agent Execution Engine"]
```
**Diagram 6.3.3: Ask Card Dispatch & Interaction Flow (Natural Language to Code Entity Space)**

Sources:
- [apps/web/src/components/AskCard.tsx:1-235]()
- [apps/web/e2e/consequential-approval.spec.ts:59-98]()

---

## Subscription Gate & Billing Enforcements

The `SubscriptionGate` component [apps/web/src/components/SubscriptionGate.tsx:35-41]() guards the web application root when billing is enabled on commercial or hosted deployments.

It coordinates with `fetchAuthCapabilities` [apps/web/src/lib/auth-capabilities.ts:12-27]() to determine whether the deployment enforces billing requirements [apps/web/src/components/SubscriptionGate.tsx:46-48](). If billing is active and access is restricted, it lazy-loads and renders the `PaywallPage` [apps/web/src/components/SubscriptionGate.tsx:84-90](), listening for browser focus and visibility changes to recheck billing status asynchronously [apps/web/src/components/SubscriptionGate.tsx:61-81]().

Sources:
- [apps/web/src/components/SubscriptionGate.tsx:1-92]()
- [apps/web/src/lib/auth-capabilities.ts:1-63]()

---

