# Authentication, Secrets & Logging

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/bot-secrets-router.test.ts](apps/api/src/bot-secrets-router.test.ts)
- [apps/web/src/components/SubscriptionGate.test.tsx](apps/web/src/components/SubscriptionGate.test.tsx)
- [apps/web/src/components/SubscriptionGate.tsx](apps/web/src/components/SubscriptionGate.tsx)
- [apps/web/src/lib/auth-capabilities.test.ts](apps/web/src/lib/auth-capabilities.test.ts)
- [apps/web/src/lib/auth-capabilities.ts](apps/web/src/lib/auth-capabilities.ts)
- [docs/bot-secrets.md](docs/bot-secrets.md)
- [packages/adapters/src/agent-environment.test.ts](packages/adapters/src/agent-environment.test.ts)
- [packages/adapters/src/agent-environment.ts](packages/adapters/src/agent-environment.ts)
- [packages/adapters/src/bot-secrets.test.ts](packages/adapters/src/bot-secrets.test.ts)
- [packages/adapters/src/bot-secrets.ts](packages/adapters/src/bot-secrets.ts)
- [packages/auth/src/identity-trust.test.ts](packages/auth/src/identity-trust.test.ts)
- [packages/auth/src/index.ts](packages/auth/src/index.ts)
- [packages/contracts/src/bot-secrets.test.ts](packages/contracts/src/bot-secrets.test.ts)
- [packages/contracts/src/bot-secrets.ts](packages/contracts/src/bot-secrets.ts)
- [packages/core/src/signup-policy.test.ts](packages/core/src/signup-policy.test.ts)
- [packages/core/src/signup-policy.ts](packages/core/src/signup-policy.ts)

</details>



This page documents the technical implementation of Authentication, Secrets management, and Logging within Rakazo, focusing on the packages `auth`, `core`, `adapters`, `contracts`, and `logging`. It covers Better Auth setup, identity trust, multi-origin rules, signup policies, encrypted secret stores, bot/run secrets, command variables, website logins, and structured logging with automated redaction of sensitive data.

---

## Purpose and Scope

This section details the design and implementation of:

- **Authentication & Identity Trust** via `packages/auth` and `packages/core`, built on top of `better-auth`, handling multi-origin support, session persistence, email verification, and concurrent signup gating via Prisma database transactions [packages/auth/src/index.ts:1-195](), [packages/core/src/signup-policy.ts:1-90]().
- **Secrets Management & Encrypted Store** via `packages/adapters` and `packages/contracts`, managing encrypted bot/run secrets (`bot_secrets`), reusable credentials, command environment variables, and website login payloads protected by deployment-bound encryption keys [packages/adapters/src/bot-secrets.ts:1-170](), [packages/contracts/src/bot-secrets.ts:1-160](), [docs/bot-secrets.md:1-95]().
- **Logging with Redaction** via `packages/logging`, introducing structured logs and automated redaction of sensitive information such as email addresses, tokens, passwords, and embedded secrets [packages/logging/src/redaction.ts:1-74]().

Sources: [packages/auth/src/index.ts:1-195](), [packages/adapters/src/bot-secrets.ts:1-170](), [packages/contracts/src/bot-secrets.ts:1-160](), [packages/logging/src/redaction.ts:1-74]()

---

## 1. Authentication & Identity Trust (`packages/auth`)

Rakazo implements authentication primarily with the `better-auth` library, customized with Prisma adapters and environment-driven policies. The package supports Better Auth setup with Prisma persistence, signup policy resolution, email verification, and concurrency locks for the first account.

### Key Components

- **`createAuth(prisma, env)`**: Factory function initializing the `better-auth` instance with configuration for secrets, base URLs, trusted origins, email providers, and hooks [packages/auth/src/index.ts:33-49]().
- **Signup Policy Resolution (`resolveSignupPolicy`)**:
  - Prioritizes database deployment settings (`deploymentSettings`) over environment variables so operators can toggle signups or modify allowlists live [packages/auth/src/index.ts:53-68]().
  - Uses `signupPolicyFromEnv(env)` as a fallback when deployment settings are uninitialized [packages/auth/src/index.ts:67]().
- **Concurrency Gated Admission (`holdFirstAccountGate`, `claimUnverifiedFirstAccount`)**:
  - Uses PostgreSQL advisory locks (`pg_advisory_xact_lock`) within transactions to serialize first-account admission across API processes [packages/auth/src/index.ts:80-168]().
  - Ensures that when signups are allowlisted and email delivery is unconfigured, exactly one unverified first account can claim deployment ownership without race conditions [packages/auth/src/index.ts:192-195](), [packages/core/src/signup-policy.ts:75-90]().
- **Trusted Origins & Session Hooks**:
  - Automatically matches localhost/127.0.0.1 twins for local development and handles extra origins (`rakazo://`, `exp://`) [packages/auth/src/index.ts:41]().
  - Provides hooks (`afterDeleteSession`, `afterReplaceSession`, `beforeDeleteUser`) to clean up session tokens and downstream bot state [packages/auth/src/index.ts:44-48]().

### Data Flow Diagram: Authentication Lifecycle and Signup Admission

```mermaid
graph TD
    A["IncomingAuthRequest"] --> B["BetterAuthHandler"]
    B --> C["resolveSignupPolicy"]
    C --> D{"IsFirstAccountOrAllowlisted"}
    D -- Yes --> E["holdFirstAccountGate"]
    E --> F["ExecutePrismaTransactionWithAdvisoryLock"]
    F --> G["claimUnverifiedFirstAccount"]
    G --> H["CreateUserAndBootstrapSpace"]
    D -- No --> I["StandardSignupOrSessionValidation"]
    I --> H
    H --> J["ReturnAuthSessionToken"]
```

Sources: [packages/auth/src/index.ts:53-195](), [packages/core/src/signup-policy.ts:64-90]()

---

## 2. Secrets Management & Bot/Run Secrets (`packages/adapters` & `packages/contracts`)

Rakazo provides a robust multi-tier secret management framework supporting reusable API credentials, shell command environment variables, and website login credentials stored in the `bot_secrets` database table.

### Secret Types and Storage (`packages/contracts/src/bot-secrets.ts`, `docs/bot-secrets.md`)

- **Reusable HTTP Credentials (`BotSecretAuth`)**:
  - Supports `bearer`, named `header` (with SSRF-safe header name validation), and `basic` authentication [packages/contracts/src/bot-secrets.ts:25-35]().
  - Stored encrypted using AES-256-GCM via `EncryptedSecretStore` bound to the deployment's encryption key and scoped by user, space, and bot [packages/adapters/src/bot-secrets.test.ts:24-38](), [docs/bot-secrets.md:19]().
- **Command Variables (`type: "command"`)**:
  - Values exported directly into a bot's shell environment [docs/bot-secrets.md:43-56]().
  - Converted to uppercase environment variable names with hyphens replaced by underscores (e.g., `netbird-setup-key` -> `$NETBIRD_SETUP_KEY`) [packages/contracts/src/bot-secrets.ts:123-125]().
  - Guarded against path/runtime injection by `commandVariableProblem()` which rejects reserved variables like `PATH`, `NODE_OPTIONS`, `LD_*`, and `RAKAZO_*` [packages/contracts/src/bot-secrets.ts:47-120]().
- **Website Logins (`type: "login"`)**:
  - Stores encrypted username/password payloads retrieved by bots for automated login flows (`browser_snapshot` and `fill_secret`) [docs/bot-secrets.md:69-95]().

### Secret Request Execution Flow

```mermaid
graph TD
    A["BotRequestSecretTool"] --> B["normalizeSecretDestination"]
    B --> C["ValidateOriginAndSSRFGuards"]
    C --> D["EncryptedSecretStoreLoad"]
    D --> E["InjectCredentialIntoHeaderOrEnv"]
    E --> F["ExecuteRemoteRequestWithTimeoutAndCap"]
    F --> G["RedactCredentialEchoesFromResponse"]
    G --> H["ReturnRedactedBodyToAgent"]
```

Sources: [packages/adapters/src/bot-secrets.ts:77-170](), [packages/contracts/src/bot-secrets.ts:25-147](), [docs/bot-secrets.md:1-95]()

---

## 3. Messaging and Identity Provisioning (`packages/db`)

As part of extended authentication and integration support, Rakazo provisions synthetic messaging identities for inbound webhooks from external platforms (Slack, Telegram, Feishu, WhatsApp).

- **`provisionMessagingIdentity()`**:
  - Maps external addresses to synthetic user records in the `@messaging.invalid` email domain [packages/core/src/signup-policy.ts:19-22]().
  - Automatically initializes isolated workspaces, bots, and threads for the synthetic user.
  - Ensures concurrency safety so duplicate inbound events do not duplicate records.

Sources: [packages/db/src/messaging.ts:1-171]()

---

## 4. Signup Policy and Email Governance (`packages/core`)

Signup policies dictate admission rules across self-hosted and cloud deployments:

- **Allowlist Parsing (`parseAllowlist`, `emailAllowed`)**:
  - Splits comma-separated allowlists into normalized lowercase entries supporting exact matches and domain wildcards (`@company.com`) [packages/core/src/signup-policy.ts:1-17]().
- **Admission Decisions (`allowlistedSignupAdmission`, `firstAccountClaimDecision`)**:
  - Evaluates whether new signups require email verification (`verify`), can proceed openly (`open`), or must await delivery setup (`needs-delivery`) [packages/core/src/signup-policy.ts:64-73]().

Sources: [packages/core/src/signup-policy.ts:1-90]()

---

## 5. Logging with Redaction (`packages/logging`)

Rakazo implements structured logging combined with automated redaction to eliminate secrets, passwords, tokens, and personally identifiable information from log outputs.

- **Redaction Targets (`redactBindings`, `redactSensitiveText`)**:
  - Recursively inspects object keys and string payloads for sensitive properties (`authorization`, `token`, `password`, `email`, `secret`) [packages/logging/src/redaction.ts:1-51]().
  - Uses regular expression scanning to redact embedded JWTs, bearer tokens, and API keys within free-text strings [packages/logging/src/redaction.ts:53-70]().
  - Safely serializes circular references as `[Circular]` [packages/logging/src/redaction.ts:20]().

### Logging Redaction Flow

```mermaid
graph TD
    A["RawLogObject"] --> B["redactBindings"]
    B --> C{"InspectValueType"}
    C -- String --> D["redactSensitiveTextRegex"]
    C -- Object --> E["RecursivelyRedactNestedKeys"]
    C -- Error --> F["RedactErrorMessageAndStack"]
    D & E & F --> G["ReturnSanitizedLogPayload"]
```

Sources: [packages/logging/src/redaction.ts:1-74](), [packages/logging/src/redaction.test.ts:1-108]()

---

## Map: Natural Language to Code Entities in Authentication & Secrets

```mermaid
classDiagram
    class AuthEnv {
      +string secret
      +string baseURL
      +string webOrigin
      +string signupsEnabled
      +string signupAllowlist
    }

    class createAuth {
      +prisma PrismaClient
      +AuthEnv env
    }

    class SignupPolicy {
      +resolveSignupPolicy()
      +holdFirstAccountGate()
      +claimUnverifiedFirstAccount()
      +emailAllowed()
    }

    class EncryptedSecretStore {
      +put()
      +load()
    }

    class BotSecretManager {
      +normalizeSecretDestination()
      +loadBotCommandEnvironment()
      +shellCommandEnvironment()
    }

    class LoggingRedactor {
      +redactBindings()
      +redactSensitiveText()
    }

    AuthEnv --> createAuth : configures
    createAuth --> SignupPolicy : governs
    BotSecretManager --> EncryptedSecretStore : encryptsDecrypts
    LoggingRedactor <.. BotSecretManager : sanitizes
```

Sources: [packages/auth/src/index.ts:33-195](), [packages/adapters/src/bot-secrets.ts:77-170](), [packages/logging/src/redaction.ts:1-74]()

---

## Map: Request Authorization & Secret Injection Code Flow

```mermaid
flowchart LR
    subgraph IncomingRequest
      R["APIHTTPRequest"]
    end

    subgraph AuthLayer
      B["betterAuthHandler"]
      SP["resolveSignupPolicy"]
    end

    subgraph SecretSubsystem
      NR["normalizeSecretDestination"]
      SS["EncryptedSecretStore"]
      RC["requestWithBotSecret"]
    end

    R --> B
    B --> SP
    SP --> RC
    RC --> NR
    NR --> SS
```

Sources: [packages/auth/src/index.ts:53-68](), [packages/adapters/src/bot-secrets.ts:77-170]()

---

## References

- Authentication and signup policy implementation: [packages/auth/src/index.ts:1-195]()
- Bot secrets, command variables, and website login structures: [packages/adapters/src/bot-secrets.ts:1-170](), [packages/contracts/src/bot-secrets.ts:1-160](), [docs/bot-secrets.md:1-95]()
- Signup policy rules and admission logic: [packages/core/src/signup-policy.ts:1-90]()
- Structured logging and automatic redaction: [packages/logging/src/redaction.ts:1-74]()

Sources: [packages/auth/src/index.ts:1-195](), [packages/adapters/src/bot-secrets.ts:1-170](), [packages/contracts/src/bot-secrets.ts:1-160](), [packages/core/src/signup-policy.ts:1-90](), [packages/logging/src/redaction.ts:1-74]()

---

