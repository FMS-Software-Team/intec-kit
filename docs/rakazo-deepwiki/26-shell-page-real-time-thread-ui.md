# Shell Page & Real-Time Thread UI

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/desktop/e2e/window-drag.spec.ts](apps/desktop/e2e/window-drag.spec.ts)
- [apps/mobile/app/_layout.tsx](apps/mobile/app/_layout.tsx)
- [apps/mobile/app/index.tsx](apps/mobile/app/index.tsx)
- [apps/mobile/app/thread.tsx](apps/mobile/app/thread.tsx)
- [apps/mobile/lib/api.test.ts](apps/mobile/lib/api.test.ts)
- [apps/mobile/lib/api.ts](apps/mobile/lib/api.ts)
- [apps/mobile/lib/appearance.test.ts](apps/mobile/lib/appearance.test.ts)
- [apps/mobile/lib/appearance.ts](apps/mobile/lib/appearance.ts)
- [apps/mobile/lib/i18n.ts](apps/mobile/lib/i18n.ts)
- [apps/mobile/lib/locales/de.ts](apps/mobile/lib/locales/de.ts)
- [apps/mobile/lib/locales/ru.ts](apps/mobile/lib/locales/ru.ts)
- [apps/mobile/lib/locales/zh.ts](apps/mobile/lib/locales/zh.ts)
- [apps/mobile/lib/ui-direction.test.ts](apps/mobile/lib/ui-direction.test.ts)
- [apps/mobile/lib/ui-direction.ts](apps/mobile/lib/ui-direction.ts)
- [apps/mobile/lib/ui-locale.test.ts](apps/mobile/lib/ui-locale.test.ts)
- [apps/mobile/lib/ui-locale.ts](apps/mobile/lib/ui-locale.ts)
- [apps/web/e2e/activity-list.spec.ts](apps/web/e2e/activity-list.spec.ts)
- [apps/web/e2e/message-hover-actions.spec.ts](apps/web/e2e/message-hover-actions.spec.ts)
- [apps/web/e2e/message-jump.spec.ts](apps/web/e2e/message-jump.spec.ts)
- [apps/web/e2e/team-computer.spec.ts](apps/web/e2e/team-computer.spec.ts)
- [apps/web/src/components/MessageHoverMetadata.test.tsx](apps/web/src/components/MessageHoverMetadata.test.tsx)
- [apps/web/src/components/MessageHoverMetadata.tsx](apps/web/src/components/MessageHoverMetadata.tsx)
- [apps/web/src/lib/activity-list-filters.test.ts](apps/web/src/lib/activity-list-filters.test.ts)
- [apps/web/src/lib/activity-list-filters.ts](apps/web/src/lib/activity-list-filters.ts)
- [apps/web/src/lib/thread-events.test.ts](apps/web/src/lib/thread-events.test.ts)
- [apps/web/src/lib/thread-events.ts](apps/web/src/lib/thread-events.ts)
- [apps/web/src/main.tsx](apps/web/src/main.tsx)
- [apps/web/src/pages/ActivityList.tsx](apps/web/src/pages/ActivityList.tsx)
- [apps/web/src/pages/GroupPanel.tsx](apps/web/src/pages/GroupPanel.tsx)
- [apps/web/src/pages/Shell.tsx](apps/web/src/pages/Shell.tsx)
- [apps/web/src/styles.css](apps/web/src/styles.css)
- [packages/contracts/src/events.ts](packages/contracts/src/events.ts)
- [packages/core/src/index.ts](packages/core/src/index.ts)
- [packages/ui-tokens/src/appearance.test.ts](packages/ui-tokens/src/appearance.test.ts)
- [packages/ui-tokens/src/index.ts](packages/ui-tokens/src/index.ts)
- [packages/ui-tokens/src/tokens.css](packages/ui-tokens/src/tokens.css)

</details>



The `ShellPage` [apps/web/src/pages/Shell.tsx:29-30]() is the primary web interface for interacting with Rakazo bots, managing spaces, running routines, and supervising sandboxed computers. It provides a multi-panel workspace featuring a responsive sidebar, a real-time event-driven thread transcript, a rich message block renderer, a multi-modal composer, and an embedded computer control panel.

## Shell Layout and Navigation

The shell root manages global state including the selected space [apps/web/src/pages/Shell.tsx:173](), collapsed sidebar preferences [apps/web/src/pages/Shell.tsx:152-154](), and active panel overlays [apps/web/src/pages/Shell.tsx:123]().

### Sidebar and Bot Management
The sidebar renders categorized lists of bots, groups, and spaces using `groupBotsForSidebar` [apps/web/src/pages/Shell.tsx:41](). Sidebar collapse state is persisted via local storage helpers [apps/web/src/pages/Shell.tsx:152-154](). Bots can be reordered or moved between custom sections using helper utilities [apps/web/src/pages/Shell.tsx:50]().

### Bot Picker and Panel System
The `BotCreatePicker` component enables switching between bots, creating new bots, groups, or spaces, and filtering entities via search. The active panel state controls slide-overs such as bot settings, routine management, or computer controls [apps/web/src/pages/Shell.tsx:123]().

Sources:
* [apps/web/src/pages/Shell.tsx:29-30]()
* [apps/web/src/pages/Shell.tsx:41]()
* [apps/web/src/pages/Shell.tsx:50]()
* [apps/web/src/pages/Shell.tsx:123]()
* [apps/web/src/pages/Shell.tsx:152-154]()
* [apps/web/src/pages/Shell.tsx:173]()

## Real-Time Thread Subscription & Event Reconciliation

The thread UI maintains synchronization with backend agent execution through server-sent events (SSE) combined with durable snapshots.

### Event Reconciliation Lifecycle
1. **Initial Snapshot**: When a thread mounts, `rpc.threads.get` retrieves a `ThreadSnapshot` containing message history, active runs, and computer status [apps/web/src/pages/Shell.tsx:23](), [apps/web/src/lib/thread-events.ts:70-74]().
2. **SSE Subscription**: `runThreadSubscription` opens a persistent event stream starting from the snapshot cursor [apps/web/src/pages/Shell.tsx:53]().
3. **Local Reducer**: Incoming `ProductEvent` messages [apps/web/src/pages/Shell.tsx:16]() are passed to reducers like `reduceThreadSnapshot` and `applyThreadSendReceipt` to merge live updates without dropping optimistic local actions [apps/web/src/lib/thread-events.ts:84-117](), [apps/web/src/lib/thread-events.ts:146-155]().
4. **Resilience**: If the SSE stream disconnects, the shell gracefully falls back to periodic polling to ensure eventual consistency.

```mermaid
graph TD
    subgraph "Natural Language Space"
        UserMessage["User types prompt and submits"]
        AgentThinking["Agent processes task and streams progress"]
        RunComplete["Agent finishes run and returns output"]
    end

    subgraph "Code Entity Space"
        ShellPage["ShellPage (apps/web/src/pages/Shell.tsx)"]
        SendReceipt["applyThreadSendReceipt()"]
        Subscription["runThreadSubscription()"]
        Reducer["reduceThreadSnapshot()"]
        SnapshotState["ThreadSnapshot state"]

        UserMessage --> SendReceipt
        SendReceipt --> Subscription
        AgentThinking --> Subscription
        RunComplete --> Subscription
        Subscription -- "ProductEvent stream" --> Reducer
        Reducer --> SnapshotState
        SnapshotState --> ShellPage
    end
```

Sources:
* [apps/web/src/pages/Shell.tsx:16]()
* [apps/web/src/pages/Shell.tsx:23]()
* [apps/web/src/pages/Shell.tsx:53]()
* [apps/web/src/lib/thread-events.ts:70-74]()
* [apps/web/src/lib/thread-events.ts:84-117]()
* [apps/web/src/lib/thread-events.ts:146-155]()

## Message Block Rendering & Interactive Cards

Messages consist of typed content blocks validated by Zod contracts (`MessageBlock`) [packages/contracts/src/events.ts:91](). The UI maps each block kind to a specialized React component.

| Block Kind | Description | Component / Logic |
| :--- | :--- | :--- |
| **Text** | Markdown formatted assistant or user text. | `ChatMarkdown` [apps/web/src/pages/Shell.tsx:4]() |
| **Ask** | Interactive input request or approval prompt. | `AskCard` [apps/web/src/pages/Shell.tsx:141]() |
| **Choice** | Structured multiple-choice question. | `ChoiceCard` [apps/mobile/app/thread.tsx:90]() |
| **App Connect** | External OAuth integration auth card. | `AppConnectCard` [apps/mobile/app/thread.tsx:87]() |
| **Subagent** | Child agent execution progress card. | `CollaborationMarker` [apps/web/src/pages/Shell.tsx:142]() |
| **MCP Approval** | Dynamic MCP server connection approval. | `McpApprovalCard` [apps/mobile/app/thread.tsx:97]() |

Sources:
* [apps/web/src/pages/Shell.tsx:4]()
* [apps/web/src/pages/Shell.tsx:141-142]()
* [apps/mobile/app/thread.tsx:87-97]()

## Composer Send Plan, Mentions and Slash Skills

The message composer handles complex prompt construction, mentions, and command execution.

### Send Plan and Mentions
`resolveComposerSendPlan` determines whether a submission requires standard message dispatch, file uploads, or specialized tool execution [apps/web/src/pages/Shell.tsx:56](). Mention resolution uses `buildComposerMentionOptions` to suggest bots or spaces via `@` indexing [apps/web/src/pages/Shell.tsx:38]().

### Slash Skills
Typing `/` activates the slash skill menu. Available skills are defined in `SLASH_ACTIONS` and filtered using truncation utilities [apps/web/src/pages/Shell.tsx:59-65]().

```mermaid
graph TD
    subgraph "Natural Language Space"
        UserTypes["User types prompt with @mention or /slash command"]
        ComposerEvaluates["Composer checks payload and attachments"]
    end

    subgraph "Code Entity Space"
        Composer["ShellPage Composer"]
        MentionOpt["buildComposerMentionOptions()"]
        SlashAct["SLASH_ACTIONS"]
        SendPlan["resolveComposerSendPlan()"]

        UserTypes --> Composer
        Composer --> MentionOpt
        Composer --> SlashAct
        Composer --> SendPlan
    end
```

Sources:
* [apps/web/src/pages/Shell.tsx:38]()
* [apps/web/src/pages/Shell.tsx:56]()
* [apps/web/src/pages/Shell.tsx:59-65]()

## Computer Panel & Remote Desktop

The computer panel provides visual feedback and direct interactive control over the bot's sandbox environment.

### Booting and Takeover Lifecycle
When opened, the shell evaluates `computerPanelAutoBoot` to initialize stopped sandboxes via RPC calls [apps/web/src/pages/Shell.tsx:217](). Users can invoke human takeover, granting browser mouse/keyboard input priority over the background agent runner [apps/web/src/pages/Shell.tsx:220](). The screen stream is loaded through secure signed capability URLs via `loadComputerScreen` [apps/web/src/pages/Shell.tsx:184]() and `ComputerWorkspace` [apps/web/src/pages/Shell.tsx:152]().

```mermaid
stateDiagram-v2
    [*] --> ComputerOff
    ComputerOff --> BootingState: "rpc.computer.boot()"
    BootingState --> RunningState: "ProductEvent: computer.status (running)"
    RunningState --> UserTakeover: "rpc.computer.takeover()"
    UserTakeover --> RunningState: "rpc.computer.release()"
    RunningState --> SuspendedState: "Idle timeout / sleep"
    SuspendedState --> BootingState: "rpc.computer.boot()"
```

Sources:
* [apps/web/src/pages/Shell.tsx:152]()
* [apps/web/src/pages/Shell.tsx:184]()
* [apps/web/src/pages/Shell.tsx:217-220]()

## Message Hover Actions, Metadata and Dialogs

Hovering over any transcript message reveals a hover rail containing actions such as `Reply`, `React`, and `More` via `MessageHoverMetadata` [apps/web/src/pages/Shell.tsx:154](). 

### Dialog System
Modals and overlays are managed dynamically through lazy loading components like `lazyOverlay` [apps/web/src/pages/Shell.tsx:153](), preventing underlying interactions while asynchronous RPC requests are in flight.

Sources:
* [apps/web/src/pages/Shell.tsx:153-154]()

## Activity List & Background Task Tracking

The activity list surfaces active execution routines, runs, and background tasks within the selected space, helping users track background workloads across all bots.

Sources:
* [apps/web/src/pages/ActivityList.tsx]()

---

