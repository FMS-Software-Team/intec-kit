# Model Catalog, Providers & OAuth

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/router.test.ts](apps/api/src/router.test.ts)
- [apps/web/e2e/integration-setup.spec.ts](apps/web/e2e/integration-setup.spec.ts)
- [apps/web/e2e/model-settings.spec.ts](apps/web/e2e/model-settings.spec.ts)
- [apps/web/e2e/onboarding-model-auto-skip.spec.ts](apps/web/e2e/onboarding-model-auto-skip.spec.ts)
- [apps/web/e2e/onboarding-model-labels.spec.ts](apps/web/e2e/onboarding-model-labels.spec.ts)
- [apps/web/e2e/onboarding-model-required.spec.ts](apps/web/e2e/onboarding-model-required.spec.ts)
- [apps/web/src/pages/ModelSettingsOverlay.tsx](apps/web/src/pages/ModelSettingsOverlay.tsx)
- [apps/web/src/pages/Onboarding.tsx](apps/web/src/pages/Onboarding.tsx)
- [packages/adapters/src/model-selection.test.ts](packages/adapters/src/model-selection.test.ts)
- [packages/adapters/src/model-selection.ts](packages/adapters/src/model-selection.ts)
- [packages/adapters/src/model-vision.test.ts](packages/adapters/src/model-vision.test.ts)
- [packages/adapters/src/model-vision.ts](packages/adapters/src/model-vision.ts)
- [packages/adapters/src/network-address.test.ts](packages/adapters/src/network-address.test.ts)
- [packages/adapters/src/network-address.ts](packages/adapters/src/network-address.ts)
- [packages/adapters/src/openai-compatible-url.test.ts](packages/adapters/src/openai-compatible-url.test.ts)
- [packages/adapters/src/openai-compatible-url.ts](packages/adapters/src/openai-compatible-url.ts)
- [packages/adapters/src/pi-codex-catalog.test.ts](packages/adapters/src/pi-codex-catalog.test.ts)
- [packages/adapters/src/pi-codex-catalog.ts](packages/adapters/src/pi-codex-catalog.ts)
- [packages/adapters/src/pi-models.test.ts](packages/adapters/src/pi-models.test.ts)
- [packages/adapters/src/pi-models.ts](packages/adapters/src/pi-models.ts)
- [packages/adapters/src/pi-oauth.test.ts](packages/adapters/src/pi-oauth.test.ts)
- [packages/adapters/src/pi-oauth.ts](packages/adapters/src/pi-oauth.ts)
- [packages/adapters/src/pi-openai-compatible-provider.test.ts](packages/adapters/src/pi-openai-compatible-provider.test.ts)
- [packages/adapters/src/pi-openai-compatible-provider.ts](packages/adapters/src/pi-openai-compatible-provider.ts)
- [packages/adapters/src/remote-mcp.test.ts](packages/adapters/src/remote-mcp.test.ts)
- [packages/adapters/src/remote-mcp.ts](packages/adapters/src/remote-mcp.ts)
- [packages/adapters/src/web-ssrf.test.ts](packages/adapters/src/web-ssrf.test.ts)
- [packages/adapters/src/web-ssrf.ts](packages/adapters/src/web-ssrf.ts)
- [packages/contracts/src/index.test.ts](packages/contracts/src/index.test.ts)
- [packages/db/src/model-credentials.test.ts](packages/db/src/model-credentials.test.ts)
- [packages/db/src/model-credentials.ts](packages/db/src/model-credentials.ts)

</details>



## Purpose and Scope
This page details Rakazo's model management architecture, covering the unified model catalog (`listPiCatalog`), custom OpenAI-compatible endpoints with SSRF and URL normalization guards, local providers, operator-declared vision modalities, deployment default models, device-code and auth-url OAuth logins via subscription providers, and encrypted model credential serialization/refresh workflows.

---

## 1. Unified Model Catalog & Default Models

The model catalog serves as the single source of truth for available LLMs, required authentication modes, pricing/billing descriptions, and reasoning capabilities.

### `listPiCatalog` & Catalog Generation
The catalog is built by wrapping underlying provider definitions from `@earendil-works/pi-ai` via `listPiCatalog()` in `packages/adapters/src/pi-models.ts`. It merges OpenAI-compatible catalog entries and local providers into a normalized list of `PiCatalogEntry` items [packages/adapters/src/pi-models.ts:13-27]().

```typescript
export type PiCatalogEntry = {
  provider: string;
  providerName: string;
  id: string;
  label: string;
  billing: string;
  auth: PiCatalogAuth;
  oauthLabel?: string;
  authHint?: string;
  subscription: boolean;
  signIn?: ModelOAuthSignInMode;
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  placeholder?: boolean;
};
```
*[packages/adapters/src/pi-models.ts:13-27]()*

### Alias Labeling and Upstream Markers
Upstream models often append markers like `latest` to alias IDs. The `catalogModelLabel` function normalizes these strings, distinguishing between auto-updating aliases and dated snapshots [packages/adapters/src/pi-models.ts:108-130]().

### Deployment Default Models via Environment Variables
Operators can pin a custom default model or provider using `PI_DEFAULT_MODEL` and `PI_DEFAULT_PROVIDER`. If an uncataloged model is specified for OpenRouter, `buildPiCatalog` prepends it dynamically [packages/adapters/src/pi-models.ts:76-94]().

### Natural Language Space to Code Entity Space: Catalog Discovery
```mermaid
graph TD
    UserQuery["UserSearchInput"] --> Matcher["catalogModelLabel()"]
    Matcher --> Catalog["listPiCatalog()"]
    Catalog --> Builder["buildPiCatalog()"]
    
    subgraph "NaturalLanguageSpace"
        UserQuery
    end

    subgraph "CodeEntitySpace"
        Matcher
        Catalog
        Builder
        ProviderRegistry["builtinModels()"]
        OpenAiCompat["registerOpenAiCompatibleCatalog()"]
        LocalProv["registerLocalProvider()"]
    end

    Builder --> ProviderRegistry
    Builder --> OpenAiCompat
    Builder --> LocalProv
```
*Sources: [packages/adapters/src/pi-models.ts:29-97](), [packages/adapters/src/pi-models.ts:108-130]()*

---

## 2. OpenAI-Compatible & Local Providers and URL Normalization

Rakazo supports any standard OpenAI-compatible completions endpoint alongside local development servers like Ollama, LM Studio, llama.cpp, or MLX.

### OpenAI-Compatible Provider & URL Security
Defined in `packages/adapters/src/pi-openai-compatible-provider.ts` and `packages/adapters/src/openai-compatible-url.ts`, the OpenAI-compatible provider handles arbitrary base URLs (`OPENAI_COMPATIBLE_PROVIDER_ID`) [packages/adapters/src/pi-openai-compatible-provider.ts:27](). 
- **URL Normalization & Guards**: `normalizeOpenAiCompatibleBaseUrl` validates absolute HTTP(S) URLs and automatically appends `/v1` if no version root is present [packages/adapters/src/openai-compatible-url.ts:13-33](). `assertAllowedOpenAiCompatibleUrl` blocks cloud metadata endpoints, link-local scopes, and public hosts unless `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=1` is set [packages/adapters/src/openai-compatible-url.ts:66-120](). `assertHttpsForKeyedOpenAiCompatibleUrl` mandates HTTPS whenever an API key is provided for public endpoints [packages/adapters/src/openai-compatible-url.ts:79-90]().
- **Custom Fetch Dispatcher**: `createOpenAiCompatibleFetch` and `createOpenAiCompatibleLookup` wrap undici `Agent` instances with custom address-checked DNS lookups to protect against Server-Side Request Forgery (SSRF) [packages/adapters/src/pi-openai-compatible-provider.ts:113-187]().

### Local Provider
The local provider is configured via environment variables and registered through `registerLocalProvider` in `packages/adapters/src/pi-local-provider.ts` to host local endpoints securely without exposing external telemetry.

*Sources: [packages/adapters/src/pi-openai-compatible-provider.ts:1-187](), [packages/adapters/src/openai-compatible-url.ts:1-120]()*

---

## 3. Modalities & Vision Support

Because self-configured endpoints (`local` and `openai-compatible`) default to text-only input modalities for safety, Rakazo provides an explicit override mechanism for multi-modal endpoints [packages/adapters/src/model-vision.ts:1-19]().

### Operator-Declared Vision Models
Operators declare vision-capable model IDs via environment variables:
- `RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS` [packages/adapters/src/pi-openai-compatible-provider.ts:37]()
- `RAKAZO_LOCAL_VISION_MODELS`

The `declaredVisionModelIds` helper parses comma-separated lists into a `ReadonlySet<string>` [packages/adapters/src/pi-openai-compatible-provider.ts:39-41](). When a model ID is present in this set or explicitly configured, `modelAcceptsImageInput` returns true, enabling screenshot-returning computer tools through `filterImageReturningComputerTools` [packages/adapters/src/model-vision.ts:21-110]().

*Sources: [packages/adapters/src/model-vision.ts:1-110](), [packages/adapters/src/pi-openai-compatible-provider.ts:36-41]()*

---

## 4. Device-Code OAuth & Credential Lifecycle

For consumer-grade subscription models, Rakazo implements interactive sign-in workflows without manual token handling.

### Subscription Sign-In Providers
Supported device-code and auth-url flows are mapped in `SUBSCRIPTION_SIGN_IN_PROVIDERS` (`packages/adapters/src/pi-oauth.ts`) [packages/adapters/src/pi-oauth.ts:35-70]():
1. `openai-codex`: ChatGPT Plus/Pro (`device-code`) [packages/adapters/src/pi-oauth.ts:44-50]()
2. `github-copilot`: GitHub Copilot (`device-code`) [packages/adapters/src/pi-oauth.ts:51-56]()
3. `xai`: SuperGrok or X Premium (`device-code`) [packages/adapters/src/pi-oauth.ts:57-62]()
4. `anthropic`: Claude Pro/Max (`auth-url` manual code paste) [packages/adapters/src/pi-oauth.ts:63-70]()

### Natural Language Space to Code Entity Space: OAuth Authentication
```mermaid
graph TD
    UserIntent["UserSubscriptionSignIn"] --> ApiCall["rpc.models.beginOAuth()"]
    ApiCall --> Manager["PiOAuthLogins.begin()"]
    Manager --> SubProvider["SUBSCRIPTION_SIGN_IN_PROVIDERS"]
    
    subgraph "NaturalLanguageSpace"
        UserIntent
    end

    subgraph "CodeEntitySpace"
        ApiCall
        Manager
        SubProvider
        OAuthCred["OAuthCredential"]
        TokenRefresh["resolveModelApiKey()"]
    end

    Manager --> OAuthCred
    OAuthCred --> TokenRefresh
```
*Sources: [packages/adapters/src/pi-oauth.ts:35-120]()*

---

## 5. Encrypted Credentials & Secret Storage

Model secrets—whether raw API keys, OAuth credential JSON objects, or custom OpenAI-compatible connection specs—are serialized and persisted securely via `EncryptedSecretStore` [packages/adapters/src/pi-openai-compatible-provider.test.ts:95-138]().

### Serialization
The `StoredModelSecret` discriminated union represents stored credentials [packages/adapters/src/pi-oauth.ts:59-72]():
- `{ kind: "api_key"; key: string }`
- `{ kind: "oauth"; credential: OAuthCredential }`
- `{ kind: "openai_compatible"; baseUrl: string; apiKey?: string; reasoning?: boolean; thinkingLevel?: ThinkingLevel | null }`

Functions `parseModelSecret` and `serializeModelSecret` handle round-trip JSON parsing and fallback plaintext API key handling [packages/adapters/src/pi-oauth.ts:129-197]().

### Token Refresh & Persistence
Before executing runs, `resolveModelApiKey` checks credential validity and expiration. If an OAuth token's expiration is within `MIN_OAUTH_VALIDITY_MS` (5 minutes), `resolveModelApiKey` automatically invokes `oauth.refresh()` and persists the rotated credential via the provided `persist` callback [packages/adapters/src/pi-oauth.ts:72-118]().

*Sources: [packages/adapters/src/pi-oauth.ts:59-197](), [packages/adapters/src/pi-openai-compatible-provider.test.ts:95-138]()*

---

