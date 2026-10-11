# www Serverless APIs & Agent Content

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/www/astro.config.mjs](apps/www/astro.config.mjs)
- [apps/www/middleware.ts](apps/www/middleware.ts)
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



This page details the serverless API endpoints and content serving mechanisms within the `apps/www` Astro application. It covers the waitlist API, its associated form and middleware, and the system for serving Markdown variants of web pages to crawlers and AI agents.

## Waitlist API Endpoint

The waitlist API endpoint, defined in `apps/www/api/waitlist.ts`(), handles submissions from the waitlist form. It is a serverless function designed to capture user email addresses for a waitlist, performing validation and integrating with a marketing analytics platform.

### Data Flow and Validation

When a user submits the waitlist form, a POST request is sent to the `/api/waitlist` endpoint [apps/www/src/components/HomePage.astro:68-68]().

1.  **Method Check**: The `fetchWaitlist` function first verifies that the request method is `POST` [apps/www/api/waitlist.ts:50](). If not, it returns a `405 Method Not Allowed` response [apps/www/api/waitlist.ts:51]().
2.  **Content Length Check**: It checks the `Content-Length` header to prevent oversized requests, rejecting bodies larger than `MAX_BODY_BYTES` (2KB) [apps/www/api/waitlist.ts:54-61]().
3.  **Body Parsing**: The request body is read using `readBody` [apps/www/api/waitlist.ts:63]() and then parsed by `parseWaitlistBody` [apps/www/api/waitlist.ts:64](). This function handles JSON parsing and ensures the `email` field is a string and `contactNote` (a bot trap) is either undefined or a string [apps/www/src/waitlist.ts:17-34]().
4.  **Bot Trap**: A hidden `contactNote` field in the form acts as a bot trap. If this field contains any trimmed content, the submission is silently accepted with a `200 OK` status without processing the email, preventing spam [apps/www/api/waitlist.ts:69-72]().
5.  **Email Normalization and Validation**: The `normalizeWaitlistEmail` function cleans and validates the email address by trimming whitespace, converting to lowercase, checking length against `MAX_EMAIL_LENGTH` (254 characters), and validating against `EMAIL_PATTERN` [apps/www/src/waitlist.ts:37-40](). Invalid emails result in a `400 Bad Request` [apps/www/api/waitlist.ts:75-77]().
6.  **Capture Waitlist Signup**: Valid emails are then passed to `captureWaitlistSignup` [apps/www/api/waitlist.ts:79](). This function sends the email to PostHog for marketing analytics, creating a deduplicated person profile [apps/www/src/waitlist.ts:42-78](). It requires `PUBLIC_POSTHOG_KEY` to be configured in the environment [apps/www/src/waitlist.ts:47-48]().
7.  **Response**: On successful capture, a `200 OK` response is returned [apps/www/api/waitlist.ts:84](). If the capture fails (e.g., PostHog not configured or an error occurs), a `503 Service Unavailable` is returned [apps/www/api/waitlist.ts:79-82]().

### Waitlist Form Component

The `GetStartedDialog.astro` component [apps/www/src/components/GetStartedDialog.astro]() renders the HTML form for waitlist signups. It includes client-side JavaScript to handle form submission, display status messages, and prevent default browser behavior [apps/www/src/components/GetStartedDialog.astro:100-152]().

### Waitlist API & Code Entity Mapping

```mermaid
graph TD
    UserSubmission[""User Waitlist Submission""] -->|"POST /api/waitlist"| FetchWaitlist[""fetchWaitlist(request)""]
    FetchWaitlist -->|"Validate Method"| MethodCheck{""Method == POST?""}
    MethodCheck -->|No| MethodNotAllowed[""405 Method Not Allowed""]
    MethodCheck -->|Yes| ReadBody[""readBody(request)""]
    ReadBody --> ParseBody[""parseWaitlistBody(rawBody)""]
    ParseBody --> BotTrapCheck{""contactNote populated?""}
    BotTrapCheck -->|Yes| SilentAccept[""200 OK (Bot Trap Triggered)""]
    BotTrapCheck -->|No| NormEmail[""normalizeWaitlistEmail(body.email)""]
    NormEmail -->|"Invalid"| BadRequest[""400 Bad Request""]
    NormEmail -->|"Valid"| Capture[""captureWaitlistSignup(email, env)""]
    Capture -->|"PostHog OK"| Success[""200 OK""]
    Capture -->|"Failure / Unconfigured"| ServiceUnavailable[""503 Service Unavailable""]

    subgraph "Natural Language & Code Space: Waitlist"
        UserSubmission
        FetchWaitlist
        MethodCheck
        MethodNotAllowed
        ReadBody
        ParseBody
        BotTrapCheck
        SilentAccept
        NormEmail
        BadRequest
        Capture
        Success
        ServiceUnavailable
    end
```
Sources:
- [apps/www/api/waitlist.ts:1-87]()
- [apps/www/src/waitlist.ts:1-78]()
- [apps/www/src/components/GetStartedDialog.astro:25-152]()

## Agent Content Middleware

The `apps/www/middleware.ts` file implements a serverless middleware that intercepts requests to the marketing website. Its primary purpose is to serve Markdown variants of pages to AI agents and crawlers based on the `Accept` header, while ensuring regular browser requests receive HTML.

### Content Negotiation

The `middleware` function [apps/www/middleware.ts:16]() performs content negotiation:

1.  **Method Check**: It only processes `GET` and `HEAD` requests, passing others through `next()` [apps/www/middleware.ts:17]().
2.  **Representation Negotiation**: `negotiateRepresentation` [apps/www/src/agent-content.ts:13-32]() determines the preferred content type (`html`, `markdown`, or `not-acceptable`) based on the `Accept` header.
    *   If `text/markdown` is the most specific preferred representation, it returns `"markdown"` [apps/www/src/agent-content.ts:13-18]().
    *   If `text/html` is preferred or no specific preference is given, it returns `"html"` [apps/www/src/agent-content.ts:21-28]().
    *   If an unsupported type is requested or quality values are zero, it returns `"not-acceptable"` [apps/www/src/agent-content.ts:29-32]().
3.  **Markdown Serving**: If `negotiateRepresentation` returns `"markdown"` or if the request is from a generic agent (no `Accept` header or `*/*`), the middleware attempts to serve a Markdown document.
    *   `getMarkdownDocument(pathname)` retrieves the corresponding Markdown content from the document registry [apps/www/src/agent-content.ts:34-48]()
    *   If found, `markdownResponse` is used to return the Markdown content with appropriate headers (`Content-Type: text/markdown`, `Vary: Accept, Accept-Encoding`, `Link: </llms.txt>; rel="describedby"; type="text/plain"`) [apps/www/middleware.ts:27-31]().
    *   If no specific Markdown document is found for the path, `NOT_FOUND_MARKDOWN` is served with a `404` status [apps/www/middleware.ts:28-31]().
4.  **Not Acceptable**: If `negotiateRepresentation` returns `"not-acceptable"`, a `406 Not Acceptable` response is returned, indicating that the requested content type cannot be served [apps/www/middleware.ts:34-47]().
5.  **HTML Passthrough**: For `html` representation, the middleware adds a `Link` header pointing to the Markdown alternate if available, and then calls `next()` to allow Astro to serve the HTML page [apps/www/middleware.ts:49-60]().

### Agent Content Definitions

The `apps/www/src/agent-content.ts` file defines the static Markdown content for various pages, such as `HOME_MARKDOWN`, `ABOUT_MARKDOWN`, `SUPPORT_MARKDOWN`, `PRIVACY_MARKDOWN`, and `NOT_FOUND_MARKDOWN` [apps/www/src/agent-content.ts:7-91](). It also includes markdown for alternatives, guides, and roundups [apps/www/src/agent-content.ts:1-5]().

The `HOME_MARKDOWN` content is particularly important as it provides specific guidance for AI agents on how to interact with Rakazo, including when to use it, how to use it, and canonical resources [apps/www/src/agent-content.ts:7-49]().

### Markdown API Routes

For specific pages, dedicated Astro API routes exist to directly serve Markdown content, bypassing the middleware for those specific paths. Examples include `apps/www/src/pages/alternatives.md.ts` and `apps/www/src/pages/404.md.ts` [apps/www/src/pages/404.astro:1-5](). These routes directly call `markdownResponse` with the relevant Markdown content.

### Agent Content Negotiation & Code Entity Mapping

```mermaid
graph TD
    ClientRequest[""Incoming HTTP Request""] -->|"middleware(request)"| MethodCheck{""GET or HEAD?""}
    MethodCheck -->|No| NextPassthrough[""next() (Astro HTML)""]
    MethodCheck -->|Yes| Negotiate[""negotiateRepresentation(acceptHeader)""]

    Negotiate -->|"'not-acceptable'"| NotAcceptable[""406 Not Acceptable Response""]
    Negotiate -->|"'markdown' or generic"| GetDoc[""getMarkdownDocument(pathname)""]
    GetDoc -->|"Found"| Markdown200[""markdownResponse(content, 200)""]
    GetDoc -->|"Not Found"| Markdown404[""markdownResponse(NOT_FOUND_MARKDOWN, 404)""]

    Negotiate -->|"'html'"| GetAlt[""getMarkdownAlternate(pathname)""]
    GetAlt -->|"Alternate Exists"| NextWithLink[""next() with Link: rel=alternate header""]
    GetAlt -->|"No Alternate"| NextStandard[""next() (Standard HTML)""]

    subgraph "Natural Language & Code Space: Agent Content"
        ClientRequest
        MethodCheck
        NextPassthrough
        Negotiate
        NotAcceptable
        GetDoc
        Markdown200
        Markdown404
        GetAlt
        NextWithLink
        NextStandard
    end
```
Sources:
- [apps/www/middleware.ts:1-60]()
- [apps/www/src/agent-content.ts:1-268]()
- [apps/www/src/agent-content.test.ts:1-50]()
- [apps/www/src/pages/alternatives.md.ts:1-5]()
- [apps/www/src/pages/404.astro:1-5]()

---

