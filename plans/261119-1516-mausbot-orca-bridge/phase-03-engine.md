# Phase 3 — Watcher engine

- [x] Startup reconciles coordinator handle, Runs, dispatches and unseen inbox mail.
- [x] `check --wait` loops on timeout; the whole batch is processed before the next check.
- [x] Message ids are persisted after successful handling; `inbox` reconstructs a crash-window batch by id.
- [x] Gate runs the project check command and git-derived changed files against scope.
- [x] Gate pass sends one synthesis card; failure retries once with `--retry-of`, then escalates.
- [x] Escalation answers route to `reply` or retry/stop; stale pending items deny after the timeout.
- [x] Outbox retries chat sends with the same `--send-id`.
