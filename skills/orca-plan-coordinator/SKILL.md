---
name: orca-plan-coordinator
description: >-
  Coordinate an AgentKit implementation plan phase by phase through supervised
  Orca Runs, Tasks, and workers, with dependency-aware dispatch, evidence-based
  acceptance, durable recovery, and cleanup. Use when a user asks Orca to
  execute, continue, resume, or parallelize a phase plan. Not for ordinary
  single-agent implementation, unsupervised handoffs, or general headless job
  routing.
user-invocable: true
when_to_use: "Invoke when an accepted phase-based implementation plan should be executed and supervised through Orca."
category: dev-tools
keywords: [orca, plan, coordinator, phases, workers, mailbox, preflight, recovery]
argument-hint: "<plan-path> [--runtime <agent>] [--parallel] [--auto] [--resume <run-id>] [--commit]"
metadata:
  author: vif
  version: "1.2.0"
---

# Orca Plan Coordinator

Turn an accepted AgentKit plan into a supervised Orca Run whose Tasks mirror
the plan phases. Keep the coordinator responsible for scope, decisions,
acceptance, plan state, and cleanup while fresh workers perform implementation
or repair work through the runtime's installed `ak-cook` workflow. Questions,
replies, and FIFO Deliveries run through the shared `@intec/orca-mailbox`
core; Orca's native orchestration stays the sole authority.

## When to use

Use this skill when the user asks to:

- execute or continue a `plan.md` and its `phase-*.md` files through Orca;
- coordinate plan phases across supervised worker sessions;
- resume a partially completed Orca plan Run after interruption or compaction;
- run independent, file-disjoint phases concurrently with `--parallel`.

Route ordinary implementation without Orca supervision to `ak-cook`. Route
general headless or mixed-runtime job graphs to `ak-orchestrate`. Route a full
ownership handoff without monitoring to `orca-cli`, and structured coordination
that is not plan-driven directly to `orchestration`.

## Invocation contract

Accept a plan directory or its `plan.md`. When no path is supplied, resolve the
active AgentKit plan only if the current project has one unambiguous match.

- `--runtime <agent>` selects the worker agent. When omitted, use the
  coordinator runtime discovered from the live Orca environment or the
  user's explicit choice; never silently assume `omp` because this skill is
  installed under an OMP host. Ask once when the effective agent is
  unavailable or ambiguous.
- `--parallel` permits only dependency-ready phases with disjoint write and
  external-state ownership to run together.
- `--auto` lets the coordinator answer decisions already bounded by the plan.
  It does not authorize expanded scope or external side effects.
- `--resume <run-id>` reconciles an existing Run instead of creating a new one.
- `--commit` permits focused commits after accepted phases when repository rules
  allow them. It does not authorize push, merge, publish, or deploy.

Preserve explicit `ak-cook` modifiers recorded by the plan or user. Validate
them against the installed `ak-cook` skill before dispatch because its accepted
flags can change.

## Scope and security

Handle plan files, source changes, test evidence, and Orca lifecycle metadata.
Do not place secrets, credentials, private logs, or unrelated user data in Task
specs, checkpoints, or reports. Refuse deploy, publish, database mutation, or
permission bypass unless the user separately authorized that exact scope;
worktree isolation is not an operating-system sandbox.

## Coordinator workflow

1. Read `references/plan-adapter.md` and inventory the plan. Stop on a missing,
   invalid, ambiguous, or unaccepted plan because Task authority comes from its
   files.
2. Resolve the Orca executable and load its version-matched guide with
   `orca skills get orchestration`; a harness-local skill is not required.
   Keep that exact executable for the entire Run. Read
   `references/observability.md` before the first lifecycle operation.
3. Read `references/coordinator-runbook.md`. Reconcile matching Runs before
   any new execution. Inventory incomplete phases and their real dependencies;
   if none remain, report that without creating a Run.
4. Run the check-only execution preflight before creating a Run or resuming
   dispatch. Inside a Pi or OMP session invoke the `orca_plan_preflight` tool —
   it passes the harness's observed registered-tool list, so it is the only
   path that can prove adapter registration. For `codex`/`claude` run the
   bundled `runtime/dist/cli.js preflight` instead. The report must end
   `ready`; any `missing` or `unknown` required check blocks execution.
5. Use `references/checkpoint-and-recovery.md` for the private run directory.
   Route explicit lifecycle commands through the tracer from before Run
   creation; the tracer never performs mailbox operations. Create the Run,
   write and bind the coordinator mailbox binding (see `Mailbox boundary`),
   then create phase Tasks and dispatch the full safe ready wave with a
   worker binding per Dispatch. Update the checkpoint and `state.json` after
   each transition. Sample the read-only monitor after each wave, repair,
   acceptance, cleanup and before final reporting. Findings require
   reconciliation, not auto-fixes.
6. Process every Orca Delivery in FIFO order through `orca_mailbox_receive`:
   reply to questions by native message ID, mark non-question messages with
   `orca_mailbox_processed` only after an external handler produced evidence,
   and `orca_mailbox_ack` only once the whole batch is handled. Validate
   lifecycle identity, inspect completion evidence, and decide whether to
   accept, repair, or escalate each phase before acknowledging the Delivery.
7. Mark a phase complete only after its acceptance evidence passes. A phase
   whose checks fail or whose decision is blocked stays `blocked` — it never
   counts as complete, and dependent phases wait on `accepted`, not on the
   runtime's Task `completed` signal. Use the live AgentKit plan command help
   for state mutations so Markdown files and the plan index remain
   consistent. Workers never stage, commit, or update shared plan files;
   only the coordinator performs those mutations.
8. Continue ready waves until all in-scope phases have accepted outcomes or a
   real blocker prevents progress. Release, retain, or reuse every settled
   worker according to the live Orca guide.
9. Finish with `references/completion-report.md`. Report partial work honestly;
   silence, timeout, terminal idleness, and lost remote contact are not proof of
   failure or exit.

## Acceptance discipline

A valid `worker_done` settles an Orca attempt; it does not by itself accept the
plan phase. Match the report to the expected Task and Dispatch, then verify the
phase's named files, checks, and acceptance criteria. Dispatch an independent
review when repository rules, risk, or a public contract require it. Keep the
coordinator review proportional and do not redo the implementation when the
evidence is already sufficient.

If an attempt failed or stopped with positive evidence, follow Orca's current
retry contract. If an attempt succeeded but phase acceptance failed, create a
repair Task that names the rejected evidence; do not relabel or retry the
successful attempt as if it had failed.

## Resources

- `references/plan-adapter.md` — read before translating plan files into Tasks.
- `references/coordinator-runbook.md` — read before creating or resuming a Run.
- `references/checkpoint-and-recovery.md` — read when writing checkpoints,
  resuming after interruption, or handling uncertain lifecycle state.
- `references/completion-report.md` — read before reporting a terminal or
  partially blocked Run.
- `references/observability.md` — read before tracing Orca calls, sampling
  run state with the monitor, or attesting completion eligibility offline.

## Mailbox boundary

The shared `@intec/orca-mailbox` core is the only sanctioned consumer of
Orca's question/reply/FIFO surface for this workflow. Pi and OMP sessions use
the `orca_mailbox_*` tools registered by the `intec-orca-mailbox` extension;
`codex`, `claude`, and unadapted sessions use the bundled
`runtime/dist/cli.js` (`node SKILL_DIR/runtime/dist/cli.js`, Node >= 20)
with a private `--context` binding JSON. Both surfaces share one core and one
state root (`INTEC_ORCA_MAILBOX_STATE` / `--state`, default `~/.orca-mailbox`,
namespaced per actor). There is no second mailbox: never assemble ad-hoc
`orchestration ask/check/reply` scripts around it.

Each actor holds a binding carrying its role, Run, terminal, Task, and
Dispatch exactly as the native preamble or receipts reported them, plus any
allowlisted routing/capability extras. Binding files are private (mode 600)
and never logged. Every effect re-verifies native authority, and a `fenced`
result is terminal for that binding. An interrupted call is `unknown`, not
success or failure: unresolved mutations block new mutations until `recover`
reconciles the journal against native receipts — adapters run that recovery
automatically before effects, the CLI requires an explicit `recover`.
`receive` stays the reconciliation channel and a replayed batch is never a
new batch. A timed-out question stays durable and unanswered; resume it by
its exact native message ID.

Lifecycle signals — Task/Dispatch creation, `worker_done`, heartbeats,
acceptance, and worker release — remain the literal Orca CLI's ownership and
never route through mailbox tools. The observability tracer and read-only
monitor never consume the mailbox queue.
