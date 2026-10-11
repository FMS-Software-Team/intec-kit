# Skills, Scratchpad & Routines

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/agent-skills.test.ts](apps/api/src/agent-skills.test.ts)
- [apps/api/src/agent-skills.ts](apps/api/src/agent-skills.ts)
- [apps/api/src/github-webhook.ts](apps/api/src/github-webhook.ts)
- [apps/api/src/messaging-inbound.test.ts](apps/api/src/messaging-inbound.test.ts)
- [apps/api/src/messaging-inbound.ts](apps/api/src/messaging-inbound.ts)
- [apps/api/src/webhook-inbound.ts](apps/api/src/webhook-inbound.ts)
- [apps/api/src/webhook.test.ts](apps/api/src/webhook.test.ts)
- [apps/api/src/webhook.ts](apps/api/src/webhook.ts)
- [apps/mobile/app/routine.tsx](apps/mobile/app/routine.tsx)
- [apps/mobile/lib/routine.test.ts](apps/mobile/lib/routine.test.ts)
- [apps/mobile/lib/routine.ts](apps/mobile/lib/routine.ts)
- [apps/web/e2e/group-chats.spec.ts](apps/web/e2e/group-chats.spec.ts)
- [apps/web/e2e/routine-crud.spec.ts](apps/web/e2e/routine-crud.spec.ts)
- [apps/web/e2e/shared-memory-save.spec.ts](apps/web/e2e/shared-memory-save.spec.ts)
- [apps/web/e2e/slash-skills.spec.ts](apps/web/e2e/slash-skills.spec.ts)
- [apps/web/src/pages/RoutineEditor.tsx](apps/web/src/pages/RoutineEditor.tsx)
- [apps/web/src/pages/ScratchpadSection.tsx](apps/web/src/pages/ScratchpadSection.tsx)
- [packages/adapters/src/builtin-skills.ts](packages/adapters/src/builtin-skills.ts)
- [packages/adapters/src/index.test.ts](packages/adapters/src/index.test.ts)
- [packages/adapters/src/schedule-tools.test.ts](packages/adapters/src/schedule-tools.test.ts)
- [packages/adapters/src/schedule-tools.ts](packages/adapters/src/schedule-tools.ts)
- [packages/adapters/src/scratchpad-context.test.ts](packages/adapters/src/scratchpad-context.test.ts)
- [packages/adapters/src/scratchpad-context.ts](packages/adapters/src/scratchpad-context.ts)
- [packages/adapters/src/scratchpad-tools.test.ts](packages/adapters/src/scratchpad-tools.test.ts)
- [packages/adapters/src/scratchpad-tools.ts](packages/adapters/src/scratchpad-tools.ts)
- [packages/adapters/src/secrets.ts](packages/adapters/src/secrets.ts)
- [packages/adapters/src/skill-tools.test.ts](packages/adapters/src/skill-tools.test.ts)
- [packages/adapters/src/skill-tools.ts](packages/adapters/src/skill-tools.ts)
- [packages/core/src/action-approval.test.ts](packages/core/src/action-approval.test.ts)
- [packages/core/src/action-approval.ts](packages/core/src/action-approval.ts)
- [packages/core/src/agent-skill.test.ts](packages/core/src/agent-skill.test.ts)
- [packages/core/src/agent-skill.ts](packages/core/src/agent-skill.ts)
- [packages/core/src/cron.test.ts](packages/core/src/cron.test.ts)
- [packages/core/src/cron.ts](packages/core/src/cron.ts)
- [packages/core/src/speech-text.ts](packages/core/src/speech-text.ts)
- [packages/db/prisma/migrations/20260825100000_agent_skills/migration.sql](packages/db/prisma/migrations/20260825100000_agent_skills/migration.sql)
- [packages/db/prisma/migrations/20260825103000_agent_skills_name_ci/migration.sql](packages/db/prisma/migrations/20260825103000_agent_skills_name_ci/migration.sql)

</details>



This page details the implementation of agent skills (`SKILL.md` parsing, built-in and user-defined skills, slash commands, tool bindings), scratchpad items (durable open-work tracking, tools, and runtime context), and routines (cron schedules, presets, wakeup drivers, webhook/GitHub triggers, and schedule tools).

---

## 1. Agent Skills (`SKILL.md`, Catalog & Tooling)

Rakazo supports reusable assistant recipes using the `SKILL.md` format. Skills consist of YAML frontmatter (`name`, `description`, and optional fields) followed by a Markdown instruction body.

### Parsing and Building (`agent-skill.ts`)
The core library parses and serializes SKILL.md documents, manages catalog instruction injection, extracts user-forced skills from prompt prefixes, and matches routine skill mentions [packages/core/src/agent-skill.ts:7-170]():
- `parseSkillMd(content: string)`: Splits the frontmatter fence (`---`), parses YAML keys, and validates that `name` (max 80 chars) and `description` (max 2000 chars) are present [packages/core/src/agent-skill.ts:64-89]().
- `buildSkillMd(...)`: Serializes a skill record back into a YAML frontmatter fence with alphabetical ordering of custom keys and preserved body formatting [packages/core/src/agent-skill.ts:92-118]().
- `formatSkillsCatalogInstruction(entries)`: Formats the active catalog into an LLM instruction block instructing the agent when to call `skill_read` [packages/core/src/agent-skill.ts:124-135]().
- `extractForcedSkillName(prompt)`: Detects prefix-forced skills like `/Name` or `Use skill: Name` in user prompts [packages/core/src/agent-skill.ts:145-155]().

Sources: [packages/core/src/agent-skill.ts]()

### Built-in & Database Skill Records (`skill-tools.ts`)
Skills are loaded from built-in definitions (`BUILTIN_AGENT_SKILLS`) and persistent database records (`AgentSkill` model mapped via Prisma) [packages/adapters/src/skill-tools.ts:11-94]():
- `listAgentSkillRecords`: Queries workspace/user skill rows and merges them with built-ins [packages/adapters/src/skill-tools.ts:85-94]().
- Tool wrappers (`skillReadFromTool`, `skillCreateFromTool`, `skillUpdateFromTool`, `skillDeleteFromTool`) expose these as agent tools (`SKILL_TOOL_NAMES`) while safeguarding read-only built-in and plugin skills [packages/adapters/src/skill-tools.ts:13-217]().

Database uniqueness for skills is enforced case-insensitively per workspace/user via a lower-name unique index migration [packages/db/prisma/migrations/20260825103000_agent_skills_name_ci/migration.sql:64-65]().

Sources: [packages/adapters/src/skill-tools.ts](), [packages/db/prisma/migrations/20260825103000_agent_skills_name_ci/migration.sql]()

### Slash Commands & UI Picker
In the chat composer, typing `/` opens the slash picker, which prioritizes user and built-in skills above actions and settings [apps/web/e2e/slash-skills.spec.ts:4-36](). Selected skills are represented as removable chips in the UI before prompt submission [apps/web/e2e/slash-skills.spec.ts:46-56]().

Title: "Natural Language Skill Activation to Code Execution"
```mermaid
graph TD
    UserPrompt["User Prompt with `/Daily standup`"] --> Extract["extractForcedSkillName()"]
    Extract --> Found["Forced Skill Name: Daily standup"]
    Found --> PromptBuilder["formatForcedSkillPrompt()"]
    PromptBuilder --> LLM["Pi Agent Runtime"]
    
    subgraph "Code Entity Space"
        Extract["extractForcedSkillName() packages/core/src/agent-skill.ts:145-155"]
        PromptBuilder["formatForcedSkillPrompt() packages/core/src/agent-skill.ts:137-142"]
        LLM["PiAgentRuntime packages/core/src/pi-runtime.ts"]
    end
```
Sources: [packages/core/src/agent-skill.ts]()

---

## 2. Scratchpad Tools & Context

The scratchpad subsystem provides bots with durable open-work items (tasks, notes, parked items) that persist across turns and runs.

### Scratchpad Tools & Runtime Context
- **Tools (`scratchpad-tools.ts`)**: Exposes `scratchpad_list`, `scratchpad_create`, `scratchpad_update`, and `scratchpad_remove` to allow agents to track open-work items [packages/adapters/src/scratchpad-tools.ts:1-200]().
- **Context Injection (`scratchpad-context.ts`)**: Injects open scratchpad items into the agent's system instructions so the assistant maintains situational awareness of active checklist items [packages/adapters/src/scratchpad-context.ts:1-50]().
- **Web UI (`ScratchpadSection.tsx`)**: Renders active open-work items in the bot configuration panel with checkboxes to mark items as done, park items, or delete them [apps/web/src/pages/ScratchpadSection.tsx:9-200]().

Sources: [packages/adapters/src/scratchpad-tools.ts](), [packages/adapters/src/scratchpad-context.ts](), [apps/web/src/pages/ScratchpadSection.tsx]()

---

## 3. Routines, Cron & Triggers

Routines enable bots to run autonomously on schedules or in response to external events (webhooks, GitHub deliveries, messaging events).

### Cron Parsing and Presets (`cron.ts`)
Routine schedules are backed by cron expressions and human-friendly presets implemented via `croner` [packages/core/src/cron.ts:1-190]():
- `cronFromPreset(input)`: Maps preset frequencies ("Every day", "Weekdays", "Interval", "Advanced", etc.) to 5-field cron strings or `@once` for one-shot routines [packages/core/src/cron.ts:68-86]().
- `presetFromCron(cron)`: Decodes raw cron expressions back into UI-editable preset structures [packages/core/src/cron.ts:88-141]().
- `nextCronDate(cron, from, timezone)`: Computes the next scheduled execution date using the specified IANA timezone [packages/core/src/cron.ts:192-199]().

Sources: [packages/core/src/cron.ts]()

### Triggers & Schedule Tools
Routines support multiple trigger sources:
1. **Cron Schedules**: Recurring or one-time (`@once`) schedules [packages/core/src/cron.ts:14-18]().
2. **Webhooks**: Custom HTTP endpoints secured with keys/headers [apps/api/src/webhook.ts:39-100]().
3. **GitHub Events**: Verified deliveries via signature verification [apps/api/src/webhook.ts:102-102]().
4. **Messaging Events**: Incoming messages from connected platforms [apps/api/src/webhook.ts:39-100]().

Routine operations are managed through schedule tools, and users can perform immediate test runs from the UI [apps/web/e2e/routine-crud.spec.ts:135-151]().

Title: "Routine Trigger Flow to Execution"
```mermaid
graph TD
    Trigger["Cron / Webhook / GitHub Event"] --> WakeupDriver["Background Worker WakeupDriver"]
    WakeupDriver --> ResolveNext["resolveRoutineNextRunAt()"]
    ResolveNext --> RunExecutor["createRunExecutor()"]
    RunExecutor --> Agent["PiAgentRuntime Execution"]

    subgraph "Code Entity Space"
        ResolveNext["resolveRoutineNextRunAt() packages/core/src/cron.ts:182-190"]
        WakeupDriver["Graphile Worker apps/worker"]
        RunExecutor["createRunExecutor() apps/api/src/"]
    end
```
Sources: [packages/core/src/cron.ts](), [apps/api/src/webhook.ts]()

---

