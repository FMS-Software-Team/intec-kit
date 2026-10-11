# www Pages, Components & Product Demo

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/www/astro.config.mjs](apps/www/astro.config.mjs)
- [apps/www/middleware.ts](apps/www/middleware.ts)
- [apps/www/playwright.config.ts](apps/www/playwright.config.ts)
- [apps/www/src/agent-content.test.ts](apps/www/src/agent-content.test.ts)
- [apps/www/src/agent-content.ts](apps/www/src/agent-content.ts)
- [apps/www/src/alternatives.ts](apps/www/src/alternatives.ts)
- [apps/www/src/components/AlternativeCompare.astro](apps/www/src/components/AlternativeCompare.astro)
- [apps/www/src/components/AlternativesHub.astro](apps/www/src/components/AlternativesHub.astro)
- [apps/www/src/components/FaqSection.astro](apps/www/src/components/FaqSection.astro)
- [apps/www/src/components/Footer.astro](apps/www/src/components/Footer.astro)
- [apps/www/src/components/Header.astro](apps/www/src/components/Header.astro)
- [apps/www/src/components/HomePage.astro](apps/www/src/components/HomePage.astro)
- [apps/www/src/components/SiteFrame.astro](apps/www/src/components/SiteFrame.astro)
- [apps/www/src/github.test.ts](apps/www/src/github.test.ts)
- [apps/www/src/github.ts](apps/www/src/github.ts)
- [apps/www/src/grok-alternative.ts](apps/www/src/grok-alternative.ts)
- [apps/www/src/guide.ts](apps/www/src/guide.ts)
- [apps/www/src/i18n/home.ts](apps/www/src/i18n/home.ts)
- [apps/www/src/i18n/locales.ts](apps/www/src/i18n/locales.ts)
- [apps/www/src/layouts/BaseLayout.astro](apps/www/src/layouts/BaseLayout.astro)
- [apps/www/src/middleware.test.ts](apps/www/src/middleware.test.ts)
- [apps/www/src/pages/404.astro](apps/www/src/pages/404.astro)
- [apps/www/src/pages/about.astro](apps/www/src/pages/about.astro)
- [apps/www/src/pages/alternatives.md.ts](apps/www/src/pages/alternatives.md.ts)
- [apps/www/src/pages/grok-bot-alternative.astro](apps/www/src/pages/grok-bot-alternative.astro)
- [apps/www/src/pages/index.astro](apps/www/src/pages/index.astro)
- [apps/www/src/pages/openclaw-alternative.astro](apps/www/src/pages/openclaw-alternative.astro)
- [apps/www/src/pages/self-hosted-ai-agent.astro](apps/www/src/pages/self-hosted-ai-agent.astro)
- [apps/www/src/roundup.ts](apps/www/src/roundup.ts)
- [apps/www/src/site.ts](apps/www/src/site.ts)
- [apps/www/src/styles/global.css](apps/www/src/styles/global.css)

</details>



This page details the implementation of the marketing website (`apps/www`), focusing on its core pages, reusable components, the interactive product demo, global styling, site metadata, GitHub star count integration, and internationalization. It also covers the end-to-end testing for the marketing site.

## Astro Pages

The `apps/www` directory houses the marketing website, built using Astro. Astro pages are typically `.astro` files that combine HTML, CSS, and JavaScript, often importing other Astro or React components.

### Homepage (`index.astro`)

The main entry point for the website is `apps/www/src/pages/index.astro` [apps/www/src/pages/index.astro:1-5](). This page primarily renders the `<HomePage />` component [apps/www/src/pages/index.astro:5](), which encapsulates the layout and content specific to the landing page.

Sources:
- apps/www/src/pages/index.astro

### About, Privacy, and 404 Pages

Other static pages like "About" and "Privacy" are also defined within the `src/pages` directory. For example, `apps/www/src/pages/about.astro` [apps/www/src/pages/about.astro:1-5]() renders the `AboutPage` component, which uses the `ABOUT_MARKDOWN` content [apps/www/src/agent-content.ts:51-63](). Similarly, `apps/www/src/pages/privacy.astro` [apps/www/src/pages/privacy.astro:1-5]() uses `PRIVACY_MARKDOWN` [apps/www/src/agent-content.ts:74-91](). The 404 page (`apps/www/src/pages/404.astro` [apps/www/src/pages/404.astro:1-5]()) handles requests for non-existent routes. These pages typically use the `BaseLayout` component for consistent styling and metadata.

Sources:
- apps/www/src/pages/about.astro
- apps/www/src/pages/privacy.astro
- apps/www/src/pages/404.astro
- apps/www/src/agent-content.ts

## BaseLayout Component

The `BaseLayout.astro` component [apps/www/src/layouts/BaseLayout.astro:1-131]() provides the fundamental HTML structure, metadata, and global styles for all pages on the marketing website.

It includes:
- **HTML Structure**: Defines the `<!doctype html>`, `<html>`, `<head>`, and `<body>` tags [apps/www/src/layouts/BaseLayout.astro:63-131]().
- **Global Styles**: Imports `global.css` [apps/www/src/layouts/BaseLayout.astro:2]() to apply consistent styling across the site.
- **Metadata**: Sets various `<meta>` tags for SEO and social media sharing, including `description`, `og:title`, `og:image`, and `twitter:card` [apps/www/src/layouts/BaseLayout.astro:67-92]().
- **Canonical URLs and Alternates**: Generates a canonical URL for the current page and `hreflang` alternates for different locales, especially for the homepage [apps/www/src/layouts/BaseLayout.astro:49-61, 93-102](). It also includes a `text/markdown` alternate link for agent content, retrieved via `getMarkdownAlternate` [apps/www/src/layouts/BaseLayout.astro:104-106]().
- **Fonts**: Imports custom fonts like "Aeonik" and "Geist" [apps/www/src/styles/global.css:5-10, apps/www/src/layouts/BaseLayout.astro:113-118]().
- **Structured Data**: Supports injecting JSON-LD structured data for rich search results [apps/www/src/layouts/BaseLayout.astro:119]().
- **Skip Link**: Provides an accessibility "skip to content" link [apps/www/src/layouts/BaseLayout.astro:126]().

Sources:
- apps/www/src/layouts/BaseLayout.astro
- apps/www/src/styles/global.css
- apps/www/src/agent-content.ts

## Header and Footer Components

The `Header.astro` and `Footer.astro` components provide consistent navigation and branding across the website.

### Header

The `Header.astro` component [apps/www/src/components/Header.astro:1-126]() typically includes the site logo, navigation links, and potentially a call-to-action button. It also integrates the GitHub star count.

#### GitHub Star Count

The header displays the current star count of the Rakazo GitHub repository. This count is fetched asynchronously using `fetchGithubStars` [apps/www/src/github.ts:7-34]().

The `fetchGithubStars` function:
1. Makes a `GET` request to the GitHub API endpoint `https://api.github.com/repos/elie222/rakazo` [apps/www/src/github.ts:12, apps/www/src/site.ts:7]().
2. Sets a `User-Agent` header to `rakazo-www` [apps/www/src/github.ts:15]().
3. Implements a timeout mechanism using `AbortController` [apps/www/src/github.ts:8-9, 44-60]() to prevent long-running requests from blocking static rendering.
4. Reads the JSON response, specifically looking for the `stargazers_count` field [apps/www/src/github.ts:25-27]().
5. Formats the star count for display using `formatStarCount` [apps/www/src/github.ts:62-69]().

This mechanism is tested in `apps/www/src/github.test.ts` [apps/www/src/github.test.ts:1-47]().

Sources:
- apps/www/src/github.ts
- apps/www/src/site.ts
- apps/www/src/github.test.ts
- apps/www/src/components/Header.astro

### Footer

The `Footer.astro` component [apps/www/src/components/Footer.astro:1-119]() contains copyright information, legal links (e.g., privacy policy), and links to external resources like GitHub, documentation, and changelog [apps/www/src/components/Footer.astro:95-116](). It also includes a language switcher, allowing users to navigate to different locale variants of the homepage [apps/www/src/components/Footer.astro:81-91]().

Sources:
- apps/www/src/components/Footer.astro
- apps/www/src/site.ts

## HomePage Component

The `HomePage.astro` component [apps/www/src/components/HomePage.astro:1-279]() is the primary content container for the marketing site's landing page. It orchestrates various sections, including the hero, feature highlights, and the product demo. It also integrates the `GetStartedDialog`. The content for the homepage is sourced from `getHomeCopy(locale)` [apps/www/src/components/HomePage.astro:32](), which provides localized text [apps/www/src/i18n/home.ts:1-119]().

Sources:
- apps/www/src/components/HomePage.astro
- apps/www/src/i18n/home.ts

## GetStartedDialog Component

The `GetStartedDialog.astro` component [apps/www/src/components/GetStartedDialog.astro:1-100]() is a modal dialog that appears when a user clicks a "Get Started" call-to-action. It provides options for users to begin their journey with Rakazo, such as self-hosting or trying a demo. The content of this dialog is designed to be concise and avoid technical jargon like installation scripts [apps/www/e2e/marketing-homepage.spec.ts:32-33, 75-76]().

Sources:
- apps/www/src/components/GetStartedDialog.astro
- apps/www/e2e/marketing-homepage.spec.ts

## ProductDemo Component

The `ProductDemo.tsx` component [apps/www/src/components/ProductDemo.tsx:1-1229]() is an interactive React component that showcases Rakazo's capabilities through a simulated user interface. It demonstrates bot interactions, routine creation, and computer screen sharing.

### Key Features and Implementation:
- **State Management**: Uses React's `useState` and `useMemo` hooks to manage the demo's dynamic state, including active bots, messages, routines, and the current panel mode (computer, settings, routine) [apps/www/src/components/ProductDemo.tsx:2-110]().
- **Bot Simulation**: `cloneBots` [apps/www/src/components/ProductDemo.tsx:99-110]() creates a mutable copy of predefined `DemoBot` data, allowing for interactive changes within the demo.
- **Message Display**: The `Thread` component [apps/www/src/components/ProductDemo.tsx:157-216]() renders various types of messages, including user input, bot responses, time markers, meta information, and interactive cards. It also simulates typing indicators [apps/www/src/components/ProductDemo.tsx:191-201]().
- **Computer Desktop Simulation**: The `ComputerDesktop` component [apps/www/src/components/ProductDemo.tsx:136-155]() visually represents a sandboxed computer's screen, showing a browser window with a host, title, and lines of text. It also simulates boot steps [apps/www/src/components/ProductDemo.tsx:129-134]().
- **Routine Management**: Users can interact with simulated routines, including editing their name, instruction, and triggers. The `RoutineEditor` component [apps/www/src/components/ProductDemo.tsx:700-809]() handles this.
- **Trigger Logic**: The `product-demo-when.ts` file [apps/www/src/components/product-demo-when.ts]() defines the logic for parsing, resolving, and displaying routine triggers (e.g., "Every hour", "On webhook").
- **Onboarding Flow**: The `OnboardThread` component [apps/www/src/components/ProductDemo.tsx:218-230]() simulates an onboarding conversation with a bot, where the user answers questions and the bot provides acknowledgments.
- **Internationalization**: The demo uses a `DemoTranslator` function [apps/www/src/components/ProductDemo.tsx:22]() to display text in the selected locale, leveraging `apps/www/src/i18n/demo.ts` [apps/www/src/i18n/demo.ts:1-10]() for translated content.

### Product Demo Architecture

Title: "Product Demo Component Flow"
```mermaid
graph TD
    HomePage[HomePage.astro] --> ProductDemo[ProductDemo.tsx]
    ProductDemo --> DemoStateManagement
    DemoStateManagement -- "activeBot, messages, routines" --> Thread
    DemoStateManagement -- "screen" --> ComputerDesktop
    DemoStateManagement -- "routineDraft" --> RoutineEditor
    ProductDemo -- "locale" --> DemoI18n[i18n/demo.ts]
    RoutineEditor -- "triggers" --> ProductDemoWhen[product-demo-when.ts]
    Thread -- "message.type" --> UserMessage
    Thread -- "message.type" --> BotMessage
    Thread -- "message.type" --> TimeMeta
    Thread -- "message.type" --> Card
    Thread -- "message.type" --> TypingIndicator
    ProductDemo --> OnboardThread
    OnboardThread -- "answers" --> Thread
```

Sources:
- apps/www/src/components/ProductDemo.tsx
- apps/www/src/components/HomePage.astro
- apps/www/src/i18n/demo.ts
- apps/www/src/components/product-demo-when.ts

## Alternatives Hub

The marketing site includes an "Alternatives" hub, which provides comparisons between Rakazo and other AI agent products. This is implemented using `apps/www/src/pages/alternatives.astro` [apps/www/src/pages/alternatives.astro:1-5]() and `apps/www/src/components/AlternativesHub.astro` [apps/www/src/components/AlternativesHub.astro:1-100]().

- **`ALTERNATIVES_HUB`**: Defined in `apps/www/src/alternatives.ts` [apps/www/src/alternatives.ts:65-72](), this object provides the title, description, and introductory text for the hub page.
- **`ALTERNATIVES`**: Also in `apps/www/src/alternatives.ts` [apps/www/src/alternatives.ts:157-177](), this array contains data for each alternative product comparison, including its slug, name, summary, and detailed comparison rows.
- **`AlternativeCompare.astro`**: This component [apps/www/src/components/AlternativeCompare.astro:1-100]() is used to render the detailed comparison page for each alternative, such as `apps/www/src/pages/openclaw-alternative.astro` [apps/www/src/pages/openclaw-alternative.astro:1-169]() and `apps/www/src/pages/grok-bot-alternative.astro` [apps/www/src/pages/grok-bot-alternative.astro:1-5](). It leverages `ComparisonRow` and `FaqItem` types [apps/www/src/alternatives.ts:23-32]() to structure the comparison data.
- **`OPEN_SOURCE_REASONS`**: This constant [apps/www/src/alternatives.ts:15-20]() highlights Rakazo's open-source advantages, which are often featured in comparisons.

Sources:
- apps/www/src/alternatives.ts
- apps/www/src/components/AlternativesHub.astro
- apps/www/src/components/AlternativeCompare.astro
- apps/www/src/pages/alternatives.astro
- apps/www/src/pages/openclaw-alternative.astro
- apps/www/src/pages/grok-bot-alternative.astro

## Global Styles

The `apps/www/src/styles/global.css` file [apps/www/src/styles/global.css:1-318]() defines the foundational styling for the entire marketing website.

Key aspects include:
- **Tailwind CSS Integration**: Imports `tailwindcss` [apps/www/src/styles/global.css:1]() for utility-first styling.
- **CSS Variables**: Defines a comprehensive set of CSS variables for colors, spacing, shadows, and border radii [apps/www/src/styles/global.css:13-42](). This allows for easy theme management and consistency.
- **Font Definitions**: Specifies custom fonts like "Aeonik" and "Geist" [apps/www/src/styles/global.css:5-10, 54]().
- **Base HTML Element Styling**: Resets and styles common HTML elements like `body`, `a`, `img`, `button`, and `input` [apps/www/src/styles/global.css:49-96]().
- **Utility Classes**: Includes utility classes for accessibility (`sr-only`) [apps/www/src/styles/global.css:99-109](), layout (`container`) [apps/www/src/styles/global.css:119-122](), and component-specific styles (e.g., `.site-header`, `.button`) [apps/www/src/styles/global.css:124-316]().

Sources:
- apps/www/src/styles/global.css

## Site Metadata

Site-wide metadata is defined in `apps/www/src/site.ts` [apps/www/src/site.ts:1-18](). This includes:
- `SITE_NAME`: "Rakazo" [apps/www/src/site.ts:1]()
- `SITE_URL`: "https://rakazo.com" [apps/www/src/site.ts:2]()
- `SITE_DESCRIPTION`: A concise summary of Rakazo's purpose [apps/www/src/site.ts:3-4]()
- Various URLs for GitHub, documentation, changelog, and external links [apps/www/src/site.ts:6-18]()

This metadata is used by the `BaseLayout` component to populate `<meta>` tags for SEO and social media sharing.

Sources:
- apps/www/src/site.ts
- apps/www/src/layouts/BaseLayout.astro

## Locale Variants

The marketing website supports multiple locales, managed through `apps/www/src/i18n/locales.ts` [apps/www/src/i18n/locales.ts:1-30]().

- **Locale Definition**: `LOCALES` array defines supported locales (e.g., `en`, `zh`) [apps/www/src/i18n/locales.ts:10]().
- **HTML Language and Open Graph Locales**: `LOCALE_HTML_LANG` and `LOCALE_OG` map locales to their respective HTML `lang` attributes and Open Graph locale codes [apps/www/src/i18n/locales.ts:12-13]().
- **Locale-specific Paths**: `localeHomePath` generates the correct URL for the homepage based on the locale [apps/www/src/i18n/locales.ts:20-22]().
- **Content Translation**: Content for different locales is managed in files like `apps/www/src/i18n/home.ts` [apps/www/src/i18n/home.ts:1-119]() and `apps/www/src/i18n/demo.ts` [apps/www/src/i18n/demo.ts:1-10]().
- **Astro Integration**: Astro's internationalization features are used to serve locale-specific pages, such as `apps/www/src/pages/de/index.astro` [apps/www/src/pages/de/index.astro:1-5]().

The `BaseLayout` component uses these locale definitions to render appropriate `hreflang` links for SEO [apps/www/src/layouts/BaseLayout.astro:81-85](). The `Footer` component also provides a language switcher [apps/www/src/components/Footer.astro:81-91]().

Sources:
- apps/www/src/i18n/locales.ts
- apps/www/src/i18n/home.ts
- apps/www/src/i18n/demo.ts
- apps/www/src/pages/de/index.astro
- apps/www/src/layouts/BaseLayout.astro
- apps/www/src/components/Footer.astro

## Marketing E2E Test

The `apps/www/e2e/marketing-homepage.spec.ts` file [apps/www/e2e/marketing-homepage.spec.ts:1-80]() contains Playwright end-to-end tests for the marketing website.

### Test Scenarios:
- **Self-Host CTA Verification**: Ensures that the "self-host" section on the homepage displays short, clear calls-to-action (CTAs) and does not contain complex installation scripts [apps/www/e2e/marketing-homepage.spec.ts:14-33]().
- **Get Started Dialog Content**: Verifies that the "Get Started" dialog, when opened, also avoids displaying technical installation details [apps/www/e2e/marketing-homepage.spec.ts:38-42]().
- **Locale Variant Testing**: Confirms that the Chinese (`/zh/`) version of the homepage and its "Get Started" dialog also adhere to the simplified CTA and content requirements [apps/www/e2e/marketing-homepage.spec.ts:48-78]().
- **Screenshot Capture**: Includes a utility function `captureScreenshot` [apps/www/e2e/marketing-homepage.spec.ts:3-12]() to take screenshots at various stages of the tests, aiding in visual regression and debugging.

This testing ensures that the marketing website effectively communicates its message without overwhelming potential users with technical details upfront.

Sources:
- apps/www/e2e/marketing-homepage.spec.ts

---

