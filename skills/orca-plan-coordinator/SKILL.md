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
keywords: [orca, plan, coordinator, phases, workers, recovery]
argument-hint: "<plan-path> [--runtime <agent>] [--parallel] [--auto] [--resume <run-id>] [--commit]"
metadata:
  author: vif
  version: "1.1.0"
---

# Orca Plan Coordinator

Turn an accepted AgentKit plan into a supervised Orca Run whose Tasks mirror
the plan phases. Keep the coordinator responsible for scope, decisions,
acceptance, plan state, and cleanup while fresh workers perform implementation
or repair work through the runtime's installed `ak-cook` workflow.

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
4. Use `references/checkpoint-and-recovery.md` for the private run directory.
   Route explicit lifecycle commands through the tracer from before Run
   creation. Create the Run and phase Tasks, then dispatch the full safe ready
   wave. Update the checkpoint and `state.json` after each transition.
   Sample the read-only monitor after each wave, repair, acceptance, cleanup
   and before final reporting. Findings require reconciliation, not auto-fixes.
5. Process every Orca Delivery in FIFO order. Answer worker questions, validate
   lifecycle identity, inspect completion evidence, and decide whether to
   accept, repair, or escalate each phase before acknowledging the Delivery.
6. Mark a phase complete only after its acceptance evidence passes. A phase
   whose checks fail or whose decision is blocked stays `blocked` — it never
   counts as complete, and dependent phases wait on `accepted`, not on the
   runtime's Task `completed` signal. Use the live AgentKit plan command help
   for state mutations so Markdown files and the plan index remain
   consistent. Workers never stage, commit, or update shared plan files;
   only the coordinator performs those mutations.
7. Continue ready waves until all in-scope phases have accepted outcomes or a
   real blocker prevents progress. Release, retain, or reuse every settled
   worker according to the live Orca guide.
8. Finish with `references/completion-report.md`. Report partial work honestly;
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
