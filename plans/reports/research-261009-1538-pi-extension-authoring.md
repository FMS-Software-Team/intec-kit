# Pi Extensions — Authoring Reference

- **Researched:** 2026-10-09 15:38 (Asia/Saigon)
- **Target:** pi `@earendil-works/pi-coding-agent` v1.1.0 (installed locally); API surface read from `main` on GitHub
- **Scope:** everything needed to start writing and loading an extension. Not covered: custom provider streaming internals, virtual models, MCP server authoring (separate docs, linked below).

## Outcome (read this first)

An extension is a TypeScript module that exports a default factory receiving `ExtensionAPI`. Pi loads it with jiti, so **there is no build step**: drop a `.ts` file into `~/.pi/agent/extensions/`, run `/reload` (or start pi), and it is live. Everything an extension can do hangs off the factory argument: `pi.on(...)` for lifecycle events, `pi.registerTool/Command/Shortcut/Flag(...)`, `pi.registerProvider/McpServer/VirtualModel(...)`, `pi.sendMessage/appendEntry(...)`, `pi.exec(...)`, `pi.events`.

The best reference on this machine is not the docs — it is `/home/vif/.pi/agent/extensions/compaction-policy.ts` (66 lines, event-driven, correct error handling) and `/home/vif/.pi/agent/extensions/pi-footer-cache-tps.ts` (footer/status). The API type surface is `ExtensionAPI` in [`types.ts`](https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/src/core/extensions/types.ts).

The only formally verified facts about a running extension are: it runs **in-process with full OS permissions**, it can read prompts, files, credentials and session history, and a throw from an event handler can take the node process down. Treat everything as privileged code.

---

## 1. When to write an extension at all

| Need | Use |
|---|---|
| Instructions, workflow, domain knowledge for the model | **Skill** or prompt template — cheaper, no code |
| External system already speaks MCP | MCP server (`mcp.json` / `pi.registerMcpServer`) |
| Model-callable operation with validation, state, rendering | **Extension tool** |
| `/command`, hotkey, CLI flag | **Extension** |
| Block/confirm/modify tool calls, inject context, react to session lifecycle | **Extension event handler** |
| New model provider, OAuth, request routing | **Extension provider** |
| Persistent UI (footer, header, widget, overlay) | **Extension UI** |

Rule of thumb: if the deliverable is text the model reads, it is a skill. If it is behavior — code that must run, state that must survive, UI that must render — it is an extension.

## 2. Where it loads and how to iterate

| Location | Scope | Notes |
|---|---|---|
| `~/.pi/agent/extensions/*.ts\|*.js` | user, every project | auto-discovered; a subdirectory needs `index.ts`/`index.js` |
| `<project>/.pi/extensions/` | project | loads **after project trust** is granted |
| `extensions` array in `settings.json` / `.pi/settings.json` | either | files or directories; supports `!`, `+path`, `-path` filters |
| `packages` array (`pi install npm:…` \| `git:…` \| local path) | either | distributable bundles of extensions+skills+prompts+themes |
| `pi --extension ./x.ts` / `-e` | one invocation | the dev loop; also accepts a directory or package source |
| `builtin:<name>` | pi itself | how pi ships its own `mcp`, `codemode`, `tool-search`, `llama.cpp`; `-builtin:<name>` disables |

Development loop: `pi --extension ./my-ext.ts` for a scratch run, or copy into `~/.pi/agent/extensions/` and `/reload` in a live session. `/reload` replaces the whole extension runtime — code after it must not touch state captured from the old runtime. Flags registered by extensions are read with `pi.getFlag(name)`.

Non-interactive runs still load extensions: modes are `tui`, `rpc`, `json`, `print`. Guard terminal-only UI with `ctx.mode === "tui"`, and interactions that RPC can forward with `ctx.hasUI`. Tool and event logic must stay independent of rendering.

## 3. Minimal working extension

```typescript
// ~/.pi/agent/extensions/hello.ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("hello", {
    description: "Show a greeting",
    handler: async (args, ctx) => ctx.ui.notify(`Hello, ${args || "world"}!`, "info"),
  });

  pi.registerTool({
    name: "greet",
    label: "Greeting",
    description: "Generate a greeting",
    parameters: Type.Object({ name: Type.String({ description: "Name to greet" }) }),
    async execute(_toolCallId, params) {
      return { content: [{ type: "text", text: `Hello, ${params.name}!` }], details: {} };
    },
  });
}
```

Verify: `pi --extension ./hello.ts` → `/hello` should notify, and `greet` should appear as a tool. Two schema imports both work: `typebox` (used by examples) and `@earendil-works/pi-ai`. Use `StringEnum([...] as const)` from `@earendil-works/pi-ai` for string enums; `Type.Union([Type.Literal(...)])` breaks Google API compatibility.

## 4. Integration points

| Capability | API | Notes |
|---|---|---|
| React to lifecycle | `pi.on(event, handler)` | returns an unsubscribe function |
| Model-callable operation | `pi.registerTool({...})` | see §6 |
| `/command` | `pi.registerCommand(name, {description, handler, getArgumentCompletions})` | handler gets `ExtensionCommandContext` |
| Hotkey | `pi.registerShortcut(keyId, {handler})` | |
| CLI flag | `pi.registerFlag(name, {type: "boolean"\|"string", default})` + `pi.getFlag(name)` | |
| Message into session | `pi.sendMessage(...)`, `pi.sendUserMessage(...)` | user message always triggers a turn |
| Persist without context cost | `pi.appendEntry(customType, data)` | pair with `pi.registerEntryRenderer` to show it |
| Session metadata | `pi.setSessionName`, `pi.getSessionName`, `pi.setLabel(entryId, label)` | |
| Tools/model/thinking control | `pi.getActiveTools()`, `pi.setActiveTools(names)`, `pi.getAllTools()`, `pi.setModel(m)`, `pi.setThinkingLevel(l)` | active set = what the model sees |
| Shell out | `pi.exec(command, args, options)` | preferred over spawning yourself |
| Provider / MCP / virtual model | `pi.registerProvider`, `pi.registerMcpServer`, `pi.registerVirtualModel` | all have `unregister*` counterparts |
| Extension↔extension | `pi.events` (shared `EventBus`) | |
| Rendering | `pi.registerToolRenderer`, `registerMessageRenderer`, `registerEntryRenderer`, `registerMarkdownTransformer` | |
| Settings read | `pi.getSettings()` | merged global+project |

`ExtensionContext` (the `ctx` in every handler) gives `ctx.ui`, `ctx.mode`, `ctx.hasUI`, `ctx.cwd`, `ctx.sessionManager` (read-only), `ctx.modelRegistry`, `ctx.model`, `ctx.scopedModels`, `ctx.thinkingLevel`, `ctx.isIdle()`, `ctx.signal`, `ctx.abort()`, `ctx.getContextUsage()`, `ctx.compact()`, `ctx.getSystemPrompt()`, `ctx.shutdown()`.

Command handlers additionally get `waitForIdle()`, `newSession()`, `fork()`, `navigateTree()`, `switchSession()`, `reload()`, `getSystemPromptOptions()`. **Those session operations are command-only on purpose** — calling them from lifecycle handlers can deadlock the runtime. Session replacement invalidates the old context: capture plain data, then use the fresh context passed to `withSession`.

## 5. Events

Handlers run in extension-load order and are awaited. `pi.on()` returns an unsubscribe function; changing registrations does not affect a dispatch already in progress. Only some events can transform data — use the declared result type of each event instead of guessing.

| Group | Events | Actionable |
|---|---|---|
| Startup/resources | `project_trust` (personal/CLI extensions only), `resources_discover`, `mcp_servers_change` | `resources_discover` adds skill/prompt/theme paths |
| Session | `session_start` (`startup\|reload\|new\|resume\|fork`), `session_info_changed`, `session_before_switch`, `session_before_fork`, `session_before_compact`, `session_compact`, `session_compact_failed`, `session_before_tree`, `session_tree`, `session_shutdown` | `before_*` can `{cancel:true}` |
| Context/prompt | `context` (no system messages), `context_with_system` (full transcript, you own the prompt), `before_agent_start` (`prompt`, `systemPrompt`, mutable `systemPromptOptions`) | can append a custom message or replace the prompt |
| Provider | `before_provider_request`, `before_provider_headers` (mutate headers in place), `after_provider_response`, `provider_stream_event` | first two can rewrite |
| Agent | `agent_start`, `agent_end`, `turn_start`, `turn_end`, `agent_before_settle`, `agent_settled` | `turn_end` / `agent_before_settle` may chain entries and return `continue: true` **once** — guard the condition or it loops |
| Messages | `message_start`, `message_update`, `message_end` | `message_end` may replace the message (same role) |
| Tools | `tool_call` (mutate `event.input` in place, or `{block:true, reason}`, `{terminate:true}`), `tool_result` (replace `content`/`details`/`structuredContent`/`isError`), `tool_execution_start/update/end` | `tool_call`/`tool_result` are the interception points |
| Model/UI | `model_select`, `thinking_level_select`, `ui_prompt_start`, `ui_prompt_end` | notification |
| Input | `input` (`{action:"continue"\|"transform"\|"handled"}`), `user_bash` (`{operations}` or `{result}`, `undefined` passes through) | `input` can rewrite the prompt before the agent |
| Cache | `cache_warming_decision` (`{action:"warm"\|"stop"}`, last writer wins) | |

Two contracts that bite:

- `tool_call` handlers that **throw block the tool** (fail-safe). A thrown exception inside any handler is reported to the user and execution continues — except where it is explicitly fail-safe.
- `tool_result` handlers that redact `content` must also replace `structuredContent`, otherwise the structured payload survives.
- Prefer `before_agent_start`'s `systemPromptOptions` (sections, selected tools, guidelines) over returning a whole `systemPrompt`: pi then appends a transcript delta instead of replacing the prompt and invalidating the provider cache.

## 6. Tools in detail

`ToolDefinition` fields that matter:

| Field | Purpose |
|---|---|
| `name`, `label`, `description` | model-facing identity |
| `parameters` | TypeBox schema, validated by pi before `execute` |
| `promptSnippet` | one-line entry in the default system prompt's tool list; without it a custom tool is omitted there |
| `promptGuidelines` | extra guideline bullets while the tool is active |
| `execute(toolCallId, params, signal, onUpdate, ctx)` | must return `{content, details}`; `details: undefined` when nothing structured |
| `outputSchema` + `structuredContent` | declare when the result is data; models still get `content`, codemode scripts get `structuredContent` |
| `exposure` | `direct` (default), `model-only`, `codemode`, `deferred`, `hidden` |
| `executionMode` | `sequential` when the tool shares mutable state; tool calls in one assistant message otherwise run in parallel |
| `annotations` | `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` — MCP semantics; permission extensions read them |
| `renderCall` / `renderResult` | transcript + HTML export rendering |
| `prepareLoadout` | for orchestrator tools that rewrite what the model sees |
| `prepareArguments` | compat shim before schema validation |
| `defaultActive` | register inactive and enable later, e.g. from `session_start` |

Rules:

- Throw from `execute()` for a failure; returning an object does not mark an error. To fail *with* data, return `isError: true` plus `structuredContent`.
- `terminate: true` ends the agent loop only when **every** result in the batch agrees.
- File-mutating tools should wrap the whole read-modify-write in `withFileMutationQueue()`.
- Truncate large model-facing output and tell the model where the full output lives.
- `ctx.executeTool(name, args, {signal, onUpdate})` runs other tools through the same validation and hooks; it never rejects — failures come back as `isError: true`. Nested calls are recorded as `nestedCalls` on the parent result and their usage is added to the parent's reported usage.
- Tools cannot be unregistered; withdraw one by re-registering the same name with `exposure: "hidden"`.

## 7. State: pick the storage by its role in the conversation

| State | Storage | Why |
|---|---|---|
| Tool state that follows the active branch | tool-result `details` | survives branching automatically |
| Durable data excluded from model context | `pi.appendEntry(customType, data)` | not sent to the model |
| Content that must be sent to the model | `pi.sendMessage(...)` | appears in context |
| Data outside one session (caches, credentials, indexes) | external file/DB | pi does not manage it |

Reconstruct branch-sensitive state from `ctx.sessionManager.getBranch()` on `session_start` — **never** by replaying every file entry, because abandoned branches are alternative histories. `session_tree` is the other reconstruction point after tree navigation. The canonical implementation is `examples/extensions/todo.ts`.

## 8. UI

Start with `ctx.ui`; build a custom component only when the interaction needs its own rendering, input, focus or lifecycle (`ctx.ui.custom()`, overlay supported). Never create a second terminal renderer.

Direct dialogs and status: `select`, `confirm`, `input`, `editor` (all accept `{signal, timeout}`), `notify(message, "info"|"warning"|"error")`, `setStatus(key, text)`, `setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setTitle`, `setWidget(key, lines|factory, {placement})`, `setFooter(factory)`, `setHeader(factory)`, `setEditorComponent(factory)` (+ `CustomEditor` base class), `addAutocompleteProvider`, `pasteToEditor` / `setEditorText` / `getEditorText`, `theme` / `getTheme` / `setTheme` / `getAllThemes`, `getToolsExpanded` / `setToolsExpanded`, `onTerminalInput`.

For custom components: every line must fit the supplied width (use `visibleWidth`, `truncateToWidth`, `sliceByColumn`, `wrapTextWithAnsi` — not `String.length`), cache by width and clear that cache in `invalidate()`, call `tui.requestRender()` after state changes, and use `matchesKey`/`Key` plus the injected `KeybindingsManager`. Full guidance: `docs/tui.md`.

## 9. Lifecycle and correctness rules (the ones that cause incidents)

1. **The factory must be side-effect-light.** Do not start processes, sockets, watchers or timers there — some invocations load extensions without starting a session. Start long-lived resources from `session_start` or from the command/tool that needs them.
2. **Close everything in `session_shutdown`**, idempotently: cancellation, reload, session replacement and process exit all converge there.
3. **Catch inside handlers.** A stale context (captured before reload/session replacement) throws on first use, and an uncaught throw from a handler can kill the node process — the symptom appears far from the cause. `compaction-policy.ts` documents exactly this incident; wrap handler bodies in `try/catch` and degrade quietly.
4. **Do not call command-only session APIs from lifecycle handlers** (deadlock). Use `ctx.signal` for nested work owned by an active turn; idle/command events often have no signal, so do not assume one.
5. **Do not assume sibling tool calls exist** — calls from one assistant message may run in parallel.
6. **Guard continuation**: `turn_end` / `agent_before_settle` returning `continue: true` unconditionally loops.
7. **Keep behavior mode-independent**, and never trust `ctx.hasUI` to imply `tui`.

## 10. Packaging and distribution

Simplest package layout (no manifest needed):

```text
my-pi-package/
├── package.json          # keywords: ["pi-package"] for gallery discovery
├── extensions/           # *.ts, *.js, or <dir>/index.ts
├── skills/  prompts/  themes/
```

Explicit manifest when paths differ:

```json
{ "pi": { "extensions": ["./src/extension.ts"], "skills": [], "prompts": [], "themes": [] } }
```

Dependency rule (pi warns if violated): list host-provided packages — `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox` — under `peerDependencies` with `"*"` and **never** under `dependencies`; a physical copy bypasses pi's module mapping and creates duplicate classes/registries. Other runtime deps go in `dependencies`; use `with-deps/` as the reference. Install/update with `pi install <source>`, `pi list`, `pi update --extensions`, `pi config`.

## 11. Reference implementations on this machine

| File | Shows |
|---|---|
| `~/.pi/agent/extensions/compaction-policy.ts` | event handlers, throttling, backoff, defensive try/catch, why handler throws are dangerous |
| `~/.pi/agent/extensions/pi-footer-cache-tps.ts` | footer/status integration |
| `~/.pi/agent/extensions/orca-titlebar-spinner.ts` | title/spinner animation, session-scoped timers |
| `~/.pi/agent/extensions/agentkit-hooks-engineer/index.ts` | a large extension that shells out to hook scripts and guards tool calls (closest analogue to an intec-kit integration) |
| pi `examples/extensions/` | 60+ focused examples; `README.md` in that directory is the index |

## 12. Checklist before writing the first line

1. Pick exactly one integration point from §4 and name the event or registration it needs; a skill is still an option.
2. Decide where it lives (user dir for personal, `.pi/extensions/` for project-scoped, package if shared).
3. Decide state storage per §7, and whether it must survive branching.
4. Decide the non-interactive behavior (json/print) before the TUI behavior.
5. Write the fail-safe path first (what happens when the external thing is missing or the user has no UI).
6. Run `pi --extension ./file.ts`, then `/reload` in a real session; check no error lines appear in pi's extension list.

## Unresolved questions

- **API drift:** `types.ts` was read from `main`, while the installed package is 1.1.0. If a signature differs at compile time, the installed `node_modules/@earendil-works/pi-coding-agent/dist` declarations are authoritative.
- **What the extension is for is not specified.** The decision table (§1/§4) is the fork in the road: a tool that wraps the `intec` CLI, a guard on tool calls, or a status/footer surface lead to very different skeletons. Confirm which before implementation.
- Two docs not reviewed in depth here (out of scope, not missing): `docs/custom-provider.md` (provider streaming, OAuth) and `docs/virtual-models.md` (per-request model routing).

## Sources

- `docs/extensions.md`, `docs/tui.md`, `docs/packages.md`, `docs/configuration.md`, `docs/settings.md` — `@earendil-works/pi-coding-agent@1.1.0` (fetched 2026-10-09 via unpkg).
- `src/core/extensions/types.ts` (GitHub `main`) — full `ExtensionAPI`, event, tool, context and provider type surface.
- `examples/extensions/README.md`, `hello.ts`, `todo.ts`, `dynamic-tools.ts`, `permission-gate.ts`, `status-line.ts`.
- Local extensions listed in §11.
