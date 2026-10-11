# Integrations & Tool Sources

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [packages/adapters/src/composio-connector.test.ts](packages/adapters/src/composio-connector.test.ts)
- [packages/adapters/src/composio-connector.ts](packages/adapters/src/composio-connector.ts)
- [packages/adapters/src/composio-emulator.test.ts](packages/adapters/src/composio-emulator.test.ts)
- [packages/adapters/src/composio-emulator.ts](packages/adapters/src/composio-emulator.ts)
- [packages/adapters/src/mcp-connector.test.ts](packages/adapters/src/mcp-connector.test.ts)
- [packages/adapters/src/mcp-connector.ts](packages/adapters/src/mcp-connector.ts)
- [packages/adapters/src/mcp-origin-fallback.test.ts](packages/adapters/src/mcp-origin-fallback.test.ts)
- [packages/adapters/src/mcp-transport.test.ts](packages/adapters/src/mcp-transport.test.ts)
- [packages/adapters/src/mcp-transport.ts](packages/adapters/src/mcp-transport.ts)
- [packages/contracts/src/mcp.ts](packages/contracts/src/mcp.ts)

</details>



Rakazo provides bots with external capabilities via a modular integration layer supporting managed third-party service catalogs, Model Context Protocol (MCP) servers, OpenAPI/GraphQL tool sources, messaging platform bots, and voice dictation/text-to-speech engines. 

---

## 5.1 Managed Connectors (Composio & Pipedream)

Managed connectors abstract third-party SaaS authentication and tool wrappers through providers like `ComposioConnector` and `PipedreamConnector` [packages/adapters/src/composio-connector.ts:1-12](). These connectors maintain connection catalogs, handle OAuth initialization flows, manage multi-account labeling, and execute tools securely with payload redaction or emulators such as `ComposioEmulator` [packages/adapters/src/composio-emulator.ts:1-14]().

**Managed Connectors Execution Flow**

```mermaid
graph TD
    subgraph "Natural Language Space"
        User["User Prompt"] -- "Web UI" --> Shell["PluginsOverlay"]
    end

    subgraph "Code Entity Space"
        Shell -- "rpc.connections.begin" --> API["apps/api"]
        API -- "ComposioProvider" --> Composio["ComposioConnector.execute"]
        Composio -- "expandComposioMultiExecute" --> Session["Composio Session"]
        API -- "ManagedConnectorProvider" --> Emulator["ComposioEmulator.execute"]
    end

    subgraph "External Providers"
        Session -- "API Request" --> SaaS["Third-Party Service"]
        Composio -- "SDK Call" --> ComposioPlatform["Composio API"]
    end
```
**Sources:** [packages/adapters/src/composio-connector.ts:1-12](), [packages/adapters/src/composio-emulator.ts:1-14]()

For complete details on connection catalogs, OAuth state handling, lazy tool catalogs, and UI overlays, see [Managed Connectors (Composio & Pipedream)](#5.1).

---

## 5.2 MCP Servers, OpenAPI & GraphQL Tool Sources

Rakazo natively supports the Model Context Protocol (MCP) via `McpConnector` alongside user-installed OpenAPI and GraphQL definitions [packages/adapters/src/mcp-connector.ts:86-105](). These sources handle stdio, HTTP, and SSE transports via `secureFetch`, `McpSession`, and URL validation policies with strict SSRF guards, automated schema discovery, and runtime tool approvals [packages/adapters/src/mcp-connector.ts:124-142](), [packages/adapters/src/mcp-transport.ts:79-97](), [packages/contracts/src/mcp.ts:1-13]().

**Tool Source Discovery & Resolution**

```mermaid
graph TD
    subgraph "Natural Language Space"
        User["Agent Request"] -- "tool_call" --> Runtime["PiAgentRuntime"]
    end

    subgraph "Code Entity Space"
        Runtime -- "discoverTools" --> Connector["McpConnector.authorizedTools"]
        Connector -- "sessionFor" --> Session["McpSession.listTools"]
        Session -- "connectRemote" --> Transport["secureFetch"]
    end

    subgraph "Transport Seam"
        Transport -- "HTTP / SSE" --> Endpoint["Remote MCP / API Endpoint"]
    end
```
**Sources:** [packages/adapters/src/mcp-connector.ts:86-105](), [packages/adapters/src/mcp-transport.ts:79-97](), [packages/contracts/src/mcp.ts:1-13]()

For details on protocol transports, OAuth callbacks, approvals, and SSRF guards, see [MCP Servers, OpenAPI & GraphQL Tool Sources](#5.2).

---

## 5.3 Messaging Platforms & Bot-to-Bot Messaging

Messaging platform integrations bridge external chat applications—such as Slack, Telegram, Feishu, and WhatsApp—into Rakazo threads via inbound webhooks and dedicated adapters. The architecture also provides agent-to-agent messaging tools and group handoff capabilities managed through chat SDK surfaces and peer messaging components.

For details on webhook adapters, team chat bridges, peer communication tools, and message delivery flows, see [Messaging Platforms & Bot-to-Bot Messaging](#5.3).
**Sources:** [packages/adapters/src/mcp-connector.test.ts:1-20]()

---

## 5.4 Voice: Dictation & Text-to-Speech

Voice capabilities are exposed via a voice factory supporting multiple HTTP-based speech-to-text and text-to-speech providers (including OpenAI, ElevenLabs, Cartesia, and Fish Audio). These providers power API voice endpoints, web dictation/TTS libraries, settings overlays, and mobile voice interaction screens.

For details on provider factories, audio stream routing, and client UI components, see [Voice: Dictation & Text-to-Speech](#5.4).
**Sources:** [packages/adapters/src/composio-connector.test.ts:1-25]()

---

