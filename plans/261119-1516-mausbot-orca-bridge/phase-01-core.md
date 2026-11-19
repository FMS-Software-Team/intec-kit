# Phase 1 — Core primitives

Implement config, TaskSpec validation, glob scope matching and atomic state.

- [x] `BridgeConfig` loader validates projects, agents, check commands and defaults.
- [x] TaskSpec validation rejects missing objective and malformed arrays.
- [x] Request id and spec `id` are deterministic for idempotent submit.
- [x] Glob matcher handles `*`, `**`, `?`, deny-wins and empty allow lists.
- [x] State persists atomically (tmp + rename) with pointer-only task records.
- [x] Unit tests cover config, spec, glob and state.

Evidence: `npx vitest run packages/mausbot-orca/tests` green.
