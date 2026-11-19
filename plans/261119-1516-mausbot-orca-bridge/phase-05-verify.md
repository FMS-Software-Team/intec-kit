# Phase 5 — Verification and review

- [x] `npx vitest run` green for the kit and the package (76 tests).
- [x] `npm run build` green with the package emitted.
- [x] Fake-binary smoke: real CLI + fake `orca`/`openmausbot` runs submit, dispatch, gate, card, duplicate submit.
- [x] Review scope, idempotency, security and restart paths; repair findings.

Evidence:
- Live Orca 1.4.263 spike: repo/agent/terminal/run/task/worker/check/reply shapes, `check` has no delivery id, retry flags rejected on existing worktree.
- `npm run build && npx vitest run` → 10 files, 76 tests pass.
- Smoke: submit creates one task, duplicate exits 3, dispatch → worker_done → gate → card, state `done`.

Still unverified:
- A real worker completing a real repo task end to end; no live `worker-start` dispatch was run from the package.
- Chat delivery through a live mausbot pi thread (the smoke uses a fake `openmausbot`).
- systemd unit under a real user session.
- Pi's approval tap count.
