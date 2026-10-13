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

The checkpoint connects these sources; it never overrides them.

## Start or resume

Before a new execution, inspect the plan's reports for a prior checkpoint and
Orca for an unsettled Run whose objective names the same plan. When exactly one
match exists, reconcile it and continue or ask the user whether to resume;
never create a duplicate merely because `--resume` was omitted. When several
matches exist, stop and present their identities and states because choosing one
is an authority decision.

When no matching Run exists, confirm Orca is reachable, create one Run for the
plan, and persist its identifier immediately. Create all incomplete phase Tasks
before waiting, with dependencies from the plan inventory. Dispatch the complete
safe ready wave so independent work is not serialized accidentally.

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

Use Orca's consuming check loop and process every message in the returned FIFO
Delivery before acknowledgment:

- Answer a worker question through its message identity. Without `--auto`, ask
  the user when the answer is a material decision not fixed by the plan.
- With `--auto`, decide only inside the accepted plan and record the rationale.
  Defer proposed scope expansion without blocking the assigned phase.
- Validate `worker_done` against the active Task and Dispatch. Reject stale or
  mismatched lifecycle messages.
- Inspect the worker report, modified files, Git diff, and named check evidence.
  Run a focused verification or dispatch review when evidence is missing or
  risk requires independence.
- Choose reuse, explicit retention, or release for every settled terminal as
  required by the current Orca guide.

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
