# UI Packages: chat-ui, ui-web & ui-tokens

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/mobile/lib/appearance.test.ts](apps/mobile/lib/appearance.test.ts)
- [apps/mobile/lib/appearance.ts](apps/mobile/lib/appearance.ts)
- [apps/mobile/lib/message-caption.test.tsx](apps/mobile/lib/message-caption.test.tsx)
- [apps/web/e2e/fixtures/markdown-table.html](apps/web/e2e/fixtures/markdown-table.html)
- [apps/web/e2e/fixtures/markdown-table.tsx](apps/web/e2e/fixtures/markdown-table.tsx)
- [apps/web/e2e/markdown-images.spec.ts](apps/web/e2e/markdown-images.spec.ts)
- [apps/web/e2e/markdown-table.spec.ts](apps/web/e2e/markdown-table.spec.ts)
- [apps/web/e2e/message-hover-actions.spec.ts](apps/web/e2e/message-hover-actions.spec.ts)
- [apps/web/e2e/ui-appearance.spec.ts](apps/web/e2e/ui-appearance.spec.ts)
- [apps/web/src/components/MessageHoverMetadata.test.tsx](apps/web/src/components/MessageHoverMetadata.test.tsx)
- [apps/web/src/components/MessageHoverMetadata.tsx](apps/web/src/components/MessageHoverMetadata.tsx)
- [apps/web/src/lib/chat-markdown.test.tsx](apps/web/src/lib/chat-markdown.test.tsx)
- [packages/chat-ui/package.json](packages/chat-ui/package.json)
- [packages/chat-ui/src/icons.tsx](packages/chat-ui/src/icons.tsx)
- [packages/chat-ui/src/linkify-it.d.ts](packages/chat-ui/src/linkify-it.d.ts)
- [packages/chat-ui/src/markdown-table.css](packages/chat-ui/src/markdown-table.css)
- [packages/chat-ui/src/markdown-table.tsx](packages/chat-ui/src/markdown-table.tsx)
- [packages/chat-ui/src/markdown.linkified.test.tsx](packages/chat-ui/src/markdown.linkified.test.tsx)
- [packages/chat-ui/src/markdown.native.test.tsx](packages/chat-ui/src/markdown.native.test.tsx)
- [packages/chat-ui/src/markdown.native.tsx](packages/chat-ui/src/markdown.native.tsx)
- [packages/chat-ui/src/markdown.test.ts](packages/chat-ui/src/markdown.test.ts)
- [packages/chat-ui/src/markdown.ts](packages/chat-ui/src/markdown.ts)
- [packages/chat-ui/src/markdown.web.css](packages/chat-ui/src/markdown.web.css)
- [packages/chat-ui/src/markdown.web.test.tsx](packages/chat-ui/src/markdown.web.test.tsx)
- [packages/chat-ui/src/markdown.web.tsx](packages/chat-ui/src/markdown.web.tsx)
- [packages/chat-ui/src/native-test-stubs.tsx](packages/chat-ui/src/native-test-stubs.tsx)
- [packages/chat-ui/src/table-utils.test.ts](packages/chat-ui/src/table-utils.test.ts)
- [packages/chat-ui/src/table-utils.ts](packages/chat-ui/src/table-utils.ts)
- [packages/core/src/avatar-shape.test.ts](packages/core/src/avatar-shape.test.ts)
- [packages/core/src/avatar-shape.ts](packages/core/src/avatar-shape.ts)
- [packages/ui-tokens/src/appearance.test.ts](packages/ui-tokens/src/appearance.test.ts)
- [packages/ui-tokens/src/index.ts](packages/ui-tokens/src/index.ts)
- [packages/ui-tokens/src/tokens.css](packages/ui-tokens/src/tokens.css)
- [packages/ui-web/src/bot-avatar.test.tsx](packages/ui-web/src/bot-avatar.test.tsx)
- [packages/ui-web/src/bot-avatar.tsx](packages/ui-web/src/bot-avatar.tsx)
- [packages/ui-web/src/index.ts](packages/ui-web/src/index.ts)
- [packages/ui-web/src/styles.css](packages/ui-web/src/styles.css)

</details>



This page details the `packages/chat-ui`, `packages/ui-web`, and `packages/ui-tokens` packages. These packages are fundamental to Rakazo's user interface, providing cross-platform markdown rendering, a robust component library (including shadcn-style elements and avatars), and a consistent design system across web, desktop, and mobile platforms.

---

## `packages/chat-ui`: Markdown Rendering

The `packages/chat-ui` package provides a cross-platform Markdown rendering system. It ensures that agent responses, which often contain code blocks, tables, images, and links, are rendered consistently and safely across the React web application and the React Native mobile application.

### System Overview

The rendering architecture uses a platform-split implementation to handle the different rendering engines available on Web and Native. While the core logic for URL sanitization, linkification, and streaming support is shared, the visual output is handled by `react-markdown` on the web [packages/chat-ui/src/markdown.web.tsx:3]() and `react-native-markdown-display` on native [packages/chat-ui/src/markdown.native.tsx:8-12]().

### Code Entity Mapping

The following diagram maps the logical components of the Markdown system to their specific code entities.

**Markdown Rendering Components**
```mermaid
graph TD
    subgraph "Shared Logic (packages/chat-ui/src/markdown.ts)"
        Sanitize["sanitizeMarkdownUrl()"]
        Linkify["linkifyExplicitUrls()"]
        PlainText["plainTextLinkParts()"]
        Props["ChatMarkdownProps"]
    end

    subgraph "Web Implementation (packages/chat-ui/src/markdown.web.tsx)"
        WebComp["ChatMarkdown (Web)"]
        ReactMD["ReactMarkdown"]
        GFM["remark-gfm"]
        CSS["markdown.web.css"]
        CodeBlock["CodeBlock"]
    end

    subgraph "Native Implementation (packages/chat-ui/src/markdown.native.tsx)"
        NativeComp["ChatMarkdown (Native)"]
        RNMD["Markdown"]
        Styles["markdownStyles()"]
        SafeLink["openSafeLink()"]
    end

    Props --> WebComp
    Props --> NativeComp
    Linkify --> WebComp
    Linkify --> NativeComp
    Sanitize --> WebComp
    Sanitize --> NativeComp
    PlainText --> NativeComp
    WebComp --> ReactMD
    ReactMD --> CodeBlock
    NativeComp --> RNMD
```

Sources:
- [packages/chat-ui/src/markdown.ts:43-98]()
- [packages/chat-ui/src/markdown.web.tsx:3-89]()
- [packages/chat-ui/src/markdown.native.tsx:8-141]()

---

### Streaming vs. Static Rendering

Rakazo agents stream their responses in real-time. This presents a challenge for Markdown parsers, particularly when a code block fence (e.g., ` ```ts `) is opened but not yet closed by the incoming stream.

#### Fence Closure Logic
The function `closeUnterminatedFence` [packages/chat-ui/src/markdown.web.tsx:22]() prevents broken UI layouts during streaming. It scans the incoming text for unclosed markers (`` ` `` or `~`) and appends a closing marker to the temporary source string passed to the renderer.

- **Input:** `Before\n ```ts \nconst value = 1;`
- **Output:** `Before\n ```ts \nconst value = 1;\n ``` `

#### Cursor Animation
On the web, streaming mode adds a CSS-based cursor via the `.rk-chat-markdown-cursor` class [packages/chat-ui/src/markdown.web.css:253-268](). On native, streaming and incremental updates are handled through specialized components like `MarkdownStream` [packages/chat-ui/src/markdown.native.tsx:11]().

Sources:
- [packages/chat-ui/src/markdown.web.tsx:22-22]()
- [packages/chat-ui/src/markdown.web.css:248-268]()
- [packages/chat-ui/src/markdown.native.tsx:11-12]()

---

### Security & Link Safety

To prevent XSS and malicious redirects, all URLs within Markdown are passed through `sanitizeMarkdownUrl` [packages/chat-ui/src/markdown.ts:100-115]().

| Feature | Behavior |
| :--- | :--- |
| **Safe Protocols** | Allows `http`, `https`, `mailto`, and `tel` [packages/chat-ui/src/markdown.ts:52-53](). |
| **Relative Links** | Optionally allowed (e.g., `/docs`, `#section`) if `allowRelative` is true [packages/chat-ui/src/markdown.ts:105-113](). |
| **Blocked Protocols** | Explicitly rejects `javascript:` and `data:` URLs [packages/chat-ui/src/markdown.ts:104](). |
| **Web Links** | Forced to `target="_blank"` and `rel="noreferrer noopener"` with confirmation dialogs for external origins [packages/chat-ui/src/markdown.web.tsx:103-174](). |
| **Native Links** | Handled via `openSafeLink` using React Native's `Linking.canOpenURL` after sanitization [packages/chat-ui/src/markdown.native.tsx:236-250](). |

Sources:
- [packages/chat-ui/src/markdown.ts:52-115]()
- [packages/chat-ui/src/markdown.web.tsx:103-174]()
- [packages/chat-ui/src/markdown.native.tsx:236-250]()

---

### Platform-Specific Styling

#### Web (CSS & GFM)
Styles are defined in `markdown.web.css` [packages/chat-ui/src/markdown.web.css:1-320]() using the `.rk-chat-markdown` prefix. It supports GitHub Flavored Markdown (GFM) via `remark-gfm` [packages/chat-ui/src/markdown.web.tsx:4]() for tables and task lists. Code blocks include a copy button component (`CodeBlock`) [packages/chat-ui/src/markdown.web.tsx:58-88]().

#### Native (StyleSheet)
Native styles are defined via `StyleSheet.create` inside `markdown.native.tsx` [packages/chat-ui/src/markdown.native.tsx:85-234](). Special link tile plates and layout rules ensure proper wrapping and layout stability inside chat bubbles.

**Styling Comparison**

| Element | Web Style | Native Style |
| :--- | :--- | :--- |
| **Body Text** | Default Inherit | `color: palette.foreground`, `fontSize: 15.5` [packages/chat-ui/src/markdown.native.tsx:87-95]() |
| **H1 Heading** | `font-size: 1.35em` [packages/chat-ui/src/markdown.web.css:38]() | `color: palette.foreground`, `fontSize: 21` [packages/chat-ui/src/markdown.native.tsx:102-108]() |
| **Code Block** | `background: var(--card)` [packages/chat-ui/src/markdown.web.css:148]() | `backgroundColor: palette.background` [packages/chat-ui/src/markdown.native.tsx:148]() |
| **Link** | `color: var(--link)` [packages/chat-ui/src/markdown.web.css:83]() | `color: palette.link` [packages/chat-ui/src/markdown.native.tsx:128]() |

Sources:
- [packages/chat-ui/src/markdown.web.css:1-320]()
- [packages/chat-ui/src/markdown.native.tsx:85-234]()

---

### Implementation Data Flow

The following diagram illustrates how data flows from a raw message string to a rendered UI component.

**Data Flow: Message to UI**
```mermaid
sequenceDiagram
    participant App as "ShellPage / ThreadView"
    participant Shared as "markdown.ts"
    participant Web as "markdown.web.tsx"
    participant Native as "markdown.native.tsx"

    App->>Shared: children (string), streaming (boolean)
    
    alt is Web
        Shared->>Web: closeUnterminatedFence(children)
        Web->>Web: sanitizeMarkdownUrl(url)
        Web->>App: Render <div className="rk-chat-markdown"> with ReactMarkdown
    else is Native
        Shared->>Native: children (string), streaming (boolean)
        Native->>Native: openSafeLink(url) -> sanitizeMarkdownUrl(url)
        Native->>App: Render <View> with Markdown component
    end
```

Sources:
- [packages/chat-ui/src/markdown.ts:43-115]()
- [packages/chat-ui/src/markdown.web.tsx:3-39]()
- [packages/chat-ui/src/markdown.native.tsx:8-50]()

---

## `packages/ui-web`: Shadcn-style Components and Styles

The `packages/ui-web` package provides a collection of reusable UI components and styling utilities for the web application, following the shadcn/ui design philosophy.

### Styling Integration

The `styles.css` file [packages/ui-web/src/styles.css:1]() is the central point for styling in `ui-web`. It integrates Tailwind CSS utilities, core shadcn/ui styles, and CSS variables generated from `ui-tokens` for theme management.

### Bot Avatars & Custom Animations

`ui-web` houses components such as `BotAvatar` [packages/ui-web/src/bot-avatar.tsx:98](), which renders geometric robot mascots, organic SVG shapes, or user-uploaded data image avatars with working status indicator rings and pulse animations [packages/ui-web/src/bot-avatar.tsx:125-218](). Custom CSS keyframes and animations support organic scaling, floating, and turning behaviors.

Sources:
- [packages/ui-web/src/bot-avatar.tsx:1-218]()
- [packages/ui-web/src/bot-avatar.test.tsx:1-166]()

---

## `packages/ui-tokens`: Theme Tokens and Appearance

The `packages/ui-tokens` package centralizes the design system's theme tokens, appearance preferences (`"system"`, `"light"`, `"dark"`), and semantic color palettes.

### Appearance Management

The package exports helper functions to persist and resolve appearance preferences:
- `normalizeAppearancePreference` [packages/ui-tokens/src/index.ts]() ensures stored values default correctly.
- `resolveAppearancePreference` and `persistAppearancePreference` manage `localStorage` interactions safely.
- `resolveAppearance` computes the active resolved appearance (`"light"` or `"dark"`) [packages/ui-tokens/src/index.ts]() based on user preference and system settings.

### Color Tokens & CSS Variables

Semantic color palettes (`darkTokens` and `lightTokens`) define values for `background`, `foreground`, `primary`, `muted`, `border`, and other components. The `renderTokensCss` function translates these camelCase token definitions into kebab-case CSS variables scoped under `[data-theme="light"]` and `[data-theme="dark"]` selectors in `tokens.css`.

**UI Appearance Flow**
```mermaid
graph TD
    UserAction[("User changes Appearance Preference in Settings")] --> WebApp[("Web Application (apps/web)")]
    WebApp --> PersistPref[("persistAppearancePreference()")]
    PersistPref --> LocalStorage[("localStorage (rakazo.uiAppearance)")]
    LocalStorage --> ResolvePref[("resolveAppearancePreference()")]
    ResolvePref --> ResolveApp[("resolveAppearance()")]
    ResolveApp --> SetDataTheme[("Set html[data-theme='light'|'dark']")]
    SetDataTheme --> CSSVars[("CSS Variables from ui-tokens/css")]
    CSSVars --> RenderUI[("Rendered UI with active theme")]

    subgraph "packages/ui-tokens"
        direction LR
        A["AppearancePreference"] --> B["ColorTokens (darkTokens, lightTokens)"]
        B --> C["renderTokensCss()"]
        C --> D["tokens.css"]
    end

    subgraph "packages/ui-web"
        direction LR
        E["styles.css"] --> F["Imports tokens.css"]
        F --> G["Applies CSS variables"]
    end

    subgraph "apps/web"
        direction LR
        H["html element"] --> I["data-theme attribute"]
        I --> G
    end

    D --> F
```

Sources:
- [packages/ui-tokens/src/index.ts:1-221]()
- [packages/ui-tokens/src/tokens.css:1-76]()
- [packages/ui-tokens/src/appearance.test.ts:1-109]()
- [apps/web/e2e/ui-appearance.spec.ts:47-96]()

---

