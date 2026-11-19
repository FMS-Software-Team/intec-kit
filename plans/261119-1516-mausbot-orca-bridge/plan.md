---
title: "mausbot-orca bridge"
description: "Watcher-first bridge: mausbot coordinator bot submits coded tasks, a systemd watcher drives Orca Run/Task/Dispatch, gates on evidence, and returns a short chat card."
status: in-progress
priority: P1
effort: ""
tags: []
created: 2026-11-19
---

# mausbot-orca bridge

## Overview

Implement the confirmed design in `docs/parent-agent-architecture.md` as the
`packages/mausbot-orca` package. A coordinator bot in mausbot calls
`mausbot-orca submit`; a systemd watcher owns the Orca binding, dispatch, wait,
gate, retry and chat milestones. LLM turns stay at intake and final synthesis.

Live spike (2026-11-19) confirmed on Orca 1.4.263:

- `terminal create` returns `result.terminal.handle`; a `sleep infinity` pane
  survives as a coordinator consumer.
- `run-create --from <handle>` returns `result.runId`; `task-create` returns
  `result.taskId`; `--full` also returns `result.mutation.requestId`.
- `check --wait` timeout returns `result.timedOut`; a real batch returns
  `result.messages[]` with message ids (no delivery id and no retry-request —
  recovery reconstructs from `inbox` by message id).
- Wake types are validated: only documented types such as `worker_done`,
  `question`, `escalation` are accepted.

## Goals

| # | Goal | Priority |
|---|------|----------|
| 1 | One bot call dispatches exactly one Run/Task/Dispatch; submit is idempotent | P1 |
| 2 | Watcher waits without an LLM and survives restart, terminal loss and Orca restart | P1 |
| 3 | Gate uses the project check command plus git-derived files against allow/deny | P1 |
| 4 | Retry once, then escalate with two options; answers route back to Orca | P1 |
| 5 | Chat milestones are idempotent and text-only | P1 |

## Phases

| # | Phase | Status |
|---|-------|--------|
| 1 | [Core primitives](./phase-01-core.md) | In progress |
| 2 | [Adapters and handoff](./phase-02-adapters.md) | Pending |
| 3 | [Watcher engine](./phase-03-engine.md) | Pending |
| 4 | [CLI, skill, packaging](./phase-04-cli-skill.md) | Pending |
| 5 | [Verification and review](./phase-05-verify.md) | Pending |

## Success Criteria

- [x] `mausbot-orca submit` with the same request id returns the same task and creates no second Task or Dispatch.
- [x] A worker failure produces exactly one retry, then one escalation card.
- [x] The gate rejects a failed check command and any file outside allow/deny.
- [x] Restart after a consumed batch reconstructs unseen messages from `inbox` by id.
- [x] Terminal loss recreates the coordinator and rebinds each Run with `run-use`.
- [x] `npm run build` and `npx vitest run` pass.

## Constraints and non-goals

Node 20+ TypeScript ESM, no new runtime dependencies, no patch to openmausbot.
The bot gets one approval tap per assignment on the pi engine. Orca owns
Run/Task/Dispatch; this package stores pointers only. No auto-merge, no MCP
server, no second scheduler, no diff or report text in chat.
