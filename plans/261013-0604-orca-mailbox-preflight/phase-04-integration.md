---
title: "Build, installation and cutover"
status: todo
---

# Build, installation and cutover

## Ownership

Root installer resource types/layout/config, package build/staging, manifest,
skill resources and integration docs.

## Requirements

- [ ] Independent package tsconfig; no widening root sync CLI source boundary.
- [ ] Deterministic compiled runtime assets, explicit Pi/OMP extension resources.
- [ ] Existing lockfile/hash/local-modification protection retained.
- [ ] Installed CLI and extensions run without source checkout.
- [ ] Skill/callers use new mailbox/preflight API, not manual protocol.

## Implementation

Extend extension resource support only for Pi/OMP. Build package into staged
owned extension directories; never replace Orca-managed files. Update skill
instructions to use registered tools or packaged CLI, keep lifecycle/acceptance
outside package and diagnostic monitors read-only.

## Acceptance

Temporary-home installer smoke proves extension install, update and local
modification preservation. Packaged CLI and live runtime loader prove compiled
assets resolve their own dependencies. Root tests/build remain passing.
