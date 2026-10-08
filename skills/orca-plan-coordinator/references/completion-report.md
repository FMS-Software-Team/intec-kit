# Completion Report

Lead with the outcome and give the user enough evidence to continue without
opening every worker transcript.

```markdown
## Orca Plan Result

- Plan: <path>
- Run: <run id>
- Outcome: completed|partially-completed|blocked
- Phases: <accepted>/<total>; <blocked> blocked
- Runtime: <effective worker agents, not merely requested values>
- Verification: <checks and review evidence>
- Git: <commits when authorized, otherwise concise working-tree state>
- Checkpoint: <path>
- Worker cleanup: <all released/reused/retained, or exact exception>

### Phase outcomes
| Phase | Outcome | Evidence | Commit or working-tree state |
|---|---|---|---|

### Next action
<one concrete action, or “None; requested plan execution is complete.”>

### Unresolved questions
- None
```

Use `partially-completed` when accepted work exists but another phase is
blocked. Name skipped checks and unverified claims. Report `unverifiable`
lifecycle state literally rather than translating it to failed or exited.

Do not claim a requested runtime or model was used unless Orca reports it as
effective. Do not claim cleanup is complete while a settled worker still lacks
a reuse, retention, or release decision.
