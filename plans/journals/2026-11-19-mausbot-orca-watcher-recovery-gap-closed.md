---
title: "mausbot-Orca watcher: recovery gap closed"
date: 2026-11-19
---

# mausbot-Orca watcher: recovery gap closed

Design task: mausbot (OpenMausBot) dispatches tasks to Orca via a watcher-first bridge.

Decisions: watcher owns Orca Run/Task/Dispatch and waits with check --wait; bot only intakes and replies; hybrid intake; three chat milestones via openmausbot send --send-id; no openmausbot patch, no MCP.

This entry: closed the consumed-batch recovery gap. check marks a batch handled on return and the --retry-request id exists only in that response, so the watcher now persists the raw response atomically before processing, dedupes by deliveryId, and reconstructs lost responses from read-only inbox (which lists handled:true deliveries). Added the crash-window failure row and a fault-injection test.

> Historical work record — not durable authority. Prefer docs/specs/ADRs for current decisions.
