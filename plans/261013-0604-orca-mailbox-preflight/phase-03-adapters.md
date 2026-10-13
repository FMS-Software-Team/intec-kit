---
title: "Pi and OMP adapters"
status: todo
---

# Pi and OMP adapters

## Ownership

`packages/orca-mailbox/src/adapters/` and adapter lifecycle scenarios.

## Requirements

- [ ] Valid tool schemas for actual Pi and OMP SDKs.
- [ ] One shared core for protocol, preflight and recovery.
- [ ] Explicit verified binding and durable session-local pointer.
- [ ] Automatic reconciliation and pending reminder across session/compaction.
- [ ] Missing or stale binding refuses mutation; no native integration override.

## Implementation

Use harness-specific schema/registration at the edge. Load configured binding
or session pointer, verify against native Orca before mailbox operations, and
reconcile receipts before mutations. Context reminders are ephemeral and do
not send new questions, consume Deliveries or restart workers.

## Acceptance

Launch actual Pi/OMP extensions, observe tool registration and complete a
native ask/reply/resume scenario with same-ID recovery per harness.
