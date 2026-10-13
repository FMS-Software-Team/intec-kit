---
title: "Verification and review"
status: todo
---

# Verification and review

## Requirements

- [ ] Build and affected existing tests pass after integration.
- [ ] CLI exercises dependency gates and real native transport.
- [ ] Failure scenarios prove same-ID recovery and no premature ack/retry.
- [ ] Actual Pi mailbox/recovery smoke recorded.
- [ ] Actual OMP mailbox/recovery smoke recorded.
- [ ] Independent contract/security review findings resolved.

## Safety

Use isolated artifacts and newly owned resources only. Never mutate or close
existing runs/terminals. No dependency installation, model/permission changes
or credential output. Unknown runtime state is a blocker, not permission to
force cleanup. Record exact unavailable prerequisite and attempts if a live
path is unreachable; do not check off that criterion.

## Evidence

Record commands, expected versus observed outcomes and owned-resource cleanup.
Tests prove package behavior; live probes prove the runtime path separately.
Finalize docs and plan state only against observed acceptance evidence.
