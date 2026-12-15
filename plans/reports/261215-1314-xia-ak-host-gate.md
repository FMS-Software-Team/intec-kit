# Feature Comparison: ak host gate vs intec-kit host capacity

## Source

- **Binary:** `/home/vif/.local/bin/ak` — AgentKit CLI `3.5.0-beta.3`
- **Go module:** `github.com/bestagentkits/agentkit/apps/cli` (repo private, not fetchable from GitHub)
- **Evidence:** `ak host --help`, `ak host status --help`, `ak host watch --help`, `ak host gate --help`, observed snapshots in `~/.agentkit/host/status.json`, and `ak host gate --max-wait 0 -- true`.
- **Mode:** `--compare` (default because the request names the feature without stating a target integration or mode).

## Local Project: intec-kit

- Related code: `src/capacity.ts`, `src/memory.ts`, `src/todos/orca.ts` (`admissionFor`, `canDispatch`), `src/todos/dispatch.ts`, `src/todos/interact.ts`.
- Existing capacity model is **project/queue-scoped**: slots, declared preview/verify CPU, Docker disk floor, agent memory budget, learned per-agent RAM estimates, host RAM + memory PSI.

## Head-to-Head

| Aspect | Source (`ak host gate`) | Local (`intec-kit`) | Recommendation |
| --- | --- | --- | --- |
| Unit of decision | Any wrapped heavy shell command (`ak host gate -- <cmd>`) | Todo worker / verify / preview admission in the queue | Keep local admission as policy; borrow host gate as a command wrapper, do not replace admission |
| Signals | CPU busy %, memory used %, physical disk active %/latency/throughput, per-volume free space, top-I/O processes | Host RAM + memory PSI, Docker disk free, preview slice RAM, declared/estimated CPU/RAM/slots | Add host CPU/disk pressure signals to local model only if needed; avoid duplicate watchers until then |
| Verdicts | `go`, `throttle`, `hold`, `clean`, `unknown` with explicit reasons | `ok` admission or `over-slot` / `over-cpu` / `over-disk` / `over-memory` | Map host verdict to a pre-dispatch wait/queue reason (e.g. `over-host`), not a silent override |
| Thresholds (defaults) | hold: CPU ≥95%, memory ≥95%, disk active ≥90% or latency ≥100 ms; throttle: CPU ≥85%, memory ≥88%, disk ≥70% or ≥50 ms; clean: free space below floor (default 25 GB, per-volume override) | Queue slots, CPU budget, disk floor, agent memory budget | Keep thresholds configurable; reuse local config style rather than hardcoding AgentKit env vars |
| Waiting behavior | Blocks before starting; backoff 15s → 30s → 60s; `--max-wait` bounds wait (default 30m), then runs with warning; snapshot used only if same floor/paths/thresholds | Dispatch queues todo with reason and retries on next pass; resume waits for RAM | Prefer queue-native wait for workers; shell-wrap only local CLI commands that are not dispatched through queue |
| Priority | Linux: nice 10 + idle I/O class when host was pressured; inherited by children; Windows/macOS equivalents | None at process launch | Optional `nice`/`ionice` wrapper for heavy local commands; low blast radius |
| Pause/resume | Optional `--pause-on-hold`: SIGSTOP after two 30s hold checks, SIGCONT when hold ends, bounded by `--max-pause`, signal-safe | Not present | Do not port initially; risky with test timeouts and long preview runs |
| Watcher | One machine-wide watcher writes `~/.agentkit/host/status.json` every 5s; inbox notices per worktree; idle exit 30m; desktop notification option | No background host watcher; capacity sampled on demand by dashboard/queue | Reuse AgentKit's snapshot if installed instead of running a second watcher; otherwise sample only at decision points |
| Free-space guard | Per-volume floor, small tmpfs floor capped at quarter volume size | Docker disk floor only | Reuse idea: floor should not make a small tmpfs block the host |
| Safety | `ak host gate` only delays/starts command; `--max-wait 0` skips check; read-only status sampling | Local admission refuses/defer decisions without killing work | Keep fail-open behavior for unavailable host metrics (`unknown` does not block) |

## Recommendation

1. **Do not port the full watcher + pause/signal machinery** into `intec-kit` now. It overlaps with existing admission, adds a long-running background service, and creates two sources of host pressure truth on the same machine.
2. **If the goal is to stop heavy worker/verify work under CPU/disk pressure:** add one optional `host` gate in `canDispatch` that reads AgentKit's existing `~/.agentkit/host/status.json` when fresh (or samples CPU/disk on demand), returning a queueing reason (`over-host-pressure`) with the same fail-open semantics. Keep command-level coercion outside the queue.
3. **If the goal is to protect the developer's shell commands:** provide a thin `intec gate -- <cmd>` wrapper that reuses `ak host gate` when `ak` is installed, or implements only wait + low-priority on Linux. Do not duplicate the watcher.
4. **If the goal is only to understand the feature:** this report is the complete behavioral summary; no code change was made.

## Decisions to confirm before implementation

| Decision | Source's way | Our way | Risk if wrong |
| --- | --- | --- | --- |
| Integration point | CLI wrapper for any command | Queue admission (`canDispatch`) | Wrapping workers at process level bypasses queue state and retry semantics |
| Signal source | Own 5s watcher snapshot | Read AgentKit snapshot if fresh; on-demand sampling otherwise | Two watchers = duplicated I/O and stale/conflicting verdicts |
| Blocking threshold | `hold` + `clean` block; `throttle` runs low priority | Queue only on `hold`; show `throttle` warning | Over-blocking kills throughput; under-blocking risks host OOM |
| Pause/resume | SIGSTOP/SIGCONT with `--max-pause` | Defer to queue retry; no signals | Pausing a test process can exceed its timeout and produce false failures |
| Platform scope | Linux/macOS/Windows | Linux first (`/proc`, Docker host) | Cross-platform code without host counters reports `unknown` |

## Risk score

**Low (1 critical assumption):** the stale-snapshot contract and whether `intec-kit` should depend on AgentKit's `status.json`. If implemented as pure CLI wrapper or with on-demand sampling, blast radius is isolated to one gate module.
