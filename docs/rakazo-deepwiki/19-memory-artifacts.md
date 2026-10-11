# Memory & Artifacts

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/artifacts.ts](apps/api/src/artifacts.ts)
- [apps/api/src/persist-memory-provider-config.test.ts](apps/api/src/persist-memory-provider-config.test.ts)
- [apps/mobile/app/artifact.tsx](apps/mobile/app/artifact.tsx)
- [apps/mobile/app/artifacts.tsx](apps/mobile/app/artifacts.tsx)
- [apps/mobile/components/sandboxed-html-preview.tsx](apps/mobile/components/sandboxed-html-preview.tsx)
- [apps/mobile/lib/artifact-file.test.ts](apps/mobile/lib/artifact-file.test.ts)
- [apps/mobile/lib/artifact-file.ts](apps/mobile/lib/artifact-file.ts)
- [apps/mobile/lib/artifact-open.ts](apps/mobile/lib/artifact-open.ts)
- [apps/mobile/lib/artifacts.test.ts](apps/mobile/lib/artifacts.test.ts)
- [apps/mobile/lib/artifacts.ts](apps/mobile/lib/artifacts.ts)
- [apps/mobile/lib/pick-attachments.test.ts](apps/mobile/lib/pick-attachments.test.ts)
- [apps/web/e2e/stuck-work.spec.ts](apps/web/e2e/stuck-work.spec.ts)
- [packages/adapters/src/expo-push.test.ts](packages/adapters/src/expo-push.test.ts)
- [packages/adapters/src/expo-push.ts](packages/adapters/src/expo-push.ts)
- [packages/adapters/src/memory-provider-factory.test.ts](packages/adapters/src/memory-provider-factory.test.ts)
- [packages/adapters/src/memory-provider-factory.ts](packages/adapters/src/memory-provider-factory.ts)
- [packages/adapters/src/stuck-work.test.ts](packages/adapters/src/stuck-work.test.ts)
- [packages/adapters/src/stuck-work.ts](packages/adapters/src/stuck-work.ts)
- [packages/adapters/src/supermemory-client.test.ts](packages/adapters/src/supermemory-client.test.ts)
- [packages/adapters/src/supermemory-client.ts](packages/adapters/src/supermemory-client.ts)
- [packages/adapters/src/supermemory-memory-provider.test.ts](packages/adapters/src/supermemory-memory-provider.test.ts)
- [packages/adapters/src/supermemory-memory-provider.ts](packages/adapters/src/supermemory-memory-provider.ts)
- [packages/adapters/src/thread-artifacts.test.ts](packages/adapters/src/thread-artifacts.test.ts)
- [packages/adapters/src/thread-artifacts.ts](packages/adapters/src/thread-artifacts.ts)
- [packages/contracts/src/attachments.ts](packages/contracts/src/attachments.ts)
- [packages/core/src/attachments.test.ts](packages/core/src/attachments.test.ts)
- [packages/core/src/attachments.ts](packages/core/src/attachments.ts)
- [packages/testkit/src/attachments.test.ts](packages/testkit/src/attachments.test.ts)

</details>



## Purpose & Scope
This page details the memory management, long-term memory providers, artifact storage architecture, file attachment parsing, preview pipelines, and push notification delivery systems in Rakazo. It covers how bots recall historical context via Supermemory or Markdown stores, how workspace and bot memory scopes are configured and persisted, how file and image artifacts are stored securely on disk with V8-safe base64 handling, and how mobile devices receive background push notifications via Expo.

---

## 1. Memory Providers, Scopes & Configuration Persistence

Rakazo supports pluggable long-term memory providers to allow persistent AI teammates to recall facts across conversation threads. The primary external provider is Supermemory, supported alongside local Markdown memory stores.

### Memory Provider Factory & Configuration
Memory providers are instantiated through a factory pattern that reads space-level settings and retrieves encrypted API credentials from the secret store.

- `packages/adapters/src/memory-provider-factory.ts` — Instantiates memory store implementations based on space configurations.
- `apps/api/src/memory-provider-config.ts` — Handles validation, permission checks, and database persistence for space memory configurations.
- `packages/adapters/src/supermemory-client.ts` — Provides low-level HTTP integration with Supermemory API endpoints (`/v4/search`, `/v4/memories`, `/v3/container-tags`) [packages/adapters/src/supermemory-client.ts:20-40]().
- `packages/adapters/src/supermemory-memory-provider.ts` — Adapts the Supermemory client to the agent memory interface [packages/adapters/src/supermemory-memory-provider.ts:167-173]().

The following diagram maps natural language configuration actions to their corresponding code entities in the codebase:

```mermaid
graph TD
    UserAction["UserConfiguresSupermemoryProvider"] --> API["persistMemoryProviderConfig\n(apps/api/src/memory-provider-config.ts)"]
    API --> Parse["parseSupermemoryBaseUrl\n(packages/adapters/src/supermemory-client.ts)"]
    Parse --> Factory["MemoryProviderFactory\n(packages/adapters/src/memory-provider-factory.ts)"]
    Factory --> Provider["SupermemoryMemoryProvider\n(packages/adapters/src/supermemory-memory-provider.ts)"]
    Provider --> Search["searchSupermemory\n(packages/adapters/src/supermemory-client.ts)"]

    classDef default stroke:#000,fill:none;
```
*Sources: `apps/api/src/memory-provider-config.ts` [apps/api/src/persist-memory-provider-config.test.ts:1](), `packages/adapters/src/memory-provider-factory.ts` [packages/adapters/src/supermemory-client.ts:48-63]()*

### Memory Scopes
Memories and container tags are organized into isolation scopes:
- **`isolated`**: Container tags are scoped per bot, preventing separate bots within the same workspace from accessing each other's recalled facts [packages/adapters/src/supermemory-memory-provider.ts:181-185]().
- **`shared`**: Container tags span the workspace or group, allowing team bots to share unified context.

Security validations reject ambiguous Supermemory base URLs (such as those containing credentials, query strings, or fragments) before executing transport calls [packages/adapters/src/supermemory-client.ts:48-63]().

*Sources: `packages/adapters/src/supermemory-client.ts` [packages/adapters/src/supermemory-client.ts:48-63](), `packages/adapters/src/supermemory-memory-provider.ts` [packages/adapters/src/supermemory-memory-provider.ts:181-185]()*, `apps/api/src/memory-provider-config.ts` [apps/api/src/persist-memory-provider-config.test.ts:1-406]()

---

## 2. Artifact Storage & Local Storage Engine

Generated files, tool outputs, and uploaded user attachments are managed as **Artifacts**. Artifact bytes are persisted using content-addressable or UUID-based local storage.

### `LocalArtifactStore`
The `LocalArtifactStore` class implements the `ArtifactStore` interface to save binary payloads to disk within space-isolated directories [apps/api/src/artifacts.ts:47-76]().

| Method | Role | Cited File |
| :--- | :--- | :--- |
| `put(artifact, context)` | Generates a `randomUUID()`, creates space directories with `mkdir`, and writes binary handles atomically with `O_EXCL` flags [apps/api/src/artifacts.ts:47-50](). | `apps/api/src/artifacts.ts` |
| `get(id, context)` | Opens and reads artifact files from disk using O_NOFOLLOW security constraints [apps/api/src/artifacts.ts:174-177](). | `apps/api/src/artifacts.ts` |
| `remove(id, context)` | Deletes artifact files from the space storage path [apps/api/src/artifacts.ts:78-78](). | `apps/api/src/artifacts.ts` |

The data flow for writing binary artifacts to local disk maps user or agent upload intentions to concrete filesystem operations:

```mermaid
graph TD
    UploadAction["UserOrAgentUploadsFileBytes"] --> Store["LocalArtifactStore.put\n(apps/api/src/artifacts.ts)"]
    Store --> Mkdir["mkdir\n(spaceId directory)"]
    Mkdir --> Open["open\n(O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW)"]
    Open --> Write["handle.writeFile\n(artifact.bytes)"]

    classDef default stroke:#000,fill:none;
```
*Sources: `apps/api/src/artifacts.ts` [apps/api/src/artifacts.ts:47-78]()*, `packages/adapters/src/expo-push.ts` [packages/adapters/src/expo-push.ts:175-187]()

---

## 3. Attachments, Parsing & Safe Base64 Decoding

User-uploaded files and agent-generated artifacts undergo strict MIME-type checking, base64 decoding validation, and structured block conversion.

### Core Attachment Utilities & V8 Stack-Overflow Protection
- `packages/core/src/attachments.ts` — Validates attachment sizes, decodes base64 strings, infers MIME types from file extensions, and formats message blocks for agent history ingestion [packages/core/src/attachments.ts:35-125]().
- `apps/mobile/lib/artifact-open.ts` — Manages mobile artifact caching, reading text/binary blocks, and sharing files via native extensions [apps/mobile/lib/artifact-open.ts:11-51]().

To prevent V8 stack overflows when decoding large attachments (up to the 10 MiB limit, expanding to ~13.3 MiB in base64), Rakazo avoids grouped-repetition regexes over entire strings (`/^(?:[A-Za-z0-9+/]{4})*(...)?$/`), using flat scalar checks instead [packages/core/src/attachments.ts:27-33]().

```typescript
function isWellFormedBase64(value: string): boolean {
  const paddingMatch = /={1,2}$/.exec(value);
  const paddingLength = paddingMatch ? paddingMatch[0].length : 0;
  const body = paddingLength > 0 ? value.slice(0, value.length - paddingLength) : value;
  if (body.includes("=")) return false;
  return /^[A-Za-z0-9+/]*$/.test(body);
}
```
*[packages/core/src/attachments.ts:27-33]()*

*Sources: `packages/core/src/attachments.ts` [packages/core/src/attachments.ts:27-55](), `packages/core/src/attachments.test.ts` [packages/core/src/attachments.test.ts:27-41]()*, `apps/mobile/lib/artifact-open.ts` [apps/mobile/lib/artifact-open.ts:11-51]()

---

## 4. Artifact Previews & Knowledge UI

Bot memory documents and user-facing artifact previews are rendered through dedicated React components and verified via end-to-end test suites.

- `apps/mobile/app/artifacts.tsx` — Renders the artifact library screen for mobile spaces.
- `apps/mobile/components/sandboxed-html-preview.tsx` — Renders sandboxed HTML and rich media preview components on mobile devices.
- `packages/adapters/src/thread-artifacts.ts` — Materializes current-turn attachments into bot workspaces and compiles instructions [packages/adapters/src/thread-artifacts.ts:11-133]().

```mermaid
graph TD
    subgraph "Mobile UI Layer"
        ArtScreen["artifacts.tsx\n(apps/mobile/app/artifacts.tsx)"] --> Preview["SandboxedHtmlPreview\n(apps/mobile/components/sandboxed-html-preview.tsx)"]
        Preview --> Open["openMobileArtifact\n(apps/mobile/lib/artifact-open.ts)"]
    end
    subgraph "Adapter Layer"
        Adapters["materializeCurrentTurnFiles\n(packages/adapters/src/thread-artifacts.ts)"] --> Sandbox["sandbox.writeFile"]
    end

    classDef default stroke:#000,fill:none;
```
*Sources: `apps/mobile/app/artifacts.tsx` [apps/mobile/app/artifacts.tsx:1](), `apps/mobile/components/sandboxed-html-preview.tsx` [apps/mobile/components/sandboxed-html-preview.tsx:1](), `packages/adapters/src/thread-artifacts.ts` [packages/adapters/src/thread-artifacts.ts:11-133]()`*

---

## 5. Push Notifications

Mobile devices (running the Expo / React Native client) receive background notifications for events like task completions, errors, or takeover requests via `ExpoPushProvider`.

### `ExpoPushProvider` Implementation
- `packages/adapters/src/expo-push.ts` — Implements `NotificationProvider` to send push payloads to Expo's push service endpoint (`https://exp.host/--/api/v2/push/send`) [packages/adapters/src/expo-push.ts:8-13]().
- Push tokens are persisted securely per user ID under the data directory with strict `0o600` permissions and symlink-following protections (`O_NOFOLLOW`) [packages/adapters/src/expo-push.ts:57-69]().

| Security / Robustness Feature | Implementation Details | Cited File |
| :--- | :--- | :--- |
| **Token File Permissions** | Enforces `0o600` mode on push token text files to prevent unprivileged access [packages/adapters/src/expo-push.test.ts:58-68](). | `packages/adapters/src/expo-push.ts` |
| **Symlink Protection** | Uses `O_NOFOLLOW` when opening token files to prevent symlink traversal attacks [packages/adapters/src/expo-push.ts:59-65](). | `packages/adapters/src/expo-push.ts` |
| **Response Size Capping** | Caps push responses to 64 KiB (`MAX_EXPO_PUSH_RESPONSE_BYTES`) using body capping [packages/adapters/src/expo-push.ts:17-17](). | `packages/adapters/src/expo-push.ts` |

```mermaid
graph TD
    subgraph "Notification Dispatch"
        EP["ExpoPushProvider\n(packages/adapters/src/expo-push.ts)"] --> LT["loadPushToken\n(O_NOFOLLOW check)"]
        LT --> Fetch["fetch\n(https://exp.host/--/api/v2/push/send)"]
        Fetch --> RBC["readBodyCapped\n(MAX_EXPO_PUSH_RESPONSE_BYTES)"]
    end

    classDef default stroke:#000,fill:none;
```
*Sources: `packages/adapters/src/expo-push.ts` [packages/adapters/src/expo-push.ts:1-69](), `packages/adapters/src/expo-push.test.ts` [packages/adapters/src/expo-push.test.ts:58-86]()`*

---

