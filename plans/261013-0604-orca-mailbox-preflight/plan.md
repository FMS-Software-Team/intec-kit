---
title: "orca-mailbox-preflight"
description: "Independent Orca mailbox/recovery/preflight package with CLI and Pi/OMP adapters."
status: completed
priority: P1
effort: ""
tags: []
created: 2026-10-13
---

# orca-mailbox-preflight

## Overview

Implement the confirmed advisory brief in `packages/orca-mailbox`. Orca owns native
question/reply/Delivery authority; the package owns protocol mechanics, recovery
and sourced dependency checks. CLI and Pi/OMP tools use the same core.

## Goals

| # | Goal | Priority |
|---|------|----------|
| 1 | Protocol and recovery executable outside a harness | P1 |
| 2 | Required missing/unknown dependency blocks plan execution | P1 |
| 3 | Pi and OMP tools share one core and recover durable pointers | P1 |
| 4 | Installed assets work without the source checkout | P1 |

## Phases

| # | Phase | Status |
|---|-------|--------|
| 1 | [Native protocol and recovery](./phase-01-protocol.md) | Done |
| 2 | [Dependency preflight and CLI](./phase-02-preflight-cli.md) | Done |
| 3 | [Pi and OMP adapters](./phase-03-adapters.md) | Done |
| 4 | [Build, installation and cutover](./phase-04-integration.md) | Done |
| 5 | [Verification and review](./phase-05-verification.md) | Done |

## Success Criteria

- [x] Native IDs survive timeout/restart; unknown mutations never blind retry.
- [x] Full FIFO Delivery cannot be acknowledged with unprocessed messages.
- [x] Required dependency missing/unknown blocks; unrelated runtime does not.
- [x] Core/CLI run without harness SDKs.
- [x] Actual Pi and OMP mailbox/recovery smoke has evidence.
- [x] Installed CLI/adapters run without a source-checkout dependency.
- [x] Skill/callers use the new package; obsolete manual protocol is removed.

## Constraints and non-goals

Node 20+ TypeScript, own package/build boundary; public Orca CLI only. No
dependency installs, credentials/permission changes, commits or publication.
Never overwrite native Orca-managed extensions. No scheduler/DAG,
dispatch/repair, heartbeat/worker_done, acceptance/commit, Herdr changes,
alternate mailbox backend or daemon.

## Verification

Run build and existing Vitest tests plus the Python diagnostic harness after
integration. Exercise CLI preflight gates and native mailbox scenarios with
isolated artifacts, then launch actual Pi/OMP adapters and prove same-ID
recovery. Record any unreachable runtime/auth prerequisites precisely; do
not mark a phase complete without its required evidence.

Observed commands, same-ID receipts, review fixes and cleanup accounting are in
[phase-05-verification.md](./phase-05-verification.md#evidence).
Implementation acceptance is complete; the separate native verification Run
remains preserved and completion-ineligible because two Pi terminals are
user-owned without retention authorization. They were not forced closed.

<!-- slug: orca-mailbox-preflight -->