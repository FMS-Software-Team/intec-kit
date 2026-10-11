# Managed Connectors (Composio & Pipedream)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/web/e2e/golden.spec.ts](apps/web/e2e/golden.spec.ts)
- [apps/web/e2e/graphql-integrations.spec.ts](apps/web/e2e/graphql-integrations.spec.ts)
- [apps/web/src/pages/PluginsOverlay.tsx](apps/web/src/pages/PluginsOverlay.tsx)
- [packages/adapters/src/approval-effect.test.ts](packages/adapters/src/approval-effect.test.ts)
- [packages/adapters/src/approval-effect.ts](packages/adapters/src/approval-effect.ts)
- [packages/adapters/src/composio-connector.test.ts](packages/adapters/src/composio-connector.test.ts)
- [packages/adapters/src/composio-connector.ts](packages/adapters/src/composio-connector.ts)
- [packages/adapters/src/composio-emulator.test.ts](packages/adapters/src/composio-emulator.test.ts)
- [packages/adapters/src/composio-emulator.ts](packages/adapters/src/composio-emulator.ts)
- [packages/adapters/src/executor-approval-replay.test.ts](packages/adapters/src/executor-approval-replay.test.ts)
- [packages/adapters/src/executor-readonly-approval.test.ts](packages/adapters/src/executor-readonly-approval.test.ts)
- [packages/adapters/src/lazy-tool-catalog.test.ts](packages/adapters/src/lazy-tool-catalog.test.ts)
- [packages/adapters/src/lazy-tool-catalog.ts](packages/adapters/src/lazy-tool-catalog.ts)
- [packages/adapters/src/pipedream-connector.test.ts](packages/adapters/src/pipedream-connector.test.ts)
- [packages/adapters/src/pipedream-connector.ts](packages/adapters/src/pipedream-connector.ts)
- [packages/adapters/src/test-runtime.ts](packages/adapters/src/test-runtime.ts)
- [packages/adapters/src/third-party-connector-emulator.ts](packages/adapters/src/third-party-connector-emulator.ts)
- [packages/testkit/src/connections.test.ts](packages/testkit/src/connections.test.ts)

</details>



This page details the implementation of managed connectors within Rakazo, specifically focusing on `ComposioConnector` [packages/adapters/src/composio-connector.ts]() and `PipedreamConnector` [packages/adapters/src/pipedream-connector.ts](). These connectors enable Rakazo agents to interact with a wide range of third-party services by providing a standardized interface for tool discovery, OAuth-based authentication, and tool execution. The page covers the connection catalog, OAuth flows (begin, complete, revoke), account labeling, lazy tool catalog loading, redaction for connector safety, and the emulators used for testing. It also touches upon the `PluginsOverlay` UI component [apps/web/src/pages/PluginsOverlay.tsx:72]() and its mobile equivalent [apps/mobile/app/integrations.tsx:77](), which allow users to manage these integrations.

## ComposioConnector

The `ComposioConnector` [packages/adapters/src/composio-connector.ts]() integrates with the Composio platform, which provides a unified API for various SaaS applications. It allows Rakazo agents to discover and utilize tools exposed by Composio.

### Implementation Details

The `ComposioConnector` implements the `ManagedConnectorProvider` interface [packages/adapters/src/composio-connector.ts:75-78](). Key functionalities include:

*   **Tool Mapping**: The `asConnectorTools` function [packages/adapters/src/composio-connector.ts:27-39]() converts raw tool definitions from Composio into Rakazo's `ConnectorTool` format. This involves extracting the tool name, description, and input schema.
*   **Catalog Management**: The `catalog` method retrieves a list of available Composio toolkits, leveraging `composioToolkitDirectory` [packages/adapters/src/composio-catalog-cache.js]() for caching and `mergeCatalogWithConnected` [packages/adapters/src/composio-catalog-cache.js]() to indicate which toolkits are already connected by the user.
*   **OAuth Flow**: The `begin`, `complete`, and `revoke` methods handle the OAuth 2.0 authorization code flow for connecting to Composio.
    *   `begin`: Initiates the OAuth flow, redirecting the user to Composio for authorization.
    *   `complete`: Handles the callback from Composio, exchanging the authorization code for an access token and establishing the connection.
    *   `revoke`: Disconnects a Composio account, invalidating its tokens.
*   **Tool Discovery**: The `discoverTools` method fetches the actual tools available for a connected Composio account. This is a "lazy" process, meaning tools are only loaded when needed, optimizing performance.
*   **Tool Execution**: The `execute` method dispatches calls to Composio tools using a `ComposioSession` [packages/adapters/src/composio-connector.ts:21]() to interact with the Composio API.
*   **Connection Reconciliation**: Functions like `needsLivePluginSync`, `mergeConnectedPlugins`, and `planLiveConnectionSync` [packages/adapters/src/composio-connector.ts:135-191]() are crucial for managing the state of connections, especially when multiple connections to the same provider exist or when connections are in a pending state. This ensures that the UI accurately reflects the user's connected accounts and handles concurrent catalog fetches gracefully [packages/testkit/src/connections.test.ts:76-119]().
*   **Session Key Generation**: `executeSessionKey` [packages/adapters/src/composio-connector.ts:110-126]() generates a unique key for a Composio session based on the active toolkits and connected accounts. This is used to manage Composio sessions efficiently.

### Composio Emulator

For testing purposes, `ComposioEmulator` [packages/adapters/src/composio-emulator.ts]() provides a mock implementation of the Composio API. This emulator allows for deterministic testing of connector behavior without relying on external services. It includes:

*   **Deterministic Catalog**: Serves a predefined catalog of connectors like Gmail, Google Calendar, GitHub, etc [packages/adapters/src/composio-emulator.ts:18-25]().
*   **Isolated Connection State**: Manages connection states per user, allowing for testing of multiple user scenarios and connection revocation [packages/adapters/src/composio-emulator.test.ts:56-73]().
*   **Mock Tool Implementations**: Provides mock implementations for common tools, such as Gmail's `GMAIL_FETCH_EMAILS` and `GMAIL_SEND_EMAIL` [packages/adapters/src/composio-emulator.ts:66-160](), enabling end-to-end testing of agent interactions with these tools [packages/adapters/src/composio-emulator.test.ts:172-198]().

```mermaid
graph TD
    subgraph "Code Entity Space"
        A["ComposioConnector"] --> B["asConnectorTools()"]
        A --> C["executeSessionKey()"]
        A --> D["planLiveConnectionSync()"]
        E["ComposioEmulator"] --> F["Composio SDK Mocks"]
    end

    subgraph "Natural Language Space"
        NL1["Tool Mapping & Schema Conversion"] -.-> B
        NL2["Session Key Generation"] -.-> C
        NL3["Connection Reconciliation"] -.-> D
        NL4["Testing & Mocking Environment"] -.-> E
    end

    style A fill:#fff,stroke:#333,stroke-width:2px
    style E fill:#fff,stroke:#333,stroke-width:2px
```
**Diagram: Composio Code Mapping**
Sources:
- [packages/adapters/src/composio-connector.ts]()
- [packages/adapters/src/composio-emulator.ts]()
- [packages/adapters/src/composio-emulator.test.ts]()
- [packages/testkit/src/connections.test.ts]()

---

## PipedreamConnector

The `PipedreamConnector` [packages/adapters/src/pipedream-connector.ts]() integrates with Pipedream, another platform for connecting to various APIs and services. It shares many similarities with `ComposioConnector` in its approach to managed integrations.

### Implementation Details

The `PipedreamConnector` implements `ManagedConnectorProvider` [packages/adapters/src/pipedream-connector.ts:98](). Key aspects include:

*   **Configuration**: `pipedreamConfigFromEnv` [packages/adapters/src/pipedream-connector.ts:46-56]() loads Pipedream configuration from environment variables, including client ID, client secret, project ID, and an identity secret for encryption.
*   **OAuth Flow**: Similar to Composio, it provides `begin`, `complete`, and `revoke` methods for managing OAuth connections to Pipedream applications [packages/adapters/src/pipedream-connector.ts:207-215](). It includes security checks to reject unsafe redirect URLs [packages/adapters/src/pipedream-connector.ts:85-96]().
*   **Tool Discovery and Execution**: It uses Pipedream's remote MCP (Message Control Protocol) endpoint to discover and execute tools via `listRemoteMcpTools` and `callRemoteMcpTool` [packages/adapters/src/pipedream-connector.ts:162-187]().
*   **Response Size Limits**: The connector enforces `MAX_PIPEDREAM_RESPONSE_BYTES` [packages/adapters/src/pipedream-connector.ts:28]() to prevent oversized responses from consuming excessive memory.

### ThirdPartyConnectorEmulator

The `ThirdPartyConnectorEmulator` [packages/adapters/src/third-party-connector-emulator.ts:26]() is a general-purpose emulator used for testing various third-party connectors, including Pipedream. It intercepts HTTP requests and provides mock responses.

*   **Pipedream Mocking**: It simulates Pipedream's OAuth token exchange, application catalog, and account management APIs [packages/adapters/src/third-party-connector-emulator.ts:81-134]().
*   **Request Recording**: It records all interactions, allowing tests to assert that the correct requests were made [packages/adapters/src/third-party-connector-emulator.ts:26]().

Sources:
- [packages/adapters/src/pipedream-connector.ts]()
- [packages/adapters/src/third-party-connector-emulator.ts]()
- [packages/adapters/src/pipedream-connector.test.ts]()

---

## Connection Catalog and OAuth Flows

The connection catalog is a central feature that allows users to browse and manage available integrations.

*   **`connections.catalog` RPC**: This RPC endpoint [apps/web/src/pages/PluginsOverlay.tsx:115]() is called by the frontend to retrieve a list of available connectors and their connection status.
*   **OAuth `begin`/`complete`/`revoke`**: These RPC methods facilitate the OAuth 2.0 authorization flow for managed connectors:
    *   `begin`: Initiates the OAuth process, generating an authorization URL and state token.
    *   `complete`: Handles the callback from the OAuth provider, exchanging the authorization code for an access token and creating a `Connection` record in the database.
    *   `revoke`: Deletes a `Connection` record and revokes the access token with the OAuth provider if applicable.

Sources:
- [apps/web/src/pages/PluginsOverlay.tsx]()
- [packages/testkit/src/connections.test.ts]()

---

## Account Labels & Installed Connectors

Users can assign custom labels to their connected accounts. When connecting multiple accounts for the same provider (e.g., two Gmail accounts), Rakazo automatically suggests a default label (e.g., "Gmail 1", "Gmail 2") [apps/web/src/pages/PluginsOverlay.tsx:69-71](). Users can then rename these labels [packages/testkit/src/connections.test.ts:154-159]().

The `PluginsOverlay` UI [apps/web/src/pages/PluginsOverlay.tsx:72]() and the mobile `Integrations` view [apps/mobile/app/integrations.tsx:77]() display installed connectors via `rpc.connections.list()` [apps/web/src/pages/PluginsOverlay.tsx:117]() and `rpc.capabilities.list()` [apps/web/src/pages/PluginsOverlay.tsx:116]().

Sources:
- [apps/web/src/pages/PluginsOverlay.tsx]()
- [apps/mobile/app/integrations.tsx]()
- [packages/testkit/src/connections.test.ts]()

---

## Lazy Tool Catalogs

To optimize performance and reduce initial load times, tool catalogs for managed connectors are loaded lazily. The detailed list of tools for a specific connector is only fetched when the user explicitly requests it (e.g., by clicking on a connector in the UI) [apps/web/src/pages/PluginsOverlay.tsx:164-180]().

Sources:
- [apps/web/src/pages/PluginsOverlay.tsx]()
- [apps/mobile/app/integrations.tsx]()

---

## Redaction and Connector Safety

Security is paramount for integrations. Rakazo implements several measures to ensure connector safety:

*   **Secret Redaction**: Sensitive information, such as API keys and access tokens, is redacted from logs and payloads to prevent accidental exposure [packages/adapters/src/connector-safety.ts:9-15]().
*   **Payload Redaction**: The `redactConnectorPayload` function recursively redacts secrets from tool execution results before they are returned to the agent or logged [packages/adapters/src/pipedream-connector.ts:200]().
*   **Secure URL Validation**: When dealing with external URLs (e.g., OAuth redirect URLs), strict validation is performed to ensure they use HTTPS and do not contain credentials [packages/adapters/src/pipedream-connector.ts:85-96]().
*   **Response Size Limits**: Responses from external services are capped to prevent denial-of-service attacks or excessive memory consumption [packages/adapters/src/pipedream-connector.ts:28]().

Sources:
- [packages/adapters/src/connector-safety.ts]()
- [packages/adapters/src/pipedream-connector.ts]()

---

## Emulators Used in Tests

Testing infrastructure utilizes various emulators to simulate external dependencies without external network calls:

*   **`ComposioEmulator`**: Mocks the Composio API for testing `ComposioConnector` [packages/adapters/src/composio-emulator.ts]().
*   **`ThirdPartyConnectorEmulator`**: A generic emulator for Pipedream, MCP, OpenAPI, and GraphQL services [packages/adapters/src/third-party-connector-emulator.ts:26]().
*   **`DestinationEmulator`**: Used in `CompositeConnector` tests to simulate a target for tool execution [packages/adapters/src/composio-connector.test.ts:154]().

Sources:
- [packages/adapters/src/composio-emulator.ts]()
- [packages/adapters/src/third-party-connector-emulator.ts]()
- [packages/adapters/src/composio-connector.test.ts]()

---

## PluginsOverlay UI

The `PluginsOverlay` React component [apps/web/src/pages/PluginsOverlay.tsx:72]() is the primary user interface for managing managed connectors, featuring search/filtering, connection status display, lazy tool discovery, OAuth triggers, and account management.

```mermaid
graph TD
    subgraph "UI Layer"
        PO["PluginsOverlay.tsx"] --> IS["IntegrationSetup.tsx"]
        MOB["integrations.tsx"]
    end

    subgraph "API RPC Layer"
        PO --> RPC1["rpc.connections.catalog()"]
        PO --> RPC2["rpc.connections.list()"]
        PO --> RPC3["rpc.connections.tools()"]
        MOB --> RPC1
        MOB --> RPC2
        MOB --> RPC3
    end

    subgraph "Adapter Layer"
        RPC1 --> CC["ComposioConnector & PipedreamConnector"]
        RPC2 --> DB[("Database Connections Table")]
        RPC3 --> CC
    end

    style PO fill:#fff,stroke:#333,stroke-width:2px
    style CC fill:#fff,stroke:#333,stroke-width:2px
```
**Diagram: PluginsOverlay UI and RPC Routing Architecture**
Sources:
- [apps/web/src/pages/PluginsOverlay.tsx]()
- [apps/mobile/app/integrations.tsx]()
- [packages/adapters/src/composio-connector.ts]()
- [packages/adapters/src/pipedream-connector.ts]()

---

