# Marketing Website (Astro)

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/www/astro.config.mjs](apps/www/astro.config.mjs)
- [apps/www/middleware.ts](apps/www/middleware.ts)
- [apps/www/src/agent-content.test.ts](apps/www/src/agent-content.test.ts)
- [apps/www/src/agent-content.ts](apps/www/src/agent-content.ts)
- [apps/www/src/components/Footer.astro](apps/www/src/components/Footer.astro)
- [apps/www/src/components/Header.astro](apps/www/src/components/Header.astro)
- [apps/www/src/components/HomePage.astro](apps/www/src/components/HomePage.astro)
- [apps/www/src/grok-alternative.ts](apps/www/src/grok-alternative.ts)
- [apps/www/src/guide.ts](apps/www/src/guide.ts)
- [apps/www/src/i18n/home.ts](apps/www/src/i18n/home.ts)
- [apps/www/src/i18n/locales.ts](apps/www/src/i18n/locales.ts)
- [apps/www/src/layouts/BaseLayout.astro](apps/www/src/layouts/BaseLayout.astro)
- [apps/www/src/middleware.test.ts](apps/www/src/middleware.test.ts)
- [apps/www/src/pages/404.astro](apps/www/src/pages/404.astro)
- [apps/www/src/pages/about.astro](apps/www/src/pages/about.astro)
- [apps/www/src/pages/index.astro](apps/www/src/pages/index.astro)
- [apps/www/src/pages/self-hosted-ai-agent.astro](apps/www/src/pages/self-hosted-ai-agent.astro)
- [apps/www/src/roundup.ts](apps/www/src/roundup.ts)
- [apps/www/src/site.ts](apps/www/src/site.ts)
- [apps/www/src/styles/global.css](apps/www/src/styles/global.css)

</details>



This page provides an overview of `apps/www`, the public-facing marketing website for Rakazo built using **Astro** [apps/www/astro.config.mjs:9-10](). The site delivers static content, localization, styling tokens, and interactive UI components while linking out to documentation, GitHub repositories, and serverless endpoints.

## High-Level Overview & Architecture

The `apps/www` application is structured as a static Astro build with internationalization routing [apps/www/astro.config.mjs:11-18](). It uses Tailwind CSS alongside custom styling variables [apps/www/src/styles/global.css:1-43]() and embeds React components where interactive demos or dialogs are required.

### Component Space to Code Entity Mapping

| System Name | Code Entity | Responsibility |
| :--- | :--- | :--- |
| **Main Layout** | `BaseLayout.astro` | HTML skeleton, SEO metadata, OpenGraph tags, and fallback localization [apps/www/src/layouts/BaseLayout.astro:1-49]() |
| **Header Component** | `Header.astro` | Navigation bar, logo lockup, star count pill, and mobile drawer toggle [apps/www/src/components/Header.astro:37-78]() |
| **Footer Component** | `Footer.astro` | Language switcher, copyright/legal badges, and external links [apps/www/src/components/Footer.astro:48-80]() |
| **Site Constants** | `site.ts` | Centralized repository strings, GitHub links, and documentation URLs [apps/www/src/site.ts:1-12]() |
| **Global Styles** | `global.css` | Tailwind configuration, font-face declarations, and CSS variables [apps/www/src/styles/global.css:1-43]() |

### Data Flow & Build Topology

```mermaid
graph TD
    subgraph "Astro Pages"
        A["index.astro"]
        B["about.astro"]
        C["404.astro"]
        D["self-hosted-ai-agent.astro"]
    end

    subgraph "Layouts & Components"
        L["BaseLayout.astro"]
        H["Header.astro"]
        F["Footer.astro"]
        HP["HomePage.astro"]
        PD["ProductDemo.tsx"]
    end

    subgraph "Config & Styles"
        AC["astro.config.mjs"]
        GS["global.css"]
        SC["site.ts"]
        I18N["i18n/locales.ts"]
        I18NH["i18n/home.ts"]
    end

    subgraph "Serverless Endpoints"
        MW["middleware.ts"]
        ACONTENT["agent-content.ts"]
    end

    AC -- "Builds static output" --> OUT["Static HTML/CSS/JS Output"]
    A --> HP
    HP --> L
    HP --> H
    HP --> F
    HP --> PD
    B --> L
    C --> L
    D --> L

    L -- "Uses" --> GS
    L -- "Uses" --> I18N
    H -- "Uses" --> I18NH
    H -- "Uses" --> SC
    F -- "Uses" --> I18N
    F -- "Uses" --> SC
    HP -- "Uses" --> I18NH
    HP -- "Uses" --> SC

    MW -- "Handles requests for" --> ACONTENT
    ACONTENT -- "Generates Markdown for" --> A["index.astro"]
    ACONTENT -- "Generates Markdown for" --> B["about.astro"]
    ACONTENT -- "Generates Markdown for" --> D["self-hosted-ai-agent.astro"]
    L -- "Links alternate Markdown" --> ACONTENT
```
Sources: [apps/www/astro.config.mjs:9-18](), [apps/www/src/layouts/BaseLayout.astro:1-49](), [apps/www/src/components/Header.astro:37-78](), [apps/www/src/components/Footer.astro:48-80](), [apps/www/src/styles/global.css:1-43](), [apps/www/src/pages/index.astro:1-5](), [apps/www/src/pages/about.astro:1-5](), [apps/www/src/pages/404.astro:1-5](), [apps/www/src/pages/self-hosted-ai-agent.astro:1-5](), [apps/www/src/components/HomePage.astro:1-27](), [apps/www/src/components/ProductDemo.tsx:1-1](), [apps/www/src/i18n/locales.ts:1-1](), [apps/www/src/i18n/home.ts:1-1](), [apps/www/src/site.ts:1-1](), [apps/www/middleware.ts:1-1](), [apps/www/src/agent-content.ts:1-1]()

---

## Child Pages & Detailed Topics

For more details on specific subsystems within the marketing website, refer to the child pages:

- [www Pages, Components & Product Demo](#10.1) — index/about/privacy/404 pages, BaseLayout, Header/Footer, HomePage, alternatives hub, global styles, site metadata, GitHub star count, marketing e2e test.
- [www Serverless APIs & Agent Content](#10.2) — The waitlist API endpoint and form, middleware, and agent-content markdown endpoints serving .md variants of pages for crawlers/agents.

Sources: [apps/www/astro.config.mjs:1-43](), [apps/www/src/site.ts:1-12](), [apps/www/src/layouts/BaseLayout.astro:1-115](), [apps/www/src/components/Header.astro:1-96](), [apps/www/src/components/Footer.astro:1-80](), [apps/www/src/styles/global.css:1-326]()

---

