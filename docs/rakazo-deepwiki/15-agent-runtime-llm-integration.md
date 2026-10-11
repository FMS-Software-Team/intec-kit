# Agent Runtime & LLM Integration

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/web/e2e/model-settings.spec.ts](apps/web/e2e/model-settings.spec.ts)
- [apps/web/src/pages/ModelSettingsOverlay.tsx](apps/web/src/pages/ModelSettingsOverlay.tsx)
- [apps/web/src/pages/Onboarding.tsx](apps/web/src/pages/Onboarding.tsx)
- [packages/adapter-kit/src/types.ts](packages/adapter-kit/src/types.ts)
- [packages/adapters/src/builtin-tools.ts](packages/adapters/src/builtin-tools.ts)
- [packages/adapters/src/executor.test.ts](packages/adapters/src/executor.test.ts)
- [packages/adapters/src/executor.ts](packages/adapters/src/executor.ts)
- [packages/adapters/src/index.ts](packages/adapters/src/index.ts)
- [packages/adapters/src/pi-codex-catalog.test.ts](packages/adapters/src/pi-codex-catalog.test.ts)
- [packages/adapters/src/pi-codex-catalog.ts](packages/adapters/src/pi-codex-catalog.ts)
- [packages/adapters/src/pi-models.test.ts](packages/adapters/src/pi-models.test.ts)
- [packages/adapters/src/pi-models.ts](packages/adapters/src/pi-models.ts)
- [packages/adapters/src/pi-oauth.test.ts](packages/adapters/src/pi-oauth.test.ts)
- [packages/adapters/src/pi-oauth.ts](packages/adapters/src/pi-oauth.ts)
- [packages/adapters/src/pi-runtime-tool-dispatch.test.ts](packages/adapters/src/pi-runtime-tool-dispatch.test.ts)
- [packages/adapters/src/pi-runtime.ts](packages/adapters/src/pi-runtime.ts)
- [packages/adapters/src/scripted-runtime.test.ts](packages/adapters/src/scripted-runtime.test.ts)
- [packages/adapters/src/scripted-runtime.ts](packages/adapters/src/scripted-runtime.ts)
- [packages/adapters/src/tool-text.ts](packages/adapters/src/tool-text.ts)
- [packages/contracts/src/index.test.ts](packages/contracts/src/index.test.ts)

</details>



The purpose of this page is to provide a high-level overview of how Rakazo runs agent loops and connects to Large Language Models (LLMs). The agent runtime is the core execution engine responsible for translating user interactions into agentic tool calls and autonomous agent loops. Rakazo leverages the **Pi** ecosystem (`@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`) to interface with diverse models, manage model catalogs and credentials, and drive execution.

This page acts as a parent overview. For deep technical specifications, refer to the child pages linked throughout.

Sources: [packages/adapters/src/pi-runtime.ts:150-155](), [packages/adapters/src/scripted-runtime.ts:11-18]()

---

## Pi Agent Runtime & Execution Loop

The runtime bridges the [Run Executor & Agent Lifecycle](#2.3) and target LLMs, managing multi-turn conversation state, tool dispatch, thinking levels, history compaction, and error handling via `PiAgentRuntime` [packages/adapters/src/pi-runtime.ts:150-155](). It also provides fallback behaviors for model quirks and integrates a deterministic `ScriptedAgentRuntime` for testing [packages/adapters/src/scripted-runtime.ts:11-18]().

For detailed information on tool dispatch, transport streams, compaction, and testing runtimes, see **[Pi Agent Runtime](#4.1)**.

### Bridge: Request to Execution Loop
```mermaid
graph TD
    subgraph "Natural Language Space"
        UserMsg["User Message (Text/Prompt)"]
        AgentThought["LLM Reasoning & Thought Generation"]
    end

    subgraph "Code Entity Space"
        Executor["createRunExecutor (executor.ts)"]
        PiRuntime["PiAgentRuntime (pi-runtime.ts)"]
        PiCore["@earendil-works/pi-agent-core"]
        BuiltinTools["builtinAgentTools (builtin-tools.ts)"]
        Sandbox["SandboxProvider (adapter-kit)"]
    end

    UserMsg --> Executor
    Executor --> PiRuntime
    PiRuntime --> PiCore
    PiCore --> AgentThought
    AgentThought -- "Tool Call" --> PiRuntime
    PiRuntime -- "Dispatch" --> BuiltinTools
    BuiltinTools -- "Execute" --> Sandbox
```
Sources: [packages/adapters/src/pi-runtime.ts:150-155](), [packages/adapters/src/builtin-tools.ts:144-148](), [packages/adapters/src/scripted-runtime.ts:11-18]()

---

## Model Catalog, Providers & OAuth

Rakazo implements a flexible "Bring Your Own Model" architecture alongside subscription integrations. The system aggregates hosted and local model definitions via `listPiCatalog()`, normalizes OpenAI-compatible URLs, and manages device-code or redirect OAuth flows for providers like ChatGPT, GitHub Copilot, and xAI [packages/adapters/src/pi-oauth.ts:35-70](). 

Model credentials are structured and handled securely using encryption utilities [packages/adapters/src/pi-oauth.ts:150-175]().

For details on model selection, custom providers, device-code logins, and encrypted credentials, see **[Model Catalog, Providers & OAuth](#4.2)**.

### Bridge: Model Authentication & Resolution Flow
```mermaid
graph LR
    subgraph "Natural Language Space"
        UserAuth["User Auth Interaction (Web UI)"]
        ModelResponse["LLM Generated Response"]
    end

    subgraph "Code Entity Space"
        PiModels["listPiCatalog (pi-models.ts)"]
        OAuthModule["PiOauth (pi-oauth.ts)"]
        Runtime["PiAgentRuntime (pi-runtime.ts)"]
    end

    UserAuth --> OAuthModule
    OAuthModule -- "Stored Credentials" --> Runtime
    PiModels -- "Catalog Metadata" --> UserAuth
    Runtime -- "Auth Resolution" --> ModelResponse
```
Sources: [packages/adapters/src/pi-oauth.ts:35-70](), [packages/adapters/src/pi-runtime.ts:150-155]()

---

## Skills, Scratchpad & Routines

Agents extend their base capabilities dynamically through modular skills, an ephemeral working scratchpad, and scheduled routines. Skills define domain-specific tool groupings and slash commands [packages/adapters/src/index.ts:123-124](), while scratchpad tools allow agents to store working memory across steps [packages/adapters/src/index.ts:112-113](). Routines trigger background execution loops via cron, webhook, or GitHub event triggers [packages/adapters/src/index.ts:132-133]().

For details on skill loading, scratchpad context, and routine triggers, see **[Skills, Scratchpad & Routines](#4.3)**.

Sources: [packages/adapters/src/index.ts:112-114](), [packages/adapters/src/index.ts:123-124](), [packages/adapters/src/index.ts:132-133]()

---

## Memory & Artifacts

Long-term and semantic context are managed through modular memory providers, including Markdown stores and Supermemory client integrations [packages/adapters/src/index.ts:83-83](), [packages/adapters/src/index.ts:126-126](). Additionally, the artifact store handles generated files, attachments, preview rendering, and push notifications [packages/adapters/src/index.ts:4-4](), [packages/adapters/src/index.ts:61-61]().

For details on memory scopes, vector integration, file persistence, and push delivery, see **[Memory & Artifacts](#4.4)**.

Sources: [packages/adapters/src/index.ts:4-4](), [packages/adapters/src/index.ts:61-61](), [packages/adapters/src/index.ts:83-83](), [packages/adapters/src/index.ts:126-126]()

---

## Child Pages

For detailed technical specifications, refer to the following child pages:
- **[Pi Agent Runtime](#4.1)** — `PiAgentRuntime`: wrapping pi-agent-core, tool dispatch, thinking levels, transport, error handling, history compaction, tool-text formatting, scripted runtime.
- **[Model Catalog, Providers & OAuth](#4.2)** — `listPiCatalog`, model selection, OpenAI-compatible providers and URL normalization, modalities/vision, deployment default model, device-code OAuth, encrypted credentials.
- **[Skills, Scratchpad & Routines](#4.3)** — Agent skills, skill-tools, builtin/taught skills, slash commands, scratchpad tools and context, routines with cron/webhook/GitHub triggers and schedule tools.
- **[Memory & Artifacts](#4.4)** — Memory providers (Markdown store, Supermemory, factory/config), memory scopes, artifact storage, attachments and previews, push notifications.

Sources: [packages/adapters/src/pi-runtime.ts:150-155](), [packages/adapters/src/pi-oauth.ts:35-70]()

---

