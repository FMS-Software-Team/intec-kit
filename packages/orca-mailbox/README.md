# @intec/orca-mailbox

Durable mailbox layer for Orca-supervised agents: a shared core used by a
standalone `orca-mailbox` CLI, Pi/OMP extension adapters, and a sourced
dependency preflight — all over **Orca's native question/reply/FIFO-Delivery
commands, which remain the sole authority**.

The package records durable *pointers* (native message IDs, delivery IDs,
mutation request IDs, fencing, pending questions) and enforces local
invariants. It never reconstructs native state from names, never stores
message bodies/answers/args, never synthesizes an approval, and owns **no**
scheduling, lifecycle, queue, or daemon.

- Node **>= 20**, ESM, **zero runtime dependencies** (Node built-ins only).
- The Orca CLI executable comes from the binding, is never invented.

## Surfaces

| Surface | Entry point |
|---|---|
| Library (shared core + preflight) | `@intec/orca-mailbox` (`dist/index.js`) |
| Headless CLI | `orca-mailbox` bin (`dist/cli.js`) |
| Pi extension adapter | `@intec/orca-mailbox/pi` (`dist/adapters/pi.js`) |
| OMP extension adapter | `@intec/orca-mailbox/omp` (`dist/adapters/omp.js`) |

The adapters are thin: they resolve runtime-issued session identity, persist a
per-session binding pointer, enforce role restrictions, and inject ephemeral
recovery reminders after lifecycle boundaries. Every mailbox decision goes
through the same core the CLI uses — there is no second queue and no
adapter-side delivery authority.

## Binding — native scope and authority

Every mailbox operation uses a binding JSON whose opaque IDs and routing
come from native Run/Dispatch receipts or the live Orca preamble. Wrap those
values in the schema below; never infer them from pane titles or names.

```json
{
  "schemaVersion": 1,
  "role": "worker",
  "orca": "/absolute/path/to/orca",
  "cwd": "/absolute/worktree",
  "runId": "run_...",
  "terminal": "worker-handle",
  "taskId": "task_...",
  "dispatchId": "disp_...",
  "runtime": "omp",
  "extraArgs": ["--dispatch-capability", "..."]
}
```

`validateBinding(input)` throws unless: `schemaVersion` is `1`; `role` is
`coordinator` or `worker`; `orca` is an **existing absolute executable** and
`cwd` an **existing absolute directory**; `runId`/`terminal` are non-empty
native IDs; a worker binding also requires `taskId` + `dispatchId`;
`runtime` is `pi|omp|codex|claude`; and `extraArgs` contains only
allowlisted routing/capability flags (`--dispatch-capability`,
`--pairing-code`, `--environment`, `--to`) with their values. The exact
`orca` path is preserved and used verbatim; `extraArgs` is appended verbatim
to mutation argv, minus flags the target command does not accept (`reply`
drops `--to`/`--dispatch-capability`; read/probe commands keep only
`--pairing-code`/`--environment`).

`verifyBinding(binding)` checks *fresh* native scope before any mutation or
recovery — it is never cached — using scoped read-only probes
(`status`, `run-show`, `dispatch-show`, `run-current`):

- **Coordinator** verifies when the Run's `coordinator_handle` equals the
  binding terminal; if Orca resolves a caller session it must also be bound
  to the same Run. Outside Orca (no caller) a coordinator binding is
  legitimate — native scope enforcement and fencing stay the authority.
- **Worker** authority is attempt-scoped: the Task's *active* Dispatch must
  exist, equal `dispatchId`, belong to `runId`, be pending/dispatched on
  contract version 1, and name the terminal as assignee. If the assignee has a
  reported session, the caller must resolve and match it. Sessionless Pi/OMP
  panes still require every Dispatch check; native mutation gates enforce origin.
- Legacy Runs/Dispatches and unknown shapes never verify.

Read-only probes cannot independently authenticate a sessionless caller on
Orca 1.4.224. Keep binding files `0600`; possession of a copied binding can
expose that actor's same-Run reads. This is not a sandbox between same-UID processes.

Use `orca-mailbox bind` (CLI) or `orca_mailbox_bind` (adapter) to validate +
verify a binding before persisting it. Persisted binding files are written
`0600` because they carry verbatim `extraArgs`.

## CLI

```text
orca-mailbox <command> [args] [--context <abs binding.json>] [--state <dir>]
```

Output is always a single JSON object on stdout. Exit codes:
`0` ready/ok/answered · `1` pending/blocked · `2` invalid/unknown/fenced.

Setup commands (no live mailbox effect beyond verification):

| Command | Purpose |
|---|---|
| `orca-mailbox help` | Usage as JSON |
| `orca-mailbox bind --input <binding.json> [--context <abs path>]` | Validate + natively verify a binding, then persist it to `--context` (defaults to `--input`) |
| `orca-mailbox preflight --plan <plan.md> --runtime pi\|omp\|codex\|claude [--requirements f] [--orca exe] [--home dir]` | Sourced dependency preflight; exit 1 when blocked |

Mailbox commands (require `--context` — an **absolute** binding JSON path):

| Command | Role | Purpose |
|---|---|---|
| `ask <question> [--options a,b,c] [--timeout-ms n]` | worker | Blocking question to the coordinator. A timeout leaves a **durable pending question**, never an approval |
| `resume [--message-id id] [--timeout-ms n]` | worker | Resume the durable pending question by its native message ID |
| `receive [--wait-ms n]` | any | Oldest unacknowledged FIFO Delivery — the **whole batch**, replayed until acked |
| `reply <message-id> --answer <text>` | any | Settle a question message; only a successful native reply counts |
| `processed <message-id> --evidence <path>` | any | Mark a non-question message handled via an **existing** evidence file (absolute, or relative to `binding.cwd`) |
| `ack [--delivery-id id]` | any | Acknowledge the whole recorded batch; only after every message is answered/processed |
| `recover` | any | Reconcile the journal against native state after restart/interruption |
| `status` | any | Local durable pointers only — never touches Orca |

```bash
orca-mailbox bind --input /abs/binding.json
orca-mailbox ask "Approve phase 2?" --options yes,no --timeout-ms 600000 \
  --context /abs/binding.json
orca-mailbox receive --wait-ms 30000 --context /abs/binding.json
orca-mailbox reply msg_01abc --answer "yes" --context /abs/binding.json
orca-mailbox processed msg_02def --evidence report.md --context /abs/binding.json
orca-mailbox ack --delivery-id del_03ghi --context /abs/binding.json
orca-mailbox status --context /abs/binding.json
```

## Library API

```ts
import { readFileSync } from 'node:fs';
import {
  OrcaMailbox, validateBinding, verifyBinding, resolveMailboxStateRoot,
  ENV_STATE, preflight,
} from '@intec/orca-mailbox';

const binding = validateBinding(JSON.parse(readFileSync(contextPath, 'utf8')));
const mailbox = new OrcaMailbox({ binding, stateDir: resolveMailboxStateRoot() });
const answer = await mailbox.ask('Proceed?', ['yes', 'no']);
```

`OrcaMailbox` methods mirror the CLI: `ask(question, options?, timeoutMs?)`,
`resume(messageId?, timeoutMs?)`, `receive(waitMs?)`, `reply(messageId,
answer)`, `processed(messageId, evidencePath)`, `ack(deliveryId?)`,
`recover()`, and `status()` (synchronous, local pointers only).
`CoreOptions.signal` aborts the owned CLI subprocess — an uncertain native
effect still requires `recover()`.

`preflight(options)` takes `{ plan, runtime, orca?, requirements?, home?,
cwd?, registeredTools? }` — pass `registeredTools` only when the tool list
was actually observed in the harness (the adapters supply
`api.getActiveTools()`).

Delivery messages expose `{ id, type, taskId?, dispatchId?, payload? }`;
native subject/body/from/thread fields are inside `payload`, not top-level.
`status()` exposes `unresolvedOps` and only local pointers, not a live inbox.

### Result model

Every op returns `MailboxResult`:
`ok` · `answered` · `pending` · `unknown` · `fenced` · `blocked`.

- `unknown` means the effect is **unproven** — never an approval or permission
  to blindly retry a mutation. `recover()` reconciles journaled uncertainty.
  A plain `receive` remains available: a faithful fresh FIFO observation can
  reconcile lost check/ack pointers, but cannot settle an unknown question.
- While a durable pending question exists, `ask` is blocked and `resume`
  must target that exact message ID. A new question is never retried after
  an unknown response.
- `ack` requires a tracked batch, the exact delivery ID, and zero unhandled
  messages: questions need `reply`, other messages need `processed` with
  evidence that already exists.
  Native ACK may deliver the **next batch inline**; handle every row before
  acknowledging that new delivery. Same-batch replay or a bare timeout is
  not consumption proof; a matching acknowledged ID can prove consumption
  despite timing out while waiting for the next batch.
- `recover()` uses `request-show` for ask/resume/reply intents, replay for
  checks, and a fresh FIFO observation for ack consumption. `absent` is
  **not** proof of non-effect. Missing `messages` or a malformed batch is
  never interpreted as an empty inbox. A completed mutation performed
  outside this core refreshes its local delivery pointer on the next
  faithful `receive()`, not a journal-only `recover()`.
- `fenced` (`consumer_fenced`, a superseded Dispatch, a session mismatch)
  permanently fences this binding: no further ops, recovery cannot restore
  old authority.
  Native fencing returned by any authority probe is propagated and persisted;
  a transient probe error remains unknown rather than manufacturing a fence.
- `status()` is read-only over local pointers — safe to call unbound to
  Orca, though the CLI still needs a schema-valid binding file.
  Corrupt or unreadable durable state returns `unknown` in the CLI and SDK,
  never healthy local status.

## Shared state root

One shared root is used by the CLI, the SDK, and the adapters:

```
--state / --orca-mailbox-state, else $INTEC_ORCA_MAILBOX_STATE, else ~/.orca-mailbox
```

`resolveMailboxStateRoot()` implements that precedence; the SDK
`--orca-mailbox-state` flag and the CLI `--state` flag mean the **same**
root. Below it the core namespaces each actor as `actor-<hash of
role/runId/terminal/taskId/dispatchId>` — a restarted same-actor session
keeps its pointers and journal, a different actor under the same root can
never touch them. Adapters store per-session binding pointers under
`sessions/`. Created state files are `0600` and directories `0700`; actor
journals/checkpoints are fsync'd, while session pointers use atomic rename.
They contain pointers only — never bodies, specs, answers, or `extraArgs` values.

Cross-process locks use a private directory recovery gate. A crashed reaper
can be recovered only when its owner PID is provably dead; live owners,
including other WorkerThreads with the same PID, are never harvested.
Legacy file gates, symlinks and foreign entries fail closed with the artifact
path in the diagnostic and are preserved for inspection.

## Preflight

`preflight` is a **read-only, sourced** readiness check. It never installs,
authenticates, runs plan commands, or discovers an implicit dependency set.
Probes are bounded and non-mutating: the executable `--version`/`--help`
allowlist, native Orca inspection, `docker info`, HTTP GET, and a constant
Node dependency-resolution program. Service URLs are reported with
credentials and query strings stripped.

The report is `blocked` when **any required** check is `missing` **or**
`unknown` — readiness is never fabricated. Each check carries a `level`
(`installed` | `capability-verified` | `context-verified` | `smoke-passed`)
so "present on disk" and "proven to work" stay distinct.

Base checks: plan artifact readable · a *complete* requirements inventory ·
Node >= 20 · the selected runtime CLI (`--version`) · Orca CLI installed,
runtime reachable, native orchestration command surface and guide present ·
the `ak-cook` skill under the runtime's skill root (or the shared
`~/.agents/skills`) · for `pi`/`omp` only, the `intec-orca-mailbox`
extension installed **and observed-active**. Conditional checks fire
when the plan or inventory references them: `ak plan` (needs the `ak` CLI)
and `orca_workflow.py` (needs POSIX Python >= 3.10 with `fcntl`).

### Requirements inventory — `execution-requirements.json`

Placed beside the plan file (or via `--requirements`/the `requirements`
option). A missing, malformed, or `inventoryComplete: false` inventory
means the required set is **unknown → blocked**.

```json
{
  "schemaVersion": 1,
  "inventoryComplete": true,
  "tools": [
    { "id": "git", "kind": "executable", "required": true, "source": "plan.md",
      "executable": "git", "probe": "--version", "minVersion": "2.40" },
    { "id": "spec", "kind": "file", "required": true, "source": "plan.md",
      "path": "docs/spec.md", "mustBe": "file" },
    { "id": "kit-build", "kind": "package-script", "required": true, "source": "plan.md",
      "packageJson": "package.json", "script": "build", "requiresDeps": ["typescript"] },
    { "id": "api", "kind": "service", "required": false, "source": "plan.md",
      "service": "http", "url": "http://localhost:3000/health", "expectStatus": 200 },
    { "id": "docker", "kind": "service", "required": false, "source": "plan.md",
      "service": "docker" }
  ]
}
```

Common fields per tool: `id` (nonempty, unique), `kind`
(`executable` | `file` | `package-script` | `service`), `required`
(boolean), `source` (nonempty — where the requirement came from), and an
optional `runtime` filter (`pi`/`omp`/`codex`/`claude`; checks only apply to
that runtime). Relative `path`/`packageJson` resolve against the
requirements file's directory.

`package-script.requiresDeps` names packages declared in `dependencies` or
`devDependencies`. The required Node runtime resolves each readable entry
without importing dependency code or executing the script. This uses Node's
actual resolver even when the adapter host is a compiled-Bun OMP binary;
unavailable or malformed probe receipts remain required `unknown`.

### Headless CLI vs in-harness preflight

The CLI `orca-mailbox preflight` cannot observe the harness's active tool
registry. For `--runtime pi|omp` it proves the adapter *installed* but
reports `adapter-orca-mailbox` as **unknown → blocked**, even when
everything is correct. There is deliberately no `--registered-tools` CLI
flag — self-declared lists would fabricate registration.

To prove registration, call the `orca_plan_preflight` tool inside a bound
Pi/OMP session: the adapter passes the runtime's real
`api.getActiveTools()` list and verifies all ten tools are registered.

`ready` means sourced dependencies verified at their stated levels — it is
**not** a claim that the harness, model, or plan execution is ready.

## Pi / OMP adapter (setup vs verification)

**Setup** — the `intec` installer ships each runtime its own compiled
extension as `intec-orca-mailbox` under
`~/.pi/agent/extensions/` or `~/.omp/agent/extensions/`, tracked in
`.intec-lock.json`. Local modifications to the extension are protected:
re-installs keep them unless `--force` is given.

**Bind a session** (choose one):

```bash
pi  --orca-mailbox-context /abs/binding.json [--orca-mailbox-state /abs/dir]
omp --orca-mailbox-context /abs/binding.json [--orca-mailbox-state /abs/dir]
# or
INTEC_ORCA_MAILBOX_CONTEXT=/abs/binding.json INTEC_ORCA_MAILBOX_STATE=/abs/dir omp
# or, inside a running session, call the tool:
#   orca_mailbox_bind { "context": "/abs/binding.json" }
```

The binding is validated + natively verified at bind time, then persisted
as a `0600` per-session pointer under `<state root>/sessions/`.

Registered tools: `orca_mailbox_bind`, `orca_mailbox_ask`,
`orca_mailbox_resume`, `orca_mailbox_receive`, `orca_mailbox_reply`,
`orca_mailbox_processed`, `orca_mailbox_ack`, `orca_mailbox_recover`,
`orca_mailbox_status`, `orca_plan_preflight`. Role restrictions are enforced
in the adapter *and* in core (`ask`/`resume` are worker-only). On OMP,
`orca_mailbox_status` runs at the `read` approval tier and the rest at
`exec`; on Pi the tools carry mutating/read-only annotations. After session
boundaries or compaction the adapter injects an ephemeral (non-displayed,
never persisted) reminder to run `orca_mailbox_recover` and check
`orca_mailbox_status` — it never answers, acknowledges, or consumes a
Delivery on its own.

An ordinary unbound session is dormant: mailbox tools refuse with a
`blocked` result and nothing wakes the agent.

**Verification** — installation on disk is not registration. Run
`orca_plan_preflight` inside the bound session to verify the adapter's tools
against the runtime's observed registry.

## Headless use without the source checkout (Codex/Claude/any shell)

The `orca-plan-coordinator` skill ships the compiled CLI under its installed
skill directory (`<skill>/runtime/dist/cli.js`) — e.g.
`~/.codex/skills/orca-plan-coordinator/runtime/dist/cli.js`. Running it
requires only Node >= 20: no `npm install`, no SDK, no source checkout.

```bash
node ~/.codex/skills/orca-plan-coordinator/runtime/dist/cli.js \
  preflight --plan /abs/plan.md --runtime codex
node ~/.agents/skills/orca-plan-coordinator/runtime/dist/cli.js \
  status --context /abs/binding.json
```
