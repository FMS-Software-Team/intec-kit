# Báo cáo nghiên cứu: Orca CLI — methods, tích hợp và orchestration

Thời điểm nghiên cứu: 2026-10-13. Nguồn chính: `orca` CLI v1.4.224 cài trên máy (249 commands, `agent-context` schema v1), skill guides bundled (`orca-cli`, `orchestration` + 7 references), và docs công khai tại [onorca.dev](https://www.onorca.dev/docs/cli/orchestration) / [github.com/stablyai/orca](https://github.com/stablyai/orca).

## Tổng quan

Orca là ADE (Agent Development Environment) của Stably AI — chạy nhiều coding agents (Claude, Codex, OMP, Pi, Grok, Gemini, Cursor, OpenCode, Antigravity, Muse…) song song, mỗi agent trong worktree/workspace tách biệt. `orca` CLI là giao diện dòng lệnh thao tác toàn bộ: worktree, terminal, browser nhúng, orchestration DAG, remote hosts, automations. Hầu hết lệnh cần runtime đang chạy (`orca open` hoặc `orca serve`); mọi lệnh đều có `--json` cho agent-driven calls.

## Mô hình core

| Khái niệm | Vai trò |
|---|---|
| **Worktree** | Checkout được Orca quản lý (id dạng `repoId::path`), gồm metadata, terminals, browser tabs, UI state |
| **Terminal** | PTY được quản lý, có runtime-issued handle; agent chạy trong terminal |
| **Run** | Namespace bền + inbox của coordinator; KHÔNG schedule/place workers |
| **Task** | Work item có spec, dependencies, status (`pending→ready→dispatched→completed/failed/blocked`) |
| **Dispatch** | Một attempt của Task trên một terminal — authority cho lifecycle (`worker_done`, heartbeat) |
| **Delivery/Message** | Mail trong inbox Run, xử lý FIFO: `status`, `worker_done`, `escalation`, `question`, `heartbeat` |
| **Decision gate** | Câu hỏi do coordinator sở hữu, block Task cho tới khi resolve |

Authority luôn đến từ active Dispatch, không phải terminal title hay ID copy. Liveness có 3 verdict: `live` / `unverifiable` / `exited` — `unverifiable` là absence, không authorize stop/retry/release.

## Command matrix

249 commands, nhóm theo domain. Bảng dưới là bản đầy đủ theo `agent-context` schema:

| Nhóm | Số lệnh | Lệnh chính | Dùng khi |
|---|---|---|---|
| Startup/Diagnostics | 3 | `open`, `serve`, `status`, `diagnostics memory` | Khởi động runtime, headless server, readiness |
| Agent discovery/sessions | 2 | `agent-context`, `search` | Schema cho agents; full-text search phiên agent (cần bật trong Settings) |
| Accounts | 4 | `account add/list/select/rm` | Quản lý account OpenCode/Devin |
| Skills | 6 | `skills get/list/install/share/update/installed` | Guide version-matched theo binary; publish skill qua unlisted link |
| Hosts/Environments | 2+4 | `host list`, `environment add/list/show/rm` | Remote Orca runtime qua pairing code (`ORCA_PAIRING_CODE`, `ORCA_ENVIRONMENT`) |
| VM recipes | 1 | `vm recipe doctor` | Validate per-workspace environment recipe |
| Automations | 7 | `automations list/show/create/edit/remove/run/runs` | Scheduled prompt runs: `hourly/daily/weekdays/weekly`, cron 5-field, RRULE; `--repo` (worktree mới) hoặc `--workspace` (existing), `--reuse-session`, `--extra-agent-args` |
| Projects | 7 | `project list/setups/setup-*` | Project bền trên nhiều host; setup-existing-folder cho folder không phải git |
| Repos | 6 | `repo list/add/show/set/set-base-ref/search-refs` | Đăng ký git repo (`repo add` yêu cầu git hợp lệ) |
| Worktrees | 7 | `worktree list/show/current/create/set/rm/ps` | Tạo checkout; `--agent`, `--prompt`, `--setup`, `--base-branch`, `--issue/--pr/--linear-issue/--gitlab-issue/--gitlab-mr`, lineage (`--parent-worktree`/`--no-parent`) |
| Files | 3 | `file open/diff/open-changed` | Mở file/diff trong UI Orca |
| Terminals | 10 | `terminal list/show/read/send/wait/create/rename/split/switch/close` | Điều khiển PTY: cursor-read, `--wait-submit`, `--for exit/tui-idle`, durable `--retry-request` |
| **Orchestration** | 30 | `run-create/run-use/run-current/run-list/run-show`, `send/check/ask/reply/inbox`, `task-create/task-list/task-update`, `dispatch/dispatch-show`, `worker-start/show/read/stop/abandon/release/retain/list`, `gate-create/gate-resolve/gate-list`, `reset` | Supervised multi-agent coordination (chi tiết bên dưới) |
| Computer Use | 14 | `computer capabilities/permissions/list-apps/click/type-text/hotkey/...` | GUI control app native qua accessibility tree — chỉ khi CLI/filesystem/API không đạt |
| Linear | 27 | `linear ...` | Đọc/ghi Linear issues, workflow states, follow-up tickets |
| Emulators | 16 | `emulator list/attach/tap/type/gesture/button/rotate/exec/kill` | iOS Simulator + Android (adb) |
| Browser | ~60 | `tab`, `snapshot`, `goto`, `click`, `fill`, `eval`, `wait`, `screenshot`, `storage`, `clipboard`, `dialog`, `find`, `exec`... | Embedded browser per-worktree; snapshot-interact-re-snapshot; `@e*` refs vô hiệu sau navigation; `--page <browserPageId>` cho concurrent |
| Artifacts | 5 | `artifacts share/list/unshare/...` | Publish HTML/MD qua signed-in account — gate: human phải bật Settings → Artifacts |
| Misc | — | `cookie`, `intercept`, `capture`, `network`, `console`, `geolocation`, `viewport`, `open-url`, `claude-teams` | Browser/network phụ trợ |

## Cách sử dụng — patterns chính

### 1. Handoff đầy đủ (không supervise)

```bash
orca worktree create --name <task> --no-parent --agent codex --prompt "<brief>" --json
```

Xong khi: `worktree.id` + agent handle đã report và send receipt `accepted: true`. Không dùng `task-create`/`dispatch --inject`/`check --wait` cho handoff. Custom model/effort (vd `gpt-6-astra xhigh`): tạo worktree → `terminal create --command 'codex --model ... -c model_reasoning_effort="xhigh"'` → `terminal wait --for tui-idle` → `terminal send`. Chỉ send khi `wait.satisfied: true`.

### 2. Supervised orchestration loop (canonical)

```bash
orca status --json
orca orchestration run-create --objective "<mục tiêu>" --json
orca orchestration worker-start --spec "<task A>" --worktree current --agent codex --json
orca orchestration worker-start --spec "<task B>" --worktree new-child --name w2 --agent claude --json
orca orchestration check --wait --types "worker_done,escalation,question" --timeout-ms 900000 --json
```

`worker-start --spec` tạo Task + attempt trong 1 call. Với DAG phức tạp: `task-create --spec ... --deps <json_array>` trước, `task-list --ready --brief` làm external memory, rồi `worker-start --task <id>`.

Mỗi Delivery xử lý hết batch FIFO trước khi `--ack`:

```bash
orca orchestration reply --id <msg_id> --body "<answer>" --json
orca orchestration worker-release --dispatch <dispatch_id> --json
orca orchestration check --ack <delivery_id> --wait --types "..." --timeout-ms 900000 --json
```

### 3. Worker contract (bên worker được dispatch)

Preamble inject vào terminal là authoritative. Worker phải: `ask` cho blocking question (không mở TUI local), heartbeat đúng cadence, `check` mail mỗi checkpoint, và `worker_done` đúng 1 lần với `--task-id`, `--dispatch-id`, `--outcome succeeded|failed`, `--files-modified`, `--report-path`.

### 4. Remote/federated workers

```bash
orca orchestration worker-start --task <id> --on <environment> \
  --worktree new-top-level --repo <exact_remote_repo> --name r1 --agent codex --setup run --json
```

`--on` chỉ chọn execution server lúc start; mọi follow-up route bằng Dispatch ID (`send --to dispatch:<id>`, `worker-show/read/stop --dispatch <id>`). `worker-list` cần `--include-remote` cho remote workers — không có thì đọc `unverifiable`. Run + Tasks luôn authoritative trên server hiện tại.

### 5. Model/effort overrides

`worker-start --agent claude --model <id> --effort high` — áp dụng Claude, Codex, Muse, Cursor, Antigravity, OpenCode. `--effort` yêu cầu `--model`; không kết hợp `--terminal`; không áp dụng OpenCode new-worktree. Verify qua `launch.requested` vs `launch.effective` trong receipt.

## Routing rules — chọn đúng layer

| Tình huống | Dùng | KHÔNG dùng |
|---|---|---|
| Prompt một lần, đang theo dõi | `terminal send` | orchestration |
| Hand off ownership, không supervise | `worktree create --agent` / `terminal send` | `task-create`, `dispatch --inject`, `check --wait` |
| Supervise, DAG, tracking, ask/reply | `orchestration` (Run + Task + Dispatch) | `terminal send` |
| Custom argv/topology mà `worker-start` không express được | `dispatch --inject` (unsupervised) | — |
| Agent mới trong checkout hiện tại | `terminal create --worktree active --command "<agent>"` | `worktree create` (tạo checkout mới) |
| Embedded browser | `snapshot/goto/click/...` | Computer Use |
| GUI app native / Chrome ngoài | `computer ...` | browser commands |
| Plan phase-by-phase có giám sát | skill `orca-plan-coordinator` | hand-rolled loop |

## Recovery/safety floor

- `worker-start` non-zero: không relaunch — đọc `failedStage` + `residualResources`.
- Retry chỉ khi có proof `failed`/`stopped`: `worker-start --task <id> --retry-of <dispatch_id> --worktree <explicit>`; placement không kế thừa. Sau 3 lần fail liên tiếp, Task circuit-break → `failed`.
- `unverifiable`/timeout/idle: checkpoint, không phải failure — tiếp tục wait hoặc inspect (`worker-list --run <id>` + `projection.nextAction`, `worker-show`, `worker-read --source auto`).
- `worker-stop` chỉ đóng đúng terminal supervised đã proven; `worker-abandon` fence orchestration mà không đụng process/FS.
- Settled worker: đúng 1 trong 3 — reuse terminal (`worker-start --task <id> --terminal <handle>`), `worker-retain` (user yêu cầu), `worker-release` (archive output rồi đóng).
- Mutation mất response: `request-show --request <id>` rồi replay với `--retry-request <id>` — không rerun blind.
- `orchestration reset` là destructive; chỉ khi chủ đích bỏ state.

## Tích hợp

| Kênh | Cơ chế |
|---|---|
| Multi-runtime | `--agent` ids: `claude`, `codex`, `omp`, `pi`, `grok`, `gemini`, `cursor`, `opencode`, `antigravity`, `muse`, `codebuddy`, `droid` |
| Remote execution | `environment add` (pairing code `orca://pair?...`), `--on <env>` trên `worker-start`, `ORCA_PAIRING_CODE`/`ORCA_ENVIRONMENT` env vars; SSH/WSL qua `host list` |
| VCS/issues | `--issue`, `--pr`, `--linear-issue`, `--gitlab-issue`, `--gitlab-mr` (số hoặc URL đã validate host/project); `worktree set` update sau |
| Scheduling | `automations create` — provider + prompt + trigger; `--reuse-session` cho existing workspace |
| Per-workspace envs | `environmentRecipes` trong `orca.yaml` + `vm recipe doctor` — disposable runtime (cloud sandbox/VM/SSH/container) mỗi workspace |
| Sharing | `artifacts share` (HTML/MD, human-gated), `skills share` (unlisted link) |
| Session search | `orca search` — full-text trên agent sessions (human bật trong Settings → Agent Session History) |
| Message addressing | `dispatch:<id>`, `run:<id>`, groups `@all @idle @claude @codex @opencode @gemini @droid @grok @cursor @worktree:<id>` — lifecycle messages không target groups |
| Skills cho agent | `orca skills get <name> [--reference refs/x.md | --full]` — version-matched với binary, tránh drift |

## Lưu ý khi dùng trong môi trường này

- Repo có skill `orca-plan-coordinator` cho phase-plan qua Orca Runs; nó delegate sang `orchestration` skill + `ak-cook` workers, không tự dựng lệnh.
- Agent schema: `orca agent-context --json` (249 commands, đầy đủ flags/usage/examples) — tốt hơn `--help` cho automation.
- `terminal send` với agent prompt trả receipt stages `input_accepted → turn_started`; dùng `--wait-submit` khi cần proof submission; `terminal_handle_stale` → re-list handles, không dual-send.
- Browser: re-`snapshot` sau mọi navigation/click đổi DOM; refs tab-scoped. `browser_host_unavailable` = paired desktop offline; server-hosted pages chạy không cần desktop.

## Nguồn

- `orca --help` v1.4.224 (local), `orca agent-context --json` (schema v1, 249 commands)
- `orca skills get orca-cli` + references (`browser`, `automations`, `publishing`)
- `orca skills get orchestration` + references (`coordinator-loop`, `messaging-and-gates`, `placement-and-remote`, `recovery-and-cleanup`)
- https://www.onorca.dev/docs/cli/orchestration
- https://github.com/stablyai/orca
