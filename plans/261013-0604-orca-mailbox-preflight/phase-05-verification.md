---
title: "Verification and review"
status: todo
---

# Verification and review

## Requirements

- [x] Build and affected existing tests pass after integration.
- [x] CLI exercises dependency gates and real native transport.
- [x] Failure scenarios prove same-ID recovery and no premature ack/retry.
- [x] Actual Pi mailbox/recovery smoke recorded.
- [x] Actual OMP mailbox/recovery smoke recorded.
- [x] Independent contract/security review findings resolved.

## Safety

Use isolated artifacts and newly owned resources only. Never mutate or close
existing runs/terminals. No dependency installation, model/permission changes
or credential output. Unknown runtime state is a blocker, not permission to
force cleanup. Record exact unavailable prerequisite and attempts if a live
path is unreachable; do not check off that criterion.

## Evidence

- `npm run build` passed. Final `npm test`: **7 files, 148 tests passed**;
  targeted receipt/adapter rerun: **84 passed**. Python diagnostics:
  `python3 -m unittest discover -s skills/orca-plan-coordinator/scripts/tests -v`:
  **15 passed**.
- Production-class crash/receipt reproduction against the frozen pre-fix
  package failed all four boundaries as expected: shapeless check erased the
  tracked delivery; native authority-probe fence was lost; SDK corrupt-state
  status reported healthy; a crashed file gate timed out after 15 seconds.
  Current compiled and final packed classes passed all four boundaries.
- Real WorkerThread reproduction before the live-PID guard fix:
  `enteredWhileHeld:true, ownerFilePreserved:false`. After:
  `enteredWhileHeld:false, ownerFilePreserved:true`. Regression covered by
  the permanent same-PID live-owner test; child fixtures need no Node-22
  strip-types or Promise.withResolvers.
- Actual Pi/OMP SDK autodiscovery observed all **10 active** mailbox/preflight
  tool names per runtime. Native worker runs completed with shared CLI/SDK
  actor state and same-ID question recovery:
  Pi `msg_cb1fe7f69641`, `msg_615db8b8db08`;
  OMP `msg_beb11697f940`, `msg_842a361882ae`.
  Both final worker pointers: pending question null, delivery null,
  unresolvedOps empty. Native dispatch authority attested success.
- Current native-core smoke: fixed whole-batch replay, inline next delivery
  on ACK, positive matching ACK plus timeout waiting for the next batch, and
  completed native request `18c5989c-f8c1-4dbe-afcb-68bc98eaa67e`.
  Final coordinator pointers: pending question null, delivery null,
  unresolvedOps empty. External ACK refreshed through a faithful receive;
  recover reconciles journaled intents, not an unjournaled external ACK.
- Final targeted no-force install applied **6 owned assets**, pruned none.
  Final npm-packed CLI help/status and Codex-target preflight succeeded from
  `/tmp/intec-orca-mailbox-live-7ft0e2vx/consumer`; packed API resolved both required build/test dependencies
  through the canonical Node runtime and reported ready. Packed core/SDK
  corruption/fence/crash reproduction also passed.
- Preserved proof root: `/tmp/intec-orca-mailbox-live-7ft0e2vx/`.
  `validated-sdk-proof.json`, `native-current-receipt-proof.json`,
  `pi-registry.json`, `omp-registry.json`, `cleanup-receipts.json`,
  and `monitor/{trace.jsonl,snapshots.jsonl,monitoring.json}`.
- Resource accounting: **3 OMP attempts archived and released**; **2 Pi
  terminals are native user-owned/user_takeover and were not touched**.
  The coordinator was already operator-closed when inspected; no close was
  reissued. Native Run `run_32d336bb7b0e` is preserved, not reset/deleted.
  The diagnostic monitor correctly blocks run completion for unapproved Pi
  retention (`unauthorized_retention`, `cleanup_pending`); implementation
  completion is not a claim that this native verification Run is complete.
- Helper-only failures (`unresolved` versus `unresolvedOps`, normalized
  message fields inside `payload`, external ACK versus journal recovery)
  were corrected against actual receipts/source, not by changing product
  behavior. Native request IDs come from `result.mutation.requestId` or
  native error data, never the transport envelope ID.
- No dependency installation, auth/model/default changes, commits or
  publication. Native Orca-managed assets and user-owned terminals were
  excluded from installer/cleanup ownership.
