---
title: Orca mailbox preflight and native recovery verification
date: 2026-10-13
summary: Independent core/CLI/adapters completed; real Pi/OMP and native recovery verified; user-owned resources preserved.
---

# Orca mailbox preflight and native recovery verification

## Outcome
Implemented `packages/orca-mailbox`: independent Node >=20, zero-runtime-dependency core/CLI, Pi/OMP adapters and sourced plan preflight. Orca remains the sole mailbox, identity, Delivery and lifecycle authority. Installed 6 owned assets into Pi/OMP/Codex/Claude without force; no commits or publication.

## Failures and decisions
- Native worker attempts initially failed on harness/dispatch startup scope; repaired using issued identity and session metadata, never guessed credentials or changed models/defaults.
- Compiled-Bun harnesses misreported Node identity for dependency resolution. Project checks now use the canonical Node executable and declared dependencies, not an implicit installation.
- Review reproductions exposed four fail-open/liveness boundaries: shapeless check cleared a delivery, native probe fences were discarded, corrupt SDK state looked healthy, and a reclaimer crash wedged its file gate. Fixed strict whole-receipt validation, durable probe fencing, unknown corrupt-state status and PID/UUID directory recovery gates.
- Real same-PID WorkerThread proved a new live-owner exception could erase another thread's marker. Removed the exception: only provably dead PIDs are reclaimable. Node >=20-compatible child fixtures avoid strip-types and Promise.withResolvers; unreachable check/ack request-show branches and duplicate write/read tests were removed.
- Two newly added regression fixtures failed due to unsaved scenario data and bind-only state setup. Fixed setup, kept consumer assertions. Smoke helpers also confused unresolvedOps, normalized payload fields and journal-only recover versus external ACK refresh; corrected helpers against actual receipts rather than changing correct product behavior.

## Verification
`npm run build` passed. Final Vitest: 7 files, 148 tests passed; affected core/adapter rerun: 84 passed. Python tracer/monitor/harness: 15 passed. Frozen pre-fix production package failed all four review boundaries; current compiled and final packed package passed. Real WorkerThread changed from entering while a live owner held its gate to preserving it and waiting.
Actual Pi and OMP native workers proved shared CLI/SDK pointers and same-ID ask/reply/recover/resume. Current native smoke passed six checks: initial empty FIFO, fixed whole-batch replay, inline next delivery on ACK, positive ACK despite next-message wait timeout, completed native request and final empty pointers. Final packed CLI/API preflight was ready outside checkout. Plan status: completed, 5/5 phases and 25/25 phase tasks; validation passed.

## Resource accounting
3 OMP attempts archived and released. 2 Pi terminals are native user-owned/user_takeover and were not touched. Coordinator was already operator-closed, so no close was reissued. Native Run `run_32d336bb7b0e` is retained and remains completion-ineligible for unauthorized_retention/cleanup_pending; implementation completion does not assert native Run completion. Owned smoke scripts, binary, tarball and fresh fixtures removed; bindings, durable state, traces, native receipts and user-owned runtime data retained at `/tmp/intec-orca-mailbox-live-7ft0e2vx/`.

## Durable references
`packages/orca-mailbox/README.md` and `plans/261013-0604-orca-mailbox-preflight/phase-05-verification.md` own the current contract and evidence. No dependency installation, native-managed extension overwrite, auth/model/default change, reset, commit or publish. AgentWiki publish skipped.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
