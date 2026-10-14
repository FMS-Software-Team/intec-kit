---
title: "Native protocol and recovery"
status: todo
---

# Native protocol and recovery

## Ownership

`packages/orca-mailbox/src/{types,core,transport,store,process}.ts` and protocol behavior tests.

## Requirements

- [x] Native identity verification and safe no-shell CLI transport.
- [x] Durable question/receipt pointers and same-ID resume.
- [x] Unknown mutations block blind retry; fenced actor stops.
- [x] Whole Delivery acknowledgment requires every message handled.

## Implementation

Persist intent before mutation, classify returned native receipt, then atomically
save recovery state. Keep local operation ID distinct from native request ID.
Questions become handled only through a successful native reply; non-question
handlers supply existing evidence. Local serialization is cooperative; native
fencing remains authority. No raw bodies, credentials or capabilities in logs.

## Acceptance

Consumer-visible timeout, replay, lost response, stale binding, role violation,
privacy and incomplete-Delivery scenarios pass through the production core.
