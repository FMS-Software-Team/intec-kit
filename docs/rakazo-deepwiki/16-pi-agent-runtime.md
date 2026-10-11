# Pi Agent Runtime

<details>
<summary>Relevant source files</summary>

The following files were used as context for generating this wiki page:

- [apps/api/src/team-chat-judge.test.ts](apps/api/src/team-chat-judge.test.ts)
- [apps/api/src/team-chat-judge.ts](apps/api/src/team-chat-judge.ts)
- [apps/web/e2e/current-models.spec.ts](apps/web/e2e/current-models.spec.ts)
- [packages/adapter-kit/src/types.ts](packages/adapter-kit/src/types.ts)
- [packages/adapters/src/background-job-handlers.test.ts](packages/adapters/src/background-job-handlers.test.ts)
- [packages/adapters/src/background-job-handlers.ts](packages/adapters/src/background-job-handlers.ts)
- [packages/adapters/src/bot-avatar.test.ts](packages/adapters/src/bot-avatar.test.ts)
- [packages/adapters/src/builtin-tools.ts](packages/adapters/src/builtin-tools.ts)
- [packages/adapters/src/current-time.ts](packages/adapters/src/current-time.ts)
- [packages/adapters/src/deployment-model.test.ts](packages/adapters/src/deployment-model.test.ts)
- [packages/adapters/src/deployment-model.ts](packages/adapters/src/deployment-model.ts)
- [packages/adapters/src/executor-approval-pi.test.ts](packages/adapters/src/executor-approval-pi.test.ts)
- [packages/adapters/src/executor-secret-pi.test.ts](packages/adapters/src/executor-secret-pi.test.ts)
- [packages/adapters/src/executor.test.ts](packages/adapters/src/executor.test.ts)
- [packages/adapters/src/executor.ts](packages/adapters/src/executor.ts)
- [packages/adapters/src/history-compaction.test.ts](packages/adapters/src/history-compaction.test.ts)
- [packages/adapters/src/history-compaction.ts](packages/adapters/src/history-compaction.ts)
- [packages/adapters/src/index.ts](packages/adapters/src/index.ts)
- [packages/adapters/src/openai-tool-parameters.test.ts](packages/adapters/src/openai-tool-parameters.test.ts)
- [packages/adapters/src/openai-tool-parameters.ts](packages/adapters/src/openai-tool-parameters.ts)
- [packages/adapters/src/pi-current-models.test.ts](packages/adapters/src/pi-current-models.test.ts)
- [packages/adapters/src/pi-current-models.ts](packages/adapters/src/pi-current-models.ts)
- [packages/adapters/src/pi-runtime-attachments.test.ts](packages/adapters/src/pi-runtime-attachments.test.ts)
- [packages/adapters/src/pi-runtime-cancellation.test.ts](packages/adapters/src/pi-runtime-cancellation.test.ts)
- [packages/adapters/src/pi-runtime-choice.test.ts](packages/adapters/src/pi-runtime-choice.test.ts)
- [packages/adapters/src/pi-runtime-computer.test.ts](packages/adapters/src/pi-runtime-computer.test.ts)
- [packages/adapters/src/pi-runtime-error.test.ts](packages/adapters/src/pi-runtime-error.test.ts)
- [packages/adapters/src/pi-runtime-field-descriptions.test.ts](packages/adapters/src/pi-runtime-field-descriptions.test.ts)
- [packages/adapters/src/pi-runtime-limits.test.ts](packages/adapters/src/pi-runtime-limits.test.ts)
- [packages/adapters/src/pi-runtime-limits.ts](packages/adapters/src/pi-runtime-limits.ts)
- [packages/adapters/src/pi-runtime-secret-schema.test.ts](packages/adapters/src/pi-runtime-secret-schema.test.ts)
- [packages/adapters/src/pi-runtime-stream-idle.test.ts](packages/adapters/src/pi-runtime-stream-idle.test.ts)
- [packages/adapters/src/pi-runtime-thinking-level.test.ts](packages/adapters/src/pi-runtime-thinking-level.test.ts)
- [packages/adapters/src/pi-runtime-tool-dispatch.test.ts](packages/adapters/src/pi-runtime-tool-dispatch.test.ts)
- [packages/adapters/src/pi-runtime-tool-schema.test.ts](packages/adapters/src/pi-runtime-tool-schema.test.ts)
- [packages/adapters/src/pi-runtime-transport.test.ts](packages/adapters/src/pi-runtime-transport.test.ts)
- [packages/adapters/src/pi-runtime.ts](packages/adapters/src/pi-runtime.ts)
- [packages/adapters/src/scripted-runtime.test.ts](packages/adapters/src/scripted-runtime.test.ts)
- [packages/adapters/src/scripted-runtime.ts](packages/adapters/src/scripted-runtime.ts)
- [packages/adapters/src/tool-text.ts](packages/adapters/src/tool-text.ts)
- [packages/db/prisma/migrations/20260925130000_usage_record_cache_tokens/migration.sql](packages/db/prisma/migrations/20260925130000_usage_record_cache_tokens/migration.sql)

</details>



The `PiAgentRuntime` is the primary implementation of the `AgentRuntime` interface in Rakazo. It wraps `@earendil-works/pi-agent-core`, managing the lifecycle of LLM-driven agents, tool dispatch, parallel subagents, thinking levels, transport configuration, error handling, history compaction, and tool-text formatting.

Sources: [packages/adapters/src/pi-runtime.ts:150-154]()

---

## 1. Wrapping `pi-agent-core` & Initialization

`PiAgentRuntime` implements the `AgentRuntime` interface defined in `@rakazo/adapter-kit`. It transforms an `AgentRunRequest` into a stateful `Agent` instance from `@earendil-works/pi-agent-core`, mapping Rakazo's tool definitions and history into the format required by the model.

### Runtime Initialization Flow

Title: Runtime Initialization Flow
```mermaid
graph TD
    subgraph "NaturalLanguageSpace"
        NL["UserPrompt / AgentRunRequest"]
    end

    subgraph "CodeEntitySpace"
        E["createRunExecutor"]
        PR["PiAgentRuntime"]
        RM["resolveModel"]
        AC["Agent"]
    end

    NL -->|"Request"| E
    E -->|"AgentRunRequest"| PR
    PR -->|"Model & API Key"| RM
    RM -->|"Selected Model config"| AC
    AC -->|"Async Iterable Stream"| PR
    PR -->|"AgentRuntimeEvent"| E
```
Sources: [packages/adapters/src/pi-runtime.ts:150-200]()

---

## 2. Tool Dispatch, Builtins & Budgets

The runtime maps custom connector tools and builtin agent tools into `AgentTool` definitions, injecting a execution host context that governs execution budgets, sequencing, and approval flows.

- **Builtin Tools**: Includes shell execution, file writing, memory recording (`remember`), takeovers, subagent spawning (`run_subagent`), and child bot management [packages/adapters/src/pi-runtime.ts:167-184](), [packages/adapters/src/builtin-tools.ts:144-180]().
- **Call Budgets**: Enforces `maxToolCallsPerTurn` when configured via environment variables to prevent infinite tool loops [packages/adapters/src/pi-runtime.ts:128-134]().
- **Tool-Text Formatting**: Formats complex tool inputs and textual arguments using helpers like `textContentArg` [packages/adapters/src/pi-runtime.ts:72-72]().

### Subagent Orchestration

Title: Subagent Orchestration
```mermaid
sequenceDiagram
    participant E as "createRunExecutor"
    participant PR as "PiAgentRuntime"
    participant TH as "ToolHost"
    participant SA as "Agent"

    E->>PR: "run(request)"
    PR->>TH: "initialize host (subagentGate = MAX_PARALLEL_SUBAGENTS)"
    PR->>PR: "agent.prompt(task)"
    PR->>TH: "call run_subagent(args)"
    TH->>TH: "subagentGate.enter()"
    TH->>SA: "new Agent(subtask)"
    SA-->>PR: "emit subagent events"
    PR-->>E: "yield AgentRuntimeEvent"
    SA->>TH: "complete"
    TH->>TH: "subagentGate.exit()"
    TH-->>PR: "return result"
    PR-->>E: "yield subagent completed event"
```
Sources: [packages/adapters/src/pi-runtime.ts:75-93](), [packages/adapters/src/pi-runtime.ts:150-184]()

---

## 3. Thinking Levels & Model Reasoning

Reasoning-capable models require explicit thinking levels to prevent downstream API errors (e.g., OpenRouter mapping `off` to `effort: "none"`, which causes 400 validation failures on reasoning endpoints).

- **`thinkingLevelFor`**: Evaluates whether a model supports reasoning (`model.reasoning`), clamping user preferences or falling back to a stable default (`medium`) [packages/adapters/src/pi-runtime.ts:113-120]().
- **Subagent Inheritance**: Subagents inherit or resolve thinking levels independently through model references.

Sources: [packages/adapters/src/pi-runtime.ts:113-120]()

---

## 4. Transport & Headers (OpenCode & SSE Fallbacks)

The runtime configures transport streams via reliable stream options, ensuring compatibility with specialized providers and codex models.

- **Transport Overrides**: Forces Server-Sent Events (`sse`) for Codex providers when requested [packages/adapters/src/pi-runtime.ts:50-50]().
- **OpenCode Session Headers**: Automatically injects sticky session headers (`x-opencode-session`, `x-opencode-client`) for corresponding providers based on thread/bot identifiers.

Sources: [packages/adapters/src/pi-runtime.ts:46-70]()

---

## 5. Error Handling & Run Abort Lifecycle

- **Abort Controllers**: The runtime tracks active runs in a module-level `running` map, allowing `abort(runId)` to instantly trigger `AbortController.abort()` across primary loops and child workers [packages/adapters/src/pi-runtime.ts:74-74]().
- **Sanitization**: Runtime errors are captured, sanitized, and surfaced as failure events without exposing internal stack traces to the UI.

Sources: [packages/adapters/src/pi-runtime.ts:74-80]()

---

## 6. History Compaction & Summarization

To manage context windows during long-running tasks, `PiAgentRuntime` integrates with history compaction utilities (`compactHistory`, `selectCompactedHistory`, and `formatCompactedSummary`) [packages/adapters/src/executor.ts:30-37]().

- **Compaction Triggers**: `shouldEnqueueCompaction` evaluates thread length and cursor sequences to determine when aging messages should be summarized [packages/adapters/src/history-compaction.ts:21-31]().
- **Window Management**: Maintains semantic memory retrieval bounds, switching between legacy windows and compacted sliding batches once durability checks succeed [packages/adapters/src/history-compaction.ts:95-103]().

Sources: [packages/adapters/src/history-compaction.ts:1-124]()

---

## 7. Scripted Agent Runtime for Tests

For deterministic testing, evaluation suites, and offline CI verification, the codebase provides `ScriptedAgentRuntime` alongside `PiAgentRuntime` [packages/adapters/src/scripted-runtime.ts:11-130]().

- **Script Inference**: `inferScript` parses incoming prompts or checkpoints to generate mock tool calls, takeover requests, or completion steps without invoking live LLM providers [packages/adapters/src/scripted-runtime.ts:132-217]().
- **Capabilities**: Declares `scripted: true` in its capability profile, bypassing model network calls while maintaining identical event emission contracts (`AgentRuntimeEvent`) [packages/adapters/src/scripted-runtime.ts:11-19]().

Sources: [packages/adapters/src/scripted-runtime.ts:1-130]()

---

