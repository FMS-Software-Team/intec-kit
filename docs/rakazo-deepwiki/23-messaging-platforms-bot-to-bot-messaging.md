# Messaging Platforms & Bot-to-Bot Messaging

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/github-webhook.ts](apps/api/src/github-webhook.ts)
- [apps/api/src/messaging-inbound.test.ts](apps/api/src/messaging-inbound.test.ts)
- [apps/api/src/messaging-inbound.ts](apps/api/src/messaging-inbound.ts)
- [apps/api/src/webhook-inbound.ts](apps/api/src/webhook-inbound.ts)
- [apps/api/src/webhook.test.ts](apps/api/src/webhook.test.ts)
- [apps/api/src/webhook.ts](apps/api/src/webhook.ts)
- [apps/web/e2e/messaging-settings.spec.ts](apps/web/e2e/messaging-settings.spec.ts)
- [apps/web/e2e/peer-messages.spec.ts](apps/web/e2e/peer-messages.spec.ts)
- [apps/web/e2e/routine-crud.spec.ts](apps/web/e2e/routine-crud.spec.ts)
- [apps/web/src/lib/messaging.ts](apps/web/src/lib/messaging.ts)
- [apps/web/src/lib/peer-history.test.ts](apps/web/src/lib/peer-history.test.ts)
- [apps/web/src/lib/peer-history.ts](apps/web/src/lib/peer-history.ts)
- [apps/web/src/lib/peer-messages.test.ts](apps/web/src/lib/peer-messages.test.ts)
- [apps/web/src/lib/peer-messages.ts](apps/web/src/lib/peer-messages.ts)
- [apps/web/src/pages/PeerMessagesOverlay.tsx](apps/web/src/pages/PeerMessagesOverlay.tsx)
- [apps/web/src/pages/RoutineEditor.tsx](apps/web/src/pages/RoutineEditor.tsx)
- [packages/adapters/src/bot-messages.test.ts](packages/adapters/src/bot-messages.test.ts)
- [packages/adapters/src/bot-messages.ts](packages/adapters/src/bot-messages.ts)
- [packages/adapters/src/chat-sdk-surface.test.ts](packages/adapters/src/chat-sdk-surface.test.ts)
- [packages/adapters/src/chat-sdk-surface.ts](packages/adapters/src/chat-sdk-surface.ts)
- [packages/adapters/src/group-handoff.ts](packages/adapters/src/group-handoff.ts)
- [packages/adapters/src/index.test.ts](packages/adapters/src/index.test.ts)
- [packages/adapters/src/messaging-delivery.test.ts](packages/adapters/src/messaging-delivery.test.ts)
- [packages/adapters/src/messaging-delivery.ts](packages/adapters/src/messaging-delivery.ts)
- [packages/adapters/src/messaging-platforms.test.ts](packages/adapters/src/messaging-platforms.test.ts)
- [packages/adapters/src/messaging-platforms.ts](packages/adapters/src/messaging-platforms.ts)
- [packages/adapters/src/secrets.ts](packages/adapters/src/secrets.ts)
- [packages/core/src/bot-messages.test.ts](packages/core/src/bot-messages.test.ts)
- [packages/core/src/bot-messages.ts](packages/core/src/bot-messages.ts)

</details>



This leaf page details Rakazo's integration with external messaging platforms (Slack, Telegram, Feishu/Lark, WhatsApp, Sendblue) via inbound webhooks and adapters, messaging delivery mechanisms, the chat SDK surface, group channel handoffs, and internal peer-to-peer bot messaging tools along with the `PeerMessagesOverlay` UI component.

---

## Messaging Platform Adapters and Inbound Webhooks

Rakazo integrates with external messaging platforms to allow users to interact with their bots through familiar chat interfaces. This is achieved through a set of adapters that abstract the specifics of each platform.

The `messagingPlatformsFromEnv` function [packages/adapters/src/messaging-platforms.ts:82-85]() initializes these adapters based on environment variables parsed via `messagingEnvFromProcess` [packages/adapters/src/messaging-platforms.ts:35-60](). Each platform requires a specific set of credentials to be fully configured. If all required credentials are present, an adapter for that platform is created and added to the list of available `MessagingPlatform` instances.

Currently supported platforms include:
*   **Sendblue (WhatsApp/iMessage/SMS/RCS)**: `createSendblueAdapter` [packages/adapters/src/messaging-platforms.ts:95-101]()
*   **Slack**: `createSlackAdapter` [packages/adapters/src/messaging-platforms.ts:125-128]()
*   **WhatsApp**: `createWhatsAppAdapter` [packages/adapters/src/messaging-platforms.ts:142-146]()
*   **Telegram**: `createTelegramAdapter` [packages/adapters/src/messaging-platforms.ts:156-159]()
*   **Lark (Feishu)**: `createLarkAdapter` [packages/adapters/src/messaging-platforms.ts:170-173]()

These adapters translate platform-specific payloads into Rakazo's internal `MessagingInboundMessage` [apps/api/src/messaging-inbound.ts:1]() and `MessagingOutboundStatus` [packages/adapters/src/messaging-platforms.ts:4]() types.

For inbound messages, `createMessagingInboundHandler` [apps/api/src/messaging-inbound.ts:68]() processes incoming events, distinguishing between direct messages (1:1 conversations) and channel messages (group conversations).

```mermaid
graph TD
    ExternalPlatforms["ExternalPlatforms"] -->|Webhook| InboundHandler["createMessagingInboundHandler"]
    InboundHandler --> IsDirect{"event.isDirect"}
    IsDirect -->|True| HandleDirect["handleDirectEvent"]
    IsDirect -->|False| HandleChannel["handleChannelEvent"]

    HandleDirect --> FindIdentity["prisma.messagingIdentity.findUnique"]
    FindIdentity -->|Exists| RefreshDm["prisma.messagingIdentity.update"]
    FindIdentity -->|Missing| RedeemOrProvision["tryRedeemLinkCode or provision"]
    RefreshDm --> CheckCommand["parseMessagingCommand"]
    CheckCommand --> WakeRoutines["wakeMessageRoutines"]
    WakeRoutines --> SendMsg["events.sendUserMessage"]
    SendMsg --> EnqueueRun["jobs.enqueue(runContinueJob)"]

    HandleChannel --> UpsertChannel["prisma.messagingChannel.upsert"]
    UpsertChannel --> SyncMembers["syncChannelMembers"]
    SyncMembers --> Fanout["Fan-out to Member Bots"]

    Sources["Sources: apps/api/src/messaging-inbound.ts, packages/adapters/src/messaging-platforms.ts"]
```
**Diagram: Inbound Messaging Data Flow and Code Entities**

Sources:
*   [packages/adapters/src/messaging-platforms.ts:35-60]()
*   [packages/adapters/src/messaging-platforms.ts:82-85]()
*   [packages/adapters/src/messaging-platforms.ts:95-101]()
*   [packages/adapters/src/messaging-platforms.ts:125-128]()
*   [packages/adapters/src/messaging-platforms.ts:142-146]()
*   [packages/adapters/src/messaging-platforms.ts:156-159]()
*   [packages/adapters/src/messaging-platforms.ts:170-173]()
*   [apps/api/src/messaging-inbound.ts:1]()
*   [apps/api/src/messaging-inbound.ts:68]()
*   [apps/api/src/messaging-inbound.ts:78]()

---

## Messaging Delivery

Outbound messages from Rakazo bots to external messaging platforms are handled by `deliverMessagingOutbound` [packages/adapters/src/messaging-delivery.ts:48](). This function runs as a background job (`messagingDeliverJob` [packages/adapters/src/messaging-delivery.ts:7]()) and ensures text-bearing bot messages are copied to the uniform outbox and dispatched.

The delivery pipeline consists of:
1.  **Mirroring Run Output**: `mirrorMessagingOutbound` [packages/adapters/src/messaging-delivery.ts:60]() and `mirrorRun` [packages/adapters/src/messaging-delivery.ts:70]() extract text content from bot runs, creating `messagingOutbound` database records.
    *   Direct messages route to the owner's conversation.
    *   Channel runs call `mirrorChannelRun` [packages/adapters/src/messaging-delivery.ts:125]() to post to the group with attribution prefixes, fanning out internally to peer bots.
2.  **Outbox Draining**: The `drain` function [packages/adapters/src/messaging-delivery.ts:56]() processes pending outbound messages against the adapter's `sendToThread` API [packages/adapters/src/messaging-delivery.test.ts:39](), managing retries, rate limits, and `outboundSinceInbound` increments [packages/adapters/src/messaging-delivery.ts:390-393]().

Constants such as `MESSAGING_DM_OUTBOUND_CAP` [packages/adapters/src/messaging-delivery.ts:19]() limit consecutive unreplied direct messages, and `MESSAGING_OUTBOUND_MAX_ATTEMPTS` [packages/adapters/src/messaging-delivery.ts:22]() caps failure retries.

Sources:
*   [packages/adapters/src/messaging-delivery.ts:7]()
*   [packages/adapters/src/messaging-delivery.ts:19]()
*   [packages/adapters/src/messaging-delivery.ts:22]()
*   [packages/adapters/src/messaging-delivery.ts:48]()
*   [packages/adapters/src/messaging-delivery.ts:56]()
*   [packages/adapters/src/messaging-delivery.ts:60]()
*   [packages/adapters/src/messaging-delivery.ts:70]()
*   [packages/adapters/src/messaging-delivery.ts:125]()
*   [packages/adapters/src/messaging-delivery.ts:390-393]()
*   [packages/adapters/src/messaging-delivery.test.ts:39]()

---

## Chat SDK Surface

The `MessagingSurface` [packages/adapters/src/chat-sdk-surface.ts:10]() interface defines the boundary for interacting with messaging platforms. It provides uniform methods for platform description, webhook handling, inbound registration, thread dispatching, and typing indicators.

```mermaid
classDiagram
    direction LR
    class MessagingSurface {
        +describe() MessagingServiceDescription
        +platforms() MessagingPlatform[]
        +handleWebhook(request) Promise
        +onInbound(callback) void
        +sendToThread(payload, context) Promise
        +openDirectThread(provider, address) Promise
        +sendTyping(threadId) Promise
    }

    class MessagingPlatform {
        +provider string
        +capabilities MessagingCapabilities
        +adapter Adapter
        +directThreadId(address) string
    }

    class Adapter {
        <<interface>>
        +initialize() Promise
        +handleWebhook(request) Promise
        +onInbound(callback) void
        +sendToThread(payload) Promise
    }

    MessagingSurface "1" *-- "N" MessagingPlatform : "uses"
    MessagingPlatform "1" *-- "1" Adapter : "wraps"

    Sources["Sources: packages/adapters/src/chat-sdk-surface.ts"]
```
**Diagram: MessagingSurface and Platform Adapter Contracts**

Sources:
*   [packages/adapters/src/chat-sdk-surface.ts:10]()
*   [packages/adapters/src/chat-sdk-surface.ts:24]()

---

## Team Chat Bridge and Startup

The Team Chat Bridge enables bots to participate in group spaces on external messaging platforms. Core modules include:
*   `upsertMessagingChannel` [apps/api/src/team-chat-startup.ts:82]() for channel persistence.
*   `syncChannelMembers` [apps/api/src/team-chat-startup.ts:82]() for membership tracking.
*   `inviteBotToChannel` [apps/api/src/team-chat-startup.ts:82]() and member approvals.
*   `postChannelIntro` [apps/api/src/team-chat-startup.ts:82]() for introductory notices.

Sources:
*   [apps/api/src/team-chat-startup.ts:82]()
*   [apps/api/src/team-chat-bridge.ts:10]()

---

## Peer/Agent Messaging Tools and PeerMessagesOverlay

Rakazo supports agent-to-agent communication via the `messageBot` function [packages/adapters/src/bot-messages.ts:62](). 

When a bot invokes `messageBot`:
1.  **Validation**: Messages are cleaned and clamped via `clampBotMessage` to `BOT_MESSAGE_MAX_LENGTH` (`8,000` chars) [packages/core/src/bot-messages.ts:7]().
2.  **Hop Bounding**: `nextBotMessageHop` [packages/core/src/bot-messages.ts:34]() and `botMessageHopExhausted` [packages/core/src/bot-messages.ts:38]() enforce a limit of `BOT_MESSAGE_MAX_HOPS` (`6`) to prevent infinite bot loops [packages/core/src/bot-messages.ts:14]().
3.  **Target Resolution**: `resolveBotAddress` [packages/core/src/bot-messages.ts:56]() resolves recipient IDs or names.
4.  **Delivery**: A `bot_message_received` block is appended to the target thread, and a `bot_message_sent` block is recorded in the sender's thread. A new run is queued for the recipient.

```mermaid
graph TD
    SenderRun["BotRun"] -->|Calls messageBot| Clamp["clampBotMessage"]
    Clamp --> CheckHop["nextBotMessageHop & botMessageHopExhausted"]
    CheckHop --> Resolve["resolveBotAddress"]
    Resolve --> CommitTx["prisma.$transaction"]
    CommitTx --> TargetThread["Create bot_message_received block in Target Thread"]
    CommitTx --> QueueRecipient["Queue Run for Recipient Bot"]

    WebUI["PeerMessagesOverlay"] --> LoadHistory["loadPeerHistory"]
    LoadHistory --> ParseConversations["peerConversations"]
    ParseConversations --> RenderTranscript["Display View-Only Transcript"]

    Sources["Sources: packages/adapters/src/bot-messages.ts, apps/web/src/pages/PeerMessagesOverlay.tsx"]
```
**Diagram: Bot-to-Bot Messaging and PeerMessagesOverlay Flow**

The `PeerMessagesOverlay` UI component [apps/web/src/pages/PeerMessagesOverlay.tsx:14]() provides a view-only transcript of exchanges between bots, loaded via `loadPeerHistory` [apps/web/src/lib/peer-history.ts:10]() and grouped by `peerConversations` [apps/web/src/lib/peer-messages.ts:10]().

Sources:
*   [packages/core/src/bot-messages.ts:7]()
*   [packages/core/src/bot-messages.ts:14]()
*   [packages/core/src/bot-messages.ts:34]()
*   [packages/core/src/bot-messages.ts:38]()
*   [packages/core/src/bot-messages.ts:56]()
*   [packages/adapters/src/bot-messages.ts:62]()
*   [apps/web/src/pages/PeerMessagesOverlay.tsx:14]()
*   [apps/web/src/lib/peer-history.ts:10]()
*   [apps/web/src/lib/peer-messages.ts:10]()

---

## Group Handoff

The `handoff_to_bot` tool [packages/adapters/src/group-handoff.ts:10]() facilitates task delegation in group chat contexts. It transfers ownership of a task to a specialist bot within the shared thread without bouncing stages back and forth, guided by `renderGroupMembersContext` [packages/core/src/bot-messages.ts:114]().

Sources:
*   [packages/adapters/src/group-handoff.ts:10]()
*   [packages/core/src/bot-messages.ts:114]()
*   [packages/core/src/bot-messages.ts:131]()

---

