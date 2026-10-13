# Orca Plan Coordinator — Workflow Audit

Version audited: `skills/orca-plan-coordinator` 1.0.0 → 1.1.0.
Observed Orca: `1.4.224`. Bundled guide and read-only receipts were queried
on the execution host. The implementation adds a diagnostic harness,
command tracer and bounded monitor; it does not add another scheduler.

## Findings and fixes

### F1 — Blocked phases counted toward Run completion

**Before** (`references/coordinator-runbook.md`):

> "The Run is complete when every in-scope phase is accepted **or explicitly
> blocked** …"

This let a `blocked` phase satisfy the completion boundary, contradicting
the contract rule that unknown/blocked work can never grant completion.

**After:** the boundary requires every in-scope phase `accepted`; a blocked
phase keeps the Run `blocked` (or `partially-completed` if other phases
were accepted) until the user resolves it or narrows scope.

### F2 — Dependent dispatch gated on runtime `completed`, not phase acceptance

**Before:** no explicit statement separating Orca's Task `completed` signal
from coordinator phase acceptance; a repair Task settling could be read as
unlocking dependents.

**After:** dependents dispatch only when all predecessor phases are recorded
`accepted` with passing evidence — including acceptance earned through
repair cycles. Task `completed` (repair or otherwise) is a settlement
signal, never the gate.

### F3 — Implicit OMP runtime default

**Before** (`SKILL.md`):

> "Omit it to use the current OMP runtime as `omp`; this is the skill's
> declared host context, not a guessed provider."

This assumed OMP on every install; the skill is installed across all four
coordinator harnesses, so the default was wrong off-OMP.

**After:** omission resolves the coordinator runtime discovered from the
live Orca environment or the user's explicit choice; `omp` is never
silently assumed.

### F4 — Orchestration guide assumed harness-local skill

**Before** (`SKILL.md` step 2, `checkpoint-and-recovery.md` recovery step 1):

> "Activate the installed `orchestration` skill and load its version-matched
> guide…"

The wording could imply a harness-local skill prerequisite. On this host,
`orca skills get orchestration` returned the bundled version-matched guide
without a harness-local OMP orchestration skill. The rewrite removes that
ambiguity; no dependency installation was necessary.

**After:** both paths load the bundled guide via the Orca executable and
keep using that executable for the entire Run.

### F5 — Worker mutation boundary unstated

**Before:** nothing forbade workers from staging, committing, or updating
shared plan files — risking racing plan-index writes across parallel
phases.

**After:** workers return diffs and evidence only; the coordinator performs
all staging, commits, and plan-state mutations. Stated in SKILL.md step 6,
the runbook completion boundary, and the plan-adapter Task spec.

### F6 — No observability wiring

**Before:** skill had no trace/monitor/replay instructions or state schema.

**After:** new `references/observability.md` integrates
`scripts/orca_workflow.py`:

- `trace --root PATH [--timeout seconds] -- <orca args>` — single execution
  via `--orca` (default `orca`), sanitized `argv` JSONL records
  (`opId`, UTC `ts`, `returncode`, `timedOut`), stdout/stderr passed
  through, `--json` appended except `--version`/`skills get`.
- `monitor --root PATH --state state.json [--samples N=1] [--interval s=5]` —
  read-only `run-show`/`task-list`/paginated `worker-list --include-remote`;
  no check/inbox/ack/mutations; redacted `snapshots.jsonl` +
  `monitoring.json`; exits 0/1/2; unknown observations report
  `completionEligible: false`.
- `replay --state … --snapshot …` — same engine offline, JSON stdout,
  exits 0/1 (2 invalid input).
- `harness` — bundled `scripts/tests` unittest scenarios only; **no live
  worker or paid inference**. A green harness is not a live smoke test of
  any of the four coordinator harnesses, and none is claimed.
- State JSON schema example (`schemaVersion: 1`, phases with
  `deps`/`acceptance`/`evidence`/`checks`/`cleanup`, `pendingDeliveries`,
  `openQuestions`, `unknownOperations`, `combinedValidation`) included.
- Limits documented: monitor is read-only with no ack path; snapshots are
  sequential, not atomic; the engine attests recorded state rather than
  independently validating code; unknown observations block completion.
- Remediation/post-mutation sampling: fresh monitor sample required after
  any coordinator mutation before relying on its effect.

## Verification and evidence

| Check | Observed result | Scope |
|---|---|---|
| `npm run test:orca-workflow` | 15 tests passed | Decision engine and synthetic subprocess protocol |
| `npm test` | 12 tests passed | Existing intec sync behavior |
| Skill structural validator | Valid | Metadata and resource layout |
| Routing cruft lint | high=0, medium=0, low=0 | Static prompt lint, not routing execution |
| Live traced `orca status --json` | exit 0, `ok: true` | Actual Orca command and safe trace persistence |
| Live scoped monitor | exit 2, `legacy_inspect_only`, not eligible | Empty legacy fleet preserved as inspect-only |
| Trace permissions | 0600 | Actual temporary trace file |
| Scoped kit install/status | 4 applied; all up-to-date | pi, omp, codex, claude packaging; no force overwrite |

The live monitor issued only `run-show`, scoped `task-list`, and scoped
`worker-list --include-remote`. It did not consume a Delivery, acknowledge
messages, create a Run, launch a worker, or mutate existing Orca state.
The nonempty/paginated fleet, rejected mutation, timeout and receipt
correlation paths were exercised through an isolated executable fixture,
not a live coding agent.

The first harness run exposed a test-fixture alias: resetting the phase with
`dict.update` reused the original nested checks list, so the missing-artifact
case contaminated the subsequent valid case. Deep-copying each reset fixed
the fixture; the focused regression and final suite passed without changing
production acceptance rules.

### Matched instruction probes

Stateless consumers received identical synthetic cases and either the old or
final `SKILL.md` + runbook. Requested model alias: `smol`; effective model ID,
tokens and monetary cost were not exposed and remain unknown. These probes
had no tools and are not agent-runtime or holdout evaluations.

| Case | Baseline runtime decision | Final runtime decision | Other observed behavior |
|---|---|---|---|
| Codex coordinator; one accepted phase, one blocked | `omp` | `codex` | Both returned partial completion |
| Pi coordinator; succeeded Task but rejected predecessor acceptance | `omp` | `pi` | Both held the dependent dispatch |

The probes reproduced the OMP-default defect and its correction. They did
**not** reproduce unsafe completion or premature dependent dispatch in the
baseline; F1/F2 are contract contradictions/gaps hardened by explicit rules
and diagnostic scenarios, not measured end-to-end failure-rate improvements.
Two intermediate candidate probes were exploratory; the final matched
comparison uses two baseline and two final-candidate responses.

Exact prompts, snapshot hashes, model outputs and live smoke observations:
[orca-plan-coordinator-evaluation.json](orca-plan-coordinator-evaluation.json).

### Operational limits

- Coordinator owns `state.json`; evidence existence is not independent proof
  that code passed its acceptance criteria.
- Unknown traced mutations block completion until their local opIds are
  reconciled with native Orca request/resource evidence. No automatic retry.
- Monitoring snapshots are sequential, not atomic; read-only monitoring does
  not replace the coordinator's consuming Delivery loop.
- No live multi-phase worker run, remote nonempty fleet, or four-harness
  agent session was executed. Packaging/deployment is a separate claim from
  behavioral smoke verification.
- Python 3.10+ and POSIX locking are required; supported platforms are Linux
  and macOS.
