# Mobile Home, Bots & Settings Screens

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/app/group-settings.tsx](apps/mobile/app/group-settings.tsx)
- [apps/mobile/app/new-group.tsx](apps/mobile/app/new-group.tsx)
- [apps/mobile/app/new-space.tsx](apps/mobile/app/new-space.tsx)
- [apps/mobile/app/new.tsx](apps/mobile/app/new.tsx)
- [apps/mobile/components/app-mark.tsx](apps/mobile/components/app-mark.tsx)
- [apps/mobile/components/connector-icon.tsx](apps/mobile/components/connector-icon.tsx)
- [apps/mobile/components/images.d.ts](apps/mobile/components/images.d.ts)
- [apps/mobile/components/settings-group.tsx](apps/mobile/components/settings-group.tsx)
- [apps/mobile/lib/account-delete.test.ts](apps/mobile/lib/account-delete.test.ts)
- [apps/mobile/lib/ai-consent.test.ts](apps/mobile/lib/ai-consent.test.ts)
- [apps/mobile/lib/ai-consent.ts](apps/mobile/lib/ai-consent.ts)
- [apps/mobile/lib/ai-data-sharing.test.ts](apps/mobile/lib/ai-data-sharing.test.ts)
- [apps/mobile/lib/ai-data-sharing.ts](apps/mobile/lib/ai-data-sharing.ts)
- [apps/mobile/lib/app-mark.test.tsx](apps/mobile/lib/app-mark.test.tsx)
- [apps/mobile/lib/delete-account-prompt.test.ts](apps/mobile/lib/delete-account-prompt.test.ts)
- [apps/mobile/lib/delete-account-prompt.ts](apps/mobile/lib/delete-account-prompt.ts)
- [apps/mobile/lib/i18n.test.ts](apps/mobile/lib/i18n.test.ts)
- [apps/mobile/lib/inbox-spaces.test.ts](apps/mobile/lib/inbox-spaces.test.ts)
- [apps/mobile/lib/inbox-spaces.ts](apps/mobile/lib/inbox-spaces.ts)
- [apps/mobile/lib/integrations-cache.test.ts](apps/mobile/lib/integrations-cache.test.ts)
- [apps/mobile/lib/integrations-cache.ts](apps/mobile/lib/integrations-cache.ts)
- [apps/mobile/lib/integrations-screen.test.tsx](apps/mobile/lib/integrations-screen.test.tsx)
- [apps/mobile/lib/models-feedback.test.ts](apps/mobile/lib/models-feedback.test.ts)
- [apps/mobile/lib/models-screen.test.ts](apps/mobile/lib/models-screen.test.ts)
- [apps/mobile/lib/native-contrast.test.tsx](apps/mobile/lib/native-contrast.test.tsx)
- [apps/mobile/lib/native.ts](apps/mobile/lib/native.ts)
- [apps/mobile/lib/search-destination.ts](apps/mobile/lib/search-destination.ts)
- [apps/mobile/lib/search-list.test.ts](apps/mobile/lib/search-list.test.ts)
- [apps/mobile/lib/search-list.ts](apps/mobile/lib/search-list.ts)
- [apps/mobile/lib/search.test.ts](apps/mobile/lib/search.test.ts)
- [apps/mobile/lib/session.test.ts](apps/mobile/lib/session.test.ts)
- [apps/mobile/lib/session.ts](apps/mobile/lib/session.ts)
- [apps/mobile/lib/settings-group.test.tsx](apps/mobile/lib/settings-group.test.tsx)
- [apps/mobile/lib/text-scale.test.ts](apps/mobile/lib/text-scale.test.ts)
- [apps/mobile/lib/text-scale.ts](apps/mobile/lib/text-scale.ts)
- [apps/mobile/lib/theme.test.ts](apps/mobile/lib/theme.test.ts)
- [apps/mobile/lib/theme.ts](apps/mobile/lib/theme.ts)
- [apps/mobile/lib/thread-jump.test.ts](apps/mobile/lib/thread-jump.test.ts)
- [apps/mobile/lib/thread-jump.ts](apps/mobile/lib/thread-jump.ts)
- [packages/adapters/src/ai-consent.test.ts](packages/adapters/src/ai-consent.test.ts)
- [packages/adapters/src/ai-consent.ts](packages/adapters/src/ai-consent.ts)
- [packages/contracts/src/ai-consent.ts](packages/contracts/src/ai-consent.ts)

</details>



This page details the implementation of the mobile application's core user interface (`apps/mobile`), including the home screen, bot list, sign-in and authentication routing, bot creation and settings, models, AI consent, integrations, account management, and native styling helpers.

---

## 1. Mobile Home Screen & Bot List

The Mobile Home Screen serves as the primary entry point for the Rakazo mobile application. It manages session initialization, fetches the user's bot list via RPC, and provides a searchable interface for navigating to specific bot threads.

### Session Initialization & Data Flow

The `Home` component handles the initial authentication check and data fetching lifecycle, utilizing `loadSessionToken` to determine if a valid session exists before attempting to fetch protected resources [apps/mobile/app/sign-in.tsx:59-62]().

#### Initialization Sequence
1. **Check Session**: The app calls `loadSessionToken` on mount. If no token is found, the user is redirected to `/sign-in` [apps/mobile/app/sign-in.tsx:59-62]().
2. **Parallel Requests**: Once a session is confirmed, the app concurrently triggers:
   * `registerPushToken()`: Sets up native push notifications.
   * `rpc("bots/list")`: Fetches the array of `MobileBot` objects.
   * `rpc("me")`: Retrieves the current user's profile (`MobileMe`) to display initials.
3. **Ready State**: The `ready` state variable prevents layout shifts by showing an `ActivityIndicator` until the session check completes [apps/mobile/app/sign-in.tsx:83-94]().

#### Code Entity Mapping: List Logic
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        Filter["SearchFiltering"]
        Snippet["PreviewGeneration"]
        Time["TimestampFormatting"]
    end

    subgraph "CodeEntitySpace"
        List["FlatList apps/mobile/app/index.tsx"]
        Row["BotRow apps/mobile/app/index.tsx"]
        Avatar["BotAvatar apps/mobile/components/bot-avatar.tsx"]
    end

    List --> Row
    Row --> Avatar
    Row -- "formats preview" --> Snippet
    Row -- "formats date" --> Time
    List -- "filters data" --> Filter
```
Sources: [apps/mobile/app/sign-in.tsx:59-62](), [apps/mobile/app/sign-in.tsx:83-94](), [apps/mobile/components/bot-avatar.tsx:3-36]()

---

## 2. Authentication and Routing & Session Management

The mobile application handles user authentication through `SignIn` [apps/mobile/app/sign-in.tsx]() and secure session management via `expo-secure-store` wrappers in `apps/mobile/lib/session.ts`.

### Session Storage & Generation Counter
`loadSessionToken`, `saveSessionToken`, and `clearSessionToken` manage the token lifecycle inside `SecureStore` under `rakazo.session_token` [apps/mobile/lib/session.ts:6-125](). 
* **Session Generation (`sessionGeneration`)**: Incremented on every change so in-flight async requests or late style writes can verify they still own the active session context [apps/mobile/lib/session.ts:99-104]().
* **Integrations Scope**: Verified scopes are securely stored and invalidated concurrently whenever tokens change [apps/mobile/lib/session.ts:24-37]().

```mermaid
graph TD
    subgraph "CodeEntitySpace"
        Load["loadSessionToken apps/mobile/lib/session.ts"]
        Save["saveSessionToken apps/mobile/lib/session.ts"]
        Clear["clearSessionToken apps/mobile/lib/session.ts"]
        Store["SecureStore getItemAsync/setItemAsync"]
    end

    Load --> Store
    Save --> Store
    Clear --> Store
```
Sources: [apps/mobile/lib/session.ts:6-156](), [apps/mobile/app/sign-in.tsx:45-135]()

---

## 3. Bot Creation & Bot Settings Screens

Bots are created via `NewBot` (`apps/mobile/app/new.tsx`) which validates names, titles, and descriptions against shared constraints from `@rakazo/contracts` (`BOT_NAME_MAX_LENGTH`, `BOT_TITLE_MAX_LENGTH`, `BOT_DESCRIPTION_MAX_LENGTH`) [apps/mobile/app/new.tsx:3-7]().

### Creation Lifecycle & Focus Prompt
When `create()` is executed:
1. It validates the name and dispatches `rpc<MobileBot>("bots/create", ...)` [apps/mobile/app/new.tsx:45-56]().
2. It registers focus permissions via `allowFocusPrompt(bot.id)` [apps/mobile/app/new.tsx:57]().
3. It initializes onboarding routines asynchronously (`rpc("onboarding/start", { botId })`) and schedules prompts [apps/mobile/app/new.tsx:60-64]().

```mermaid
graph TD
    subgraph "CodeEntitySpace"
        NewComp["NewBot apps/mobile/app/new.tsx"]
        RpcCreate["rpc bots/create"]
        Focus["allowFocusPrompt / scheduleFocusPrompt"]
        Onboard["rpc onboarding/start"]
    end

    NewComp --> RpcCreate
    RpcCreate --> Focus
    Focus --> Onboard
```
Sources: [apps/mobile/app/new.tsx:21-71]()

---

## 4. Models, Feedback & AI Consent Settings

Mobile model settings and AI data consents interact with shared packages to handle data disclosure workflows and feedback anchoring.

### AI Data Consent Prompting
The `promptAiConsent` function (`apps/mobile/lib/ai-consent.ts`) presents native alerts detailing data usage (`model`, `voice`, `memory`) based on `AI_DATA_DISCLOSURES` from `@rakazo/contracts` [apps/mobile/lib/ai-consent.ts:8-133]().
* **Foreground/Background Tracking**: Subscribes to `AppState` changes when the user taps "Privacy policy" via `Linking.openURL`, restoring the consent prompt upon return [apps/mobile/lib/ai-consent.ts:32-43]().

```mermaid
graph TD
    subgraph "CodeEntitySpace"
        Consent["promptAiConsent apps/mobile/lib/ai-consent.ts"]
        Alert["Alert.alert"]
        Link["Linking.openURL"]
        AppListen["AppState.addEventListener"]
    end

    Consent --> Alert
    Alert -- "Privacy Policy tapped" --> Link
    Link --> AppListen
    AppListen -- "Return to Active" --> Alert
```
Sources: [apps/mobile/lib/ai-consent.ts:8-133](), [packages/contracts/src/ai-consent.ts:5-14]()

---

## 5. Integrations Screen

The Integrations screen (`apps/mobile/app/(settings)/integrations.tsx`) coordinates connection catalogs, OAuth authorization lifecycles, and caching layers.

### Cache & Network Resilience
Tested extensively in `integrations-screen.test.tsx`, the screen loads cached connector scopes via `readIntegrationsCache` while fetching fresh records via `connections/catalog` and `connections/list` in the background [apps/mobile/lib/integrations-screen.test.tsx:156-191]().

```mermaid
graph TD
    subgraph "CodeEntitySpace"
        Screen["IntegrationsScreen apps/mobile/app/(settings)/integrations.tsx"]
        Cache["readIntegrationsCache / writeIntegrationsCache"]
        CatalogRpc["rpc connections/catalog"]
        ListRpc["rpc connections/list"]
    end

    Screen --> Cache
    Screen --> CatalogRpc
    Screen --> ListRpc
```
Sources: [apps/mobile/lib/integrations-screen.test.tsx:1-191]()

---

## 6. Account & Appearance Settings

Account management handles secure sign-out, locale configuration, and multi-factor/password-change policies. Account deletion uses password prompts and secure proof re-validation [apps/mobile/lib/account-delete.test.ts:17-51]().

### Appearance & Theme Resolution
The mobile app uses `useResolvedAppearance` and `useMobileTokens` backed by `@rakazo/ui-tokens` [apps/mobile/lib/native.ts:61-78]().
* **System Colors**: Uses `PlatformColor` on iOS when set to the system appearance preference, falling back to design tokens on Android or explicit mode overrides [apps/mobile/lib/native.ts:13-19]().

```mermaid
graph TD
    subgraph "CodeEntitySpace"
        NativeMod["native apps/mobile/lib/native.ts"]
        Tokens["mobileTokens apps/mobile/lib/appearance.ts"]
        SysColor["PlatformColor (iOS)"]
    end

    NativeMod --> SysColor
    NativeMod --> Tokens
```
Sources: [apps/mobile/lib/native.ts:1-78](), [apps/mobile/lib/account-delete.test.ts:17-75]()

---

## 7. Native Styling Helpers & Settings Components

Structured settings rows and groups are provided by `apps/mobile/components/settings-group.tsx`.

### Settings Layout Components
* `SettingsGroup`: Renders grouped card containers with conditional separators and headers [apps/mobile/components/settings-group.tsx:31-62]().
* `SettingsRow`: Handles title, detail, trailing custom elements, chevrons, and active pressed states with text-scale awareness (`useStackedSettings`) [apps/mobile/components/settings-group.tsx:75-136]().
* `SettingsSwitch`: Wraps `NativeSwitch` for native toggle accessibility [apps/mobile/components/settings-group.tsx:138-176]().

Sources: [apps/mobile/components/settings-group.tsx:1-176]()

---

