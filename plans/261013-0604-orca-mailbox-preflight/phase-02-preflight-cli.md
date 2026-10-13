---
title: "Dependency preflight and CLI"
status: todo
---

# Dependency preflight and CLI

## Ownership

`packages/orca-mailbox/src/{preflight,cli}.ts` and dependency boundary tests.

## Requirements

- [ ] Sourced explicit inventory, incomplete inventory reported unknown.
- [ ] Required missing/unknown blocks; unrelated runtime requirements ignored.
- [ ] Executable, resource, project script and read-only service checks.
- [ ] Installed/capability/context/smoke evidence levels remain distinct.
- [ ] CLI uses the same mailbox/recovery core and works without a harness.

## Implementation

Probe only bounded read-only interfaces; never execute arbitrary plan shell
commands, install packages, change auth or approve prompts. Verify selected
runtime AgentKit resources and registration separately from file presence.
Account for Python/POSIX prerequisites if existing diagnostics are used.

## Acceptance

CLI preflight provides per-dependency source, evidence and remediation with
nonzero exit when blocked. Test missing requirements, unreachable service,
missing package script/dependency and target-specific requirements.
