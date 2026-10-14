# Observability: Trace, Monitor, Replay

Resolve `SKILL_DIR` to this skill's absolute installed directory and `RUN_ROOT`
to a private, gitignored directory under the plan's reports. Python 3.10+,
standard library, Linux/macOS; no Windows support (POSIX file locking).
The script never replaces Orca as lifecycle authority. `monitor` and `replay`
do not mutate Orca. `trace` executes the explicitly supplied command once,
including an authorized mutation; it never chooses or retries that command.
Route lifecycle commands through `trace`; never route the mailbox's
`ask`/`resume`/`receive`/`reply`/`processed`/`ack`/`recover` operations
through it — the bound mailbox tools or bundled `runtime/dist/cli.js` own
that surface and record their own durable pointers.

## Trace

Record one Orca invocation (intent + finished JSONL records) without
capturing secrets or raw payloads:

```bash
python3 SKILL_DIR/scripts/orca_workflow.py --orca /absolute/path/to/orca \
  trace --root RUN_ROOT --timeout 120 -- \
  orchestration run-show --id RUN_ID
```

- The executable resolves from the global `--orca` argument (default `orca`).
  It executes exactly once with no shell and no retry.
- Records land in `<root>/trace.jsonl` with `opId`, UTC timestamp, sanitized
  `argv` (prompt, spec, body, and secret material excluded), `returncode`,
  `timedOut`, and receipt-safe metadata only.
- CLI stdout/stderr pass through to the caller untouched; raw outputs are
  never written to the trace.
- `--json` is appended automatically except for `--version` and `skills get`.

## State file

Maintain coordinator-owned `state.json` under `RUN_ROOT`, alongside the
Markdown checkpoint. Required fields are `schemaVersion`, `runId`, `phases`,
`pendingDeliveries`, `openQuestions`, `unknownOperations`, `combinedValidation`;
each phase requires `id`, `taskId`, `deps`, `acceptance`, `evidence`, `checks`.
`dispatchId`, `declaredOutcome`, cleanup fields and `resolvedOperations` are
optional until applicable. Workers may read this state, not write it. Update
both records at each lifecycle, acceptance or decision boundary.

```json
{
  "schemaVersion": 1,
  "runId": "run-abc123",
  "declaredOutcome": "active",
  "phases": [
    {
      "id": "phase-1",
      "taskId": "task-1",
      "dispatchId": "disp-1",
      "deps": [],
      "acceptance": "accepted",
      "evidence": ["reports/phase-1-verification.md"],
      "checks": [
        {"status": "passed", "evidence": "reports/phase-1-tests.log"}
      ],
      "cleanup": "released",
      "cleanupEvidence": "reports/disp-1-release.md",
      "retentionAuthorized": false
    }
  ],
  "pendingDeliveries": [],
  "openQuestions": [],
  "unknownOperations": [],
  "combinedValidation": {"required": false, "status": "pending"}
}
```

Rules enforced by the engine:

- `declaredOutcome` ∈ `completed|blocked|partially-completed|active`.
- `acceptance` ∈ `pending|accepted|blocked|rejected`. `accepted` requires
  non-empty `evidence` AND a non-empty `checks` list where every check is
  `passed`; each `evidence`/`checks[].evidence` path must exist (relative to
  the state file directory or absolute). These are coordinator attestations;
  file existence does not prove code correctness.
- `cleanup` ∈ `released|retained|reused` is mandatory for every dispatched
  phase; `retained` requires explicit `retentionAuthorized: true` plus
  `cleanupEvidence`.
- `combinedValidation.status` ∈ `passed|pending|failed`; when required,
  `passed` needs an existing `evidence` artifact.
- A repair becomes the phase's current `taskId`/`dispatchId`. Keep prior
  attempts and their cleanup proof in the Markdown ledger; the monitor checks
  additional run workers for unresolved resource ownership.

## Monitor

Take read-only snapshots of the live run and evaluate eligibility:

```bash
python3 SKILL_DIR/scripts/orca_workflow.py monitor --root RUN_ROOT \
  --state RUN_ROOT/state.json --samples 3 --interval 5
```

- Scoped observations only: `run-show`, `task-list`, and paginated
  `worker-list --include-remote`. No check/inbox reads, no acks, no
  mutations — the monitor is strictly read-only and never consumes the
  mailbox FIFO; Delivery state arrives through `orca_mailbox_receive` only.
- Writes redacted `snapshots.jsonl` and `monitoring.json` under `--root`.
- Snapshots are a sequential collection, not an atomic view; workers and
  tasks observed in one pass may have changed between calls.
- Unknown observations (unfamiliar response fields, missing expected Task or
  Dispatch, unverifiable worker liveness) report `completionEligible: false`.
  Unknown blocks completion; it is never translated into eligible.
- Exit codes: `0` eligible; `1` findings or unmet preconditions; `2` invalid
  state file or unavailable live observation.

## Replay

Run the same diagnostic engine offline against a recorded snapshot:

```bash
python3 SKILL_DIR/scripts/orca_workflow.py replay --state RUN_ROOT/state.json \
  --snapshot RUN_ROOT/snapshots.jsonl
```

JSON report on stdout; exit `0` when eligible, `1` otherwise, `2` on invalid
input.
For `.jsonl`, replay evaluates the last nonempty snapshot; `.json` accepts
one normalized snapshot object. The state file must correspond to that
observation. Replay does not turn historical results into fresh proof.


## Evaluation contract

`evaluate(state, snapshot, base_dir)` returns `{runId, completionEligible,
outcome, readyPhases, findings[]}` with finding codes: `blocked_phase`,
`unaccepted_phase`, `acceptance_gate_unmet`, `missing_evidence`, `failed_check`,
`cleanup_pending`, `unauthorized_retention`, `stale_dispatch`,
`unverifiable_worker`, `unsettled_task`, `pending_delivery`,
`open_question`, `unknown_operation`, `combined_validation`,
`observation_unavailable`, `premature_completion`.

Outcome mapping: `completed` only when eligible; `partially-completed` when
at least one phase is accepted; otherwise `blocked` or `active`. The engine
attests recorded state against observation; it does not independently
validate code, and it never invents stop/retry/release instructions.

## Harness

```bash
python3 SKILL_DIR/scripts/orca_workflow.py harness
```

Runs the bundled `scripts/tests` unittest scenarios only — no live workers,
no paid inference. A green harness run proves the diagnostic logic, not that
any coordinator runtime was smoke-tested.

## Remediation and post-mutation sampling

- After any coordinator mutation (dispatch, retry decision, acceptance),
  take a fresh monitor sample before relying on the result; a snapshot taken
  before the mutation says nothing about its effects.
- On `observation_unavailable` or `unverifiable_worker`, keep the phase
  unsettled, record the unknown in `unknownOperations`, and re-sample after
  the remediation authorized by the live Orca guide — never invent one.

Unfinished traced mutations, timeout or rejected/partial receipts populate
`traceUnknownOperations` in snapshots and block completion. A local `opId`
is a trace correlation ID, **not** an Orca retry-request ID. Use the receipt's
native request identity and the live guide to reconcile resources. Record a
reconciled local opId in optional `resolvedOperations` only after capturing
that evidence in the Markdown checkpoint; never clear it just to pass the
monitor. A malformed trace stream is an input error, not an empty history.
`readyPhases` is a diagnostic candidate list, not dispatch authorization;
the coordinator still checks write conflicts, permission and current state.

