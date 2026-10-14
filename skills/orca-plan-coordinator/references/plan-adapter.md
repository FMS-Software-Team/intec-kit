# Plan Adapter

## Outcome

Produce a phase inventory that can be translated into an Orca Task DAG without
changing the plan's scope or inventing dependencies. Plan Markdown is the
authority for planned work; the AgentKit plan database is a rebuildable index.

## Resolve and validate

Before invoking AgentKit plan commands, read `ak plan --help` and the selected
subcommand help. Use the supplied plan path when present. Otherwise use the
current-plan pointer or resolution command only when it returns one
unambiguous plan.

Accept either a plan directory or its `plan.md`, then:

1. Resolve the containing directory and confirm `plan.md` exists.
2. Validate the plan through the current AgentKit CLI.
3. Read `plan.md` and every linked `phase-*.md` file. Also report an unlinked
   phase file rather than silently ignoring it.
4. Capture the plan outcome, constraints, non-goals, acceptance criteria,
   repository instructions, explicit flags, and authorization boundaries.
5. Treat completed phase files as complete. When the file state conflicts with
   an Orca checkpoint, preserve both facts and let the owning source decide:
   plan files own phase status; Orca owns Dispatch lifecycle.

Treat the user's explicit request to execute a supplied plan as acceptance of
the scope recorded in that plan. Ask again only when repository evidence makes
the scope ambiguous or execution requires a new decision or authority.

Stop before dispatch when a phase lacks enough information to state its target,
change, ownership, and observable acceptance. Ask for the missing plan decision
or route back to `ak-plan`; worker improvisation is not plan execution.

## Execution requirements inventory

`execution-requirements.json` sits beside `plan.md` and feeds the mandatory
execution preflight (see `coordinator-runbook.md`). The inventory must be
sourced: `schemaVersion: 1`, `inventoryComplete: true`, and a `tools` array
where every entry declares `id`, `kind` (`executable`, `file`,
`package-script`, or `service`), `required`, a `source` naming where the
requirement was declared, and an optional `runtime` restricting it to one
runtime. Include only what the plan, phase files, or repository instructions
explicitly require — an empty `tools` array is a valid complete inventory.
The coordinator never invents entries; when the file is absent or incomplete
the preflight reports `unknown` and the plan owner authors it.

## Phase inventory

Create one record per incomplete phase:

| Field | Source |
|---|---|
| Phase ID and path | Linked phase filename and heading |
| Objective | Overview and requirements |
| Dependencies | Plan phase table, next steps, and explicit dependency text |
| Owned files | Related code files and repository boundaries |
| Acceptance | Success criteria and validation commands |
| Risk | Risk, security, migration, and public-contract sections |
| Worker workflow | Installed `ak-cook` plus user- or plan-selected modifiers |

Do not infer a dependency merely from phase numbering. Preserve explicit
dependencies; use sequence order only when the plan declares phases sequential
or a later phase consumes an earlier phase's output. Report cycles and unknown
phase references as blockers.

## Parallel eligibility

Two ready phases may share a wave only when all of these are true:

- neither depends on the other;
- their owned files and generated outputs are disjoint;
- they do not write the same lockfile, migration sequence, schema, shared
  configuration, or external environment;
- their tests do not require exclusive mutable state;
- the repository's instructions allow concurrent writers.

When ownership is uncertain, sequence the phases. A new Git worktree can defer
file collisions but cannot solve migration ordering, shared external state, or
later integration.

## Orca Task spec

Build a self-contained Task spec for each phase with:

- **Target:** exact worker-visible plan and phase paths, execution cwd, and the
  owned component/files. Resolve remote paths on the selected execution host;
  do not copy coordinator-local paths into a remote worker prompt.
- **Change:** the phase outcome, not a generic request to “continue.”
- **Constraints:** repository rules, compatibility, safety, cook modifiers,
  dependency outputs, and explicit do-not-touch boundaries.
- **Ownership:** files the worker may edit and work another phase owns.
- **Observable acceptance:** exact tests, build/lint/type checks, artifacts, and
  success criteria from the phase.

Tell the worker to invoke the installed `ak-cook` workflow for that phase,
and give it the absolute path of its private binding JSON inside the run
directory. That binding — written from the Dispatch's native preamble and
receipt facts — authorizes the shared mailbox:

- Pi and OMP workers ask the coordinator with `orca_mailbox_ask` and resume a
  durable pending question with `orca_mailbox_resume` on its exact native
  message ID; the binding loads from `--orca-mailbox-context`, the
  `orca_mailbox_bind` tool, or `INTEC_ORCA_MAILBOX_CONTEXT`.
- Codex and claude workers use the bundled
  `node SKILL_DIR/runtime/dist/cli.js <command> --context <binding>` for the
  same operations, running `recover` explicitly after an interrupted call.
- A timed-out or interrupted `ask` leaves the question durable and
  unanswered — never an approval. `orca_mailbox_status` reports the recorded
  pending question; `unknown` means unproven, not failed.

Workers also read coordinator follow-ups delivered through the same mailbox.
Worker completion, heartbeat, and release signals remain the literal Orca
CLI commands the live preamble prescribes — mailbox tools never replace
them. Explicitly forbid the worker from staging files, committing, or editing
shared plan files — those mutations belong to the coordinator. Do not include
hand-written Orca lifecycle flags; the live preamble is their authority.
