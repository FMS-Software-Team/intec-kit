# Phase 2 — Adapters and handoff

- [x] Orca CLI adapter parses the JSON envelope, ignores `_keepalive`, and exposes typed verbs.
- [x] Chat adapter sends `openmausbot send --thread … --send-id …`.
- [x] Unix-socket server accepts `submit` and `answer`; client reports exit 4 when absent.
- [x] Submit creates Run/Task synchronously and queues the Dispatch intent.
- [x] Tests cover envelope parsing, socket round-trip and unavailable watcher.
