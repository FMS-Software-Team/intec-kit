# MCP Servers, OpenAPI & GraphQL Tool Sources

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/web/e2e/mcp-oauth.spec.ts](apps/web/e2e/mcp-oauth.spec.ts)
- [apps/web/src/pages/McpOAuthCallback.tsx](apps/web/src/pages/McpOAuthCallback.tsx)
- [apps/web/src/pages/McpServersOverlay.tsx](apps/web/src/pages/McpServersOverlay.tsx)
- [packages/adapters/src/mcp-connector.test.ts](packages/adapters/src/mcp-connector.test.ts)
- [packages/adapters/src/mcp-connector.ts](packages/adapters/src/mcp-connector.ts)
- [packages/adapters/src/mcp-oauth.test.ts](packages/adapters/src/mcp-oauth.test.ts)
- [packages/adapters/src/mcp-oauth.ts](packages/adapters/src/mcp-oauth.ts)
- [packages/adapters/src/mcp-origin-fallback.test.ts](packages/adapters/src/mcp-origin-fallback.test.ts)
- [packages/adapters/src/mcp-transport.test.ts](packages/adapters/src/mcp-transport.test.ts)
- [packages/adapters/src/mcp-transport.ts](packages/adapters/src/mcp-transport.ts)
- [packages/adapters/src/network-address.test.ts](packages/adapters/src/network-address.test.ts)
- [packages/adapters/src/network-address.ts](packages/adapters/src/network-address.ts)
- [packages/adapters/src/openai-compatible-url.test.ts](packages/adapters/src/openai-compatible-url.test.ts)
- [packages/adapters/src/openai-compatible-url.ts](packages/adapters/src/openai-compatible-url.ts)
- [packages/adapters/src/pi-openai-compatible-provider.test.ts](packages/adapters/src/pi-openai-compatible-provider.test.ts)
- [packages/adapters/src/pi-openai-compatible-provider.ts](packages/adapters/src/pi-openai-compatible-provider.ts)
- [packages/adapters/src/remote-mcp.test.ts](packages/adapters/src/remote-mcp.test.ts)
- [packages/adapters/src/remote-mcp.ts](packages/adapters/src/remote-mcp.ts)
- [packages/adapters/src/secrets-model-visibility-conformance.test.ts](packages/adapters/src/secrets-model-visibility-conformance.test.ts)
- [packages/adapters/src/serenity-client.test.ts](packages/adapters/src/serenity-client.test.ts)
- [packages/adapters/src/serenity-client.ts](packages/adapters/src/serenity-client.ts)
- [packages/adapters/src/undici-fetch.test.ts](packages/adapters/src/undici-fetch.test.ts)
- [packages/adapters/src/undici-fetch.ts](packages/adapters/src/undici-fetch.ts)
- [packages/adapters/src/web-ssrf.test.ts](packages/adapters/src/web-ssrf.test.ts)
- [packages/adapters/src/web-ssrf.ts](packages/adapters/src/web-ssrf.ts)
- [packages/contracts/src/mcp.ts](packages/contracts/src/mcp.ts)

</details>



This page details the implementation of various tool sources within Rakazo, focusing on Model Context Protocol (MCP) servers, OpenAPI specifications, and GraphQL APIs. It covers transport mechanisms for MCP, the OAuth authentication flow, remote MCP server handling, GraphQL and OpenAPI connectors, the user interface for managing MCP servers, approval mechanisms for tools, and Server-Side Request Forgery (SSRF) guards for keyless HTTP tools.

Sources:
- [packages/adapters/src/mcp-connector.ts:2]()
- [packages/adapters/src/mcp-transport.ts:1-180]()

## MCP Connector and Transports

The Model Context Protocol (MCP) allows Rakazo to integrate with external services exposing capabilities as tools. The `McpConnector` class [packages/adapters/src/mcp-connector.ts:86]() discovers and executes tools provided by MCP servers.

MCP servers can communicate with Rakazo using different transports:
*   **Streamable HTTP**: Primary remote transport [packages/adapters/src/mcp-transport.ts:8]() using HTTP for request-response communication.
*   **SSE (Server-Sent Events)**: Fallback remote transport [packages/adapters/src/mcp-transport.ts:3]().
*   **Stdio**: Local MCP servers using standard input/output [packages/adapters/src/mcp-transport.ts:5-7]().

The `validateUrl` function [packages/adapters/src/mcp-transport.ts:79-96]() enforces strict security policies on remote endpoints, checking maximum URL length, prohibiting credentials or fragments, requiring HTTPS (with local loopback exceptions), and validating host allowlists. The `secureFetch` function [packages/adapters/src/mcp-transport.ts:99-170]() filters request headers, strips local credentials unless explicitly permitted, and rejects unverified redirects.

### Diagram: MCP Connection and Transport Seam (Code Entity Mapping)

```mermaid
graph TD
    A["User Space: Bot Tool Discovery"] --> B["McpConnector (packages/adapters/src/mcp-connector.ts)"]
    B --> C["McpSession (packages/adapters/src/mcp-transport.ts)"]
    C --> D["validateUrl (packages/adapters/src/mcp-transport.ts:79)"]
    D --> E["secureFetch (packages/adapters/src/mcp-transport.ts:99)"]
    E --> F["StreamableHTTPClientTransport (packages/adapters/src/mcp-transport.ts:8)"]
    E --> G["SSEClientTransport (packages/adapters/src/mcp-transport.ts:3)"]
    C --> H["StdioClientTransport (packages/adapters/src/mcp-transport.ts:5-7)"]
    F --> I["Remote MCP Server"]
    G --> I
    H --> J["Local Stdio Process"]
```
Sources:
- [packages/adapters/src/mcp-connector.ts:86]()
- [packages/adapters/src/mcp-transport.ts:3]()
- [packages/adapters/src/mcp-transport.ts:5-7]()
- [packages/adapters/src/mcp-transport.ts:8]()
- [packages/adapters/src/mcp-transport.ts:79-96]()
- [packages/adapters/src/mcp-transport.ts:99-170]()

## MCP OAuth Flow and Callback Page

MCP servers can require OAuth for authentication, managed via `McpOAuthBroker` and `StoredMcpOAuthProvider` [packages/adapters/src/mcp-oauth.test.ts:3-6](). 

When a user initiates authentication, the `mcp/oauth/begin` RPC endpoint returns an authorization URL opened in a popup window. The `McpOAuthCallback` page extracts parameters and communicates with the `mcp/oauth/complete` RPC endpoint to exchange codes for secure tokens.

### Diagram: MCP OAuth Sequence Flow

```mermaid
sequenceDiagram
    participant User
    participant WebUI as "McpServersOverlay (apps/web/src/pages/McpServersOverlay.tsx)"
    participant APIServer as "Rakazo API Server"
    participant CallbackPage as "McpOAuthCallback Page"
    participant OAuthProvider as "External OAuth Provider"

    User->>WebUI: Click "Connect OAuth"
    WebUI->>APIServer: RPC call: mcp/oauth/begin
    APIServer-->>WebUI: authorizationUrl, sessionId
    WebUI->>User: Open popup window
    User->>OAuthProvider: Authorize application
    OAuthProvider->>CallbackPage: Redirect with code & state
    CallbackPage->>APIServer: RPC call: mcp/oauth/complete
    APIServer-->>CallbackPage: Token exchange success
    CallbackPage->>WebUI: Broadcast channel notification (MCP_OAUTH_CHANNEL)
    WebUI->>User: Display "OAuth connected"
```
Sources:
- [packages/adapters/src/mcp-oauth.test.ts:3-6]()
- [apps/web/src/pages/McpServersOverlay.tsx]()
- [apps/web/src/pages/McpOAuthCallback.tsx]()

## Remote MCP

Remote MCP servers expose tools over HTTP/HTTPS, configured via `RemoteMcpOptions` [packages/adapters/src/remote-mcp.ts:40-44](). The function `listRemoteMcpTools` [packages/adapters/src/remote-mcp.ts:54-77]() paginates tool definitions while enforcing strict limits (`MAX_MCP_TOOLS` and `MAX_MCP_PAGES`) [packages/adapters/src/remote-mcp.ts:23-24](). Tool execution is performed by `callRemoteMcpTool` [packages/adapters/src/remote-mcp.ts:79-96]().

Sources:
- [packages/adapters/src/remote-mcp.ts:23-24]()
- [packages/adapters/src/remote-mcp.ts:40-44]()
- [packages/adapters/src/remote-mcp.ts:54-77]()
- [packages/adapters/src/remote-mcp.ts:79-96]()

## GraphQL and OpenAPI Connectors

Installed connectors handle GraphQL APIs and OpenAPI specifications through installed connector providers.

*   **GraphQL**: Validated and executed via `executeGraphqlOperation`.
*   **OpenAPI**: Validated using configuration schemas, mapping operations directly to executable `ConnectorTool` entries.

### Diagram: Tool Source Dispatch and Code Entities

```mermaid
graph TD
    A["AdapterContext"] --> B["InstalledConnectorProvider"]
    B --> C{"Install Kind"}
    C -- "mcp" --> D["listRemoteMcpTools (packages/adapters/src/remote-mcp.ts:54)"]
    C -- "graphql" --> E["executeGraphqlOperation"]
    C -- "api" --> F["ApiConfigSchema & Operations"]
    D --> G["ConnectorTool[]"]
    E --> G
    F --> G
```
Sources:
- [packages/adapters/src/remote-mcp.ts:54-77]()

## McpServersOverlay UI

The `McpServersOverlay` component [apps/web/src/pages/McpServersOverlay.tsx]() provides the web administrative interface for configuring MCP servers, setting up transport modes (Streamable HTTP, SSE, Stdio), managing bot tool assignments, and triggering OAuth flows via `BroadcastChannel` communication.

Sources:
- [apps/web/src/pages/McpServersOverlay.tsx]()

## Approvals for MCP Tools

Tool execution involves validating bot assignments and permissions. The `McpConnector` checks `allowAllTools` against `allowedTools` configurations [packages/adapters/src/mcp-connector.ts:143-171](). Furthermore, `allowlistDrift` detects discrepancies between server-advertised tools and bot-assigned tool filters [packages/adapters/src/mcp-connector.ts:53-64]().

Sources:
- [packages/adapters/src/mcp-connector.ts:53-64]()
- [packages/adapters/src/mcp-connector.ts:143-171]()

## SSRF Guards for Keyless HTTP Tools

All outbound HTTP requests made by keyless tool sources (OpenAPI, GraphQL, and remote MCP) are protected by SSRF guards in `web-ssrf.ts` [packages/adapters/src/web-ssrf.ts:1-43]() and `network-address.ts`. 

Key security measures include:
*   `assertSafeWebUrl` [packages/adapters/src/web-ssrf.ts:48-76](): Validates protocol (`http:` / `https:` only), blocks embedded credentials, and rejects private hostnames via `isBlockedHostname` [packages/adapters/src/web-ssrf.ts:78-92]().
*   `createAddressCheckedLookup`: Custom DNS resolver guarding against DNS rebinding by inspecting resolved IP addresses.
*   `fetchSafeWebText` [packages/adapters/src/web-ssrf.ts:96-102](): Manages strict timeouts, maximum response size boundaries (`maxBytes`), and re-validates redirect targets.

Sources:
- [packages/adapters/src/web-ssrf.ts:1-43]()
- [packages/adapters/src/web-ssrf.ts:48-76]()
- [packages/adapters/src/web-ssrf.ts:78-92]()
- [packages/adapters/src/web-ssrf.ts:96-102]()

---

