# Checkpoint and Recovery

## Purpose and location

Create a private run directory under the plan's `reports/`, for example
`reports/orca-plan-runs/<UTC>-<random>/`, before tracing Run creation.
Use directory mode 700 and a `.gitignore` containing `*`; never stage its
contents. Keep `checkpoint.md`, `state.json`, `trace.jsonl`,
`snapshots.jsonl` and `monitoring.json` there. Store the exact Orca Run ID
inside the records once returned, not a predicted identifier in the path.
On resume, preserve the existing checkpoint and trace; do not create a
second Run or silently discard an uncertain operation.

Create the checkpoint immediately after Run creation or, during resume, after
the first successful reconciliation. Update it after Task creation, Dispatch
start or settlement, user/coordinator decisions, phase acceptance, repair,
commit, a planned session handoff, and any uncertain operation.

## Checkpoint shape

```markdown
# Orca Plan Run Checkpoint

## Identity
- Plan: <absolute path>
- Orca Run: <run id>
- Coordinator context: <workspace and terminal when known>
- Updated: <timestamp>

## Authorization
- Auto decisions: enabled|disabled
- Commit: enabled|disabled
- External effects: <explicit grants or none>

## Phase ledger
| Phase | Task | Active/last Dispatch | Plan status | Evidence | Next action |
|---|---|---|---|---|---|

## Pending decisions
| Message or gate | Owner | Question | Allowed scope | Status |
|---|---|---|---|---|

## Worker cleanup
| Dispatch | Settlement | Reuse/retain/release | Proof |
|---|---|---|---|

## Git state
- Worktree: <path>
- Accepted commits: <sha or none>
- Uncommitted accepted phases: <phase ids or none>
- Unrelated dirty state: <paths or none>

## Next action
<one concrete reconciliation or dispatch action>
```

Write identifiers and evidence exactly as returned. Redact credentials, tokens,
prompt secrets, private data, and raw logs.

## Recovery sequence

Recovery is reconciliation, not replay:

1. Load the version-matched bundled orchestration guide through the Orca
   executable (via `skills get`), then keep using the executable that served
   the guide.
2. Read the plan and phase files; they own desired work and phase completion.
3. Inspect the named Orca Run, Tasks, Dispatches, Deliveries, and worker fleet;
   they own lifecycle. Include remote enumeration when the checkpoint names a
   remote worker.
4. Inspect Git status, diff, and recorded commits; Git owns workspace results.
5. Compare those sources with the checkpoint. Correct stale checkpoint rows,
   but never rewrite plan, Orca, or Git facts to match the note.
6. Process replayed Deliveries idempotently before acknowledging them. Resume a
   pending worker question by its existing identity rather than creating one.
7. Continue only the literal safe next action supported by current evidence.

## Unknown and partial operations

If a mutation response was lost, inspect its request identity through the live
Orca recovery contract before retrying. An absent receipt is not proof the
mutation never happened; inspect affected Tasks, Dispatches, and terminals.

Treat lost contact, null observations, stale status, unchanged output, timeout,
and terminal silence as `unverifiable`. Preserve work and keep inspecting or
waiting. Stop, abandon, retry, or release only with the positive evidence and
exact action authorized by the current Orca guide.

If context is about to compact, finish the current atomic read/write, write the
checkpoint, and leave the Run active. On the next context, run the recovery
sequence before dispatching anything.
