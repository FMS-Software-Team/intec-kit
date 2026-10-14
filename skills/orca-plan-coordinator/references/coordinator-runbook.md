# Coordinator Runbook

## Authority map

Keep each fact with its owner:

| Fact | Authority |
|---|---|
| Desired behavior and phase status | Plan files |
| Run, Task, Dispatch, Delivery, and worker lifecycle | Orca runtime |
| File changes and commits | Git and filesystem |
| Commands and recovery actions | Version-matched Orca and AgentKit help |
| Resume pointers and decisions | Checkpoint report |
| Pending ops, delivery, and question pointers | Bound actor's mailbox state |

The checkpoint connects these sources; it never overrides them.

Mailbox state stores pointers only — message and delivery IDs, mutation
request IDs, fencing — never message bodies, specs, or answers. Orca stays
the authority for whether a question is answered or a batch consumed.

## Execution preflight

Before a new execution — and again before a resumed Run dispatches work after
an environment change — run the sourced dependency preflight. It is
check-only: it never installs anything, runs builds, or executes plan
commands, and a `ready` report proves dependencies are in place, not that a
model or worker is usable.

- Inside a Pi or OMP session, invoke the `orca_plan_preflight` tool with the
  absolute `plan.md` path. The adapter passes the harness's own observed
  registered-tool list, which is the only evidence that can verify adapter
  registration.
- For `codex`/`claude` runtimes — which run without an adapter — run
  `node SKILL_DIR/runtime/dist/cli.js preflight --plan /abs/plan.md --runtime <runtime>`
  (exit 0 ready, 1 blocked). For `pi`/`omp` targets the standalone CLI cannot
  observe the harness registry, so its adapter check is `unknown` and the
  report is `blocked`; that distinction is intentional, not a flag away —
  use the in-harness tool.
- The inventory is explicit: `execution-requirements.json` beside `plan.md`
  (see `plan-adapter.md`). An absent or incomplete inventory makes the
  required set `unknown`; ask for the authored file rather than fabricating a
  requirement list.
- Proceed to Run creation only when the report is `ready` — every required
  check `ready`. A `missing` or `unknown` required check blocks execution;
  report the check, its evidence, and its remedy instead of working around it.

## Mailbox binding

Question, reply, and FIFO Delivery handling go through the shared
`@intec/orca-mailbox` core, never ad-hoc `orchestration ask/check/reply`
scripts. Each actor — coordinator and every dispatched worker — needs a
private binding JSON (mode 600, inside the run directory) carrying the facts
the native preamble or receipts reported: `role`, absolute `orca` executable,
`cwd`, `runId`, `terminal`, and for workers the exact `taskId` and
`dispatchId`. `extraArgs` holds only allowlisted routing/capability flags the
preamble supplied; values are passed verbatim and never logged, and native
IDs are never reconstructed from names.

- Coordinator: after Run creation, write the coordinator binding
  (`role: coordinator`) from the Run receipt and coordinator handle. In a Pi
  or OMP session call `orca_mailbox_bind` with the absolute path; codex and
  claude sessions bind implicitly by passing `--context` to
  `node SKILL_DIR/runtime/dist/cli.js <command>` — `bind --input binding.json
  --context file` verifies natively once and persists the context.
- Worker: write one binding per Dispatch before placing it in the Task spec.
  The worker session binds via its launch flag `--orca-mailbox-context`
  (or `INTEC_ORCA_MAILBOX_CONTEXT`), the `orca_mailbox_bind` tool, or
  `--context` on the bundled CLI.
- Every effect re-verifies live native authority. `fenced` is terminal for
  that binding: stop using it and reconcile through Orca's contract — never
  rebind around a fence.

## Start or resume

Before a new execution, inspect the plan's reports for a prior checkpoint and
Orca for an unsettled Run whose objective names the same plan. When exactly one
match exists, reconcile it and continue or ask the user whether to resume;
never create a duplicate merely because `--resume` was omitted. When several
matches exist, stop and present their identities and states because choosing one
is an authority decision.

When no matching Run exists, pass the execution preflight, create one Run for
the plan, and persist its identifier immediately. Bind the coordinator
mailbox (above), create all incomplete phase Tasks before waiting with
dependencies from the plan inventory, write each worker's binding JSON into
the run directory, and dispatch the complete safe ready wave so independent
work is not serialized accidentally.

For `--resume`, do not create a Run or duplicate Tasks. Read the checkpoint,
bind or inspect the named Run using the current orchestration guide, enumerate
Tasks and Dispatches, compare them with plan and Git state, then continue from
the first reconciled ready phase.

## Worker placement

Use a fresh supervised agent terminal for each implementation or repair
attempt. Keep sequential phases in the current exact workspace by default so
accepted changes compose naturally. Place work elsewhere only when the user
requested it or a proven file/checkout conflict requires isolation, then record
how accepted changes will be integrated before dispatch.

Never equate “fresh worker” with “new worktree.” Follow the current Orca
placement guide for local, folder, SSH, WSL, and connected-server work. After a
remote worker starts, address it by Dispatch ID rather than reconstructing a
terminal or host selector.

## Delivery loop

Receive Deliveries through the bound mailbox — `orca_mailbox_receive`
(`receive --context ...` on the bundled CLI) — and process the whole returned
FIFO batch before acknowledging it. A `receive` returns the oldest
unacknowledged batch and replays it until `ack`; a replayed batch is the same
native Delivery, never a new one.

- Answer a worker question with `orca_mailbox_reply` by its native message
  ID. Only a successful native reply settles the question. Without `--auto`,
  ask the user when the answer is a material decision not fixed by the plan.
- With `--auto`, decide only inside the accepted plan and record the rationale.
  Defer proposed scope expansion without blocking the assigned phase.
- Validate `worker_done` against the active Task and Dispatch. Reject stale or
  mismatched lifecycle messages. Inspect the worker report, modified files,
  Git diff, and named check evidence; run a focused verification or dispatch
  review when evidence is missing or risk requires independence.
- Mark a settled non-question message handled with `orca_mailbox_processed`,
  pointing at evidence the handling already produced — it records handling,
  it can never manufacture acceptance.
- Call `orca_mailbox_ack` only after every message in the batch is replied or
  processed; the call itself refuses while any message is unhandled, so a
  batch is never half-consumed.
- An ACK can return the **next** Delivery inline. Process every row in that
  returned batch before another ACK; a truncated display is not a batch boundary.
- Choose reuse, explicit retention, or release for every settled terminal as
  required by the current Orca guide.

An `unknown`, `pending`, or timed-out mailbox result is a checkpoint, not a
verdict: an unresolved mutation blocks new mutations until `orca_mailbox_recover`
reconciles the journal against native receipts — adapters run that recovery
automatically before effects; on the CLI run `recover` explicitly. An absent
`request-show` receipt is not proof the mutation never happened. `receive`
and `status` remain available while mutations are blocked.

A wait timeout is a checkpoint. Continue bounded waits while Dispatches remain
live. After repeated empty waits, enumerate the Run and follow the literal
`nextAction` returned by Orca. Never derive stop, retry, abandon, or release
from silence or missing remote state.

## Accept or repair

Accept a phase when its requested change and observable criteria are proven.
Use current AgentKit plan commands to check its todos and keep file state and
the index aligned. Record the evidence and unlock dependent Tasks.

When acceptance fails:

- If Orca positively reports the attempt failed or stopped, follow the live
  retry contract for that Task.
- If the attempt settled successfully but the implementation misses phase
  acceptance, create a repair Task depending on the original phase Task. Give
  it the rejected evidence, precise correction, file ownership, and checks.
- If the gap requires a changed product decision or new external authority,
  mark the phase blocked and ask the user rather than broadening the plan.

Do not hide failing verification, weaken a test, or report a phase complete to
make the DAG advance.

## Commits and external effects

Without `--commit`, leave accepted changes for the user's normal Git workflow
and record their state. With `--commit`, follow repository Git rules and create
focused commits only after phase acceptance; preserve unrelated dirty or staged
changes. A commit permission does not include push, merge, PR creation,
publishing, deployment, or database mutation.

Before dispatching any phase that performs an external or destructive action,
confirm the user already authorized that exact target and effect. Otherwise
pause that phase while allowing unrelated ready phases to continue.

## Completion boundary

The Run is complete only when every in-scope phase is `accepted`, all
expected Dispatches are settled, every Delivery is processed and
acknowledged, and every settled terminal has a reuse, retention, or release
decision. A phase marked `blocked` never counts toward completion: one or
more blocked phases make the Run `blocked` (or `partially-completed` when
other phases were accepted), and the blocked gate stays open until the user
resolves it or narrows the plan's scope.

Dispatch dependents only on verified phase acceptance. Orca's runtime
`completed` on a Task — including a repair Task that finished — is a
settlement signal, not acceptance. Hold every dependent dispatch until all
predecessor phases are recorded `accepted` with passing evidence, including
acceptance earned through repair cycles.

Workers never stage files, create commits, or mutate shared plan files or
the plan index; they return diffs and evidence, and the coordinator performs
every staging, commit, and plan-state mutation. Reconcile the final plan
status through AgentKit and write the final checkpoint before reporting.
