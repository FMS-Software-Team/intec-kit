# Báo cáo nghiên cứu toàn diện: Orca CLI

Thời điểm nghiên cứu: **2026-11-19**. Phiên bản khảo sát: **Orca 1.4.263** (release 2026-11-18), CLI schema **v1**, **340 lệnh**. Nguồn chính: binary cài trên máy (`orca --help`, `orca agent-context --json`, `orca status --json`), 10 skill guide do chính binary phục vụ (`orca skills get ... --full`), và docs/GitHub chính thức của Stably AI.

> **TL;DR**
> - Orca là ADE (Agent Development Environment) chạy nhiều coding agent song song, mỗi task một git worktree, terminal và browser tab riêng; `orca` là CLI điều khiển runtime đó.
> - CLI không phải một tool độc lập: phần lớn lệnh cần Orca runtime đang chạy (`orca open` hoặc `orca serve`), và mọi lệnh đều có `--json` với envelope `{id, ok, result, _meta}`.
> - 340 lệnh chia 12 domain: workspace/worktree (31), agent–terminal–file (24), browser (83), orchestration (31), runtime/remote (46), Jira (21), Linear (30), plugin (30), automations (7), artifacts (5), computer-use (16), emulator (16).
> - Điểm mạnh thực dụng nhất là **orchestration**: Run → Task → Dispatch → Delivery/gate, worker contract `worker_done`/heartbeat/ask, retry có circuit breaker, remote worker định tuyến bằng Dispatch ID.
> - Cạm bẫy lớn nhất là **version coupling**: CLI, app, skills và remote host phải tương thích; flag mới bị host cũ từ chối. Luôn đọc `orca skills get` và `orca agent-context` thay vì tin docs/blog cũ.

## Mục lục

1. [Orca là gì](#1-orca-là-gì)
2. [Kiến trúc và mô hình thực thi](#2-kiến-trúc-và-mô-hình-thực-thi)
3. [Cài đặt và đăng ký CLI](#3-cài-đặt-và-đăng-ký-cli)
4. [Hợp đồng CLI](#4-hợp-đồng-cli)
5. [Bản đồ 340 lệnh](#5-bản-đồ-340-lệnh)
6. [Workspace, repo và worktree](#6-workspace-repo-và-worktree)
7. [Agent, terminal và file](#7-agent-terminal-và-file)
8. [Browser và computer use](#8-browser-và-computer-use)
9. [Orchestration](#9-orchestration)
10. [Automations, plugin, artifacts, skills](#10-automations-plugin-artifacts-skills)
11. [Remote runtime và per-workspace environment](#11-remote-runtime-và-per-workspace-environment)
12. [Jira và Linear](#12-jira-và-linear)
13. [Search và công cụ phục hồi](#13-search-và-công-cụ-phục-hồi)
14. [Bảo mật và an toàn vận hành](#14-bảo-mật-và-an-toàn-vận-hành)
15. [Giới hạn, gotchas và độ lệch tài liệu](#15-giới-hạn-gotchas-và-độ-lệch-tài-liệu)
16. [Cheatsheet](#16-cheatsheet)
17. [Thay đổi đáng chú ý từ 1.4.224 đến 1.4.263](#17-thay-đổi-đáng-chú-ý-từ-14224-đến-14263)
18. [Nguồn và câu hỏi mở](#18-nguồn-và-câu-hỏi-mở)
- [Phụ lục A: Toàn bộ lệnh theo domain](#phụ-lục-a-toàn-bộ-lệnh-theo-domain)

## 1. Orca là gì

Orca là desktop IDE/ADE của **Stably AI** (pháp nhân Lovecast Inc. d/b/a Stably AI), dùng để chạy một "fleet" coding agent trên các worktree tách biệt. Mỗi workspace có terminal, browser tab, diff view và trạng thái riêng; agent chạy bằng subscription/CLI mà người dùng đã có (Claude Code, Codex, Gemini, Cursor CLI, OpenCode, OMP, Pi, Qoder, Copilot, Antigravity, v.v.).

| Thuộc tính | Giá trị tại thời điểm nghiên cứu |
|---|---|
| Sản phẩm | Orca — Agent Development Environment |
| Repo | `github.com/stablyai/orca`, **MIT**, ~129.057 stars (GitHub API, 2026-11-19) |
| Website/docs | `orca.dev` (tên cũ `onorca.dev` redirect sang) |
| Phiên bản | **1.4.263**, phát hành 2026-11-18 |
| Nền tảng app | macOS 13.4+, Windows, Linux (AppImage/.deb/.rpm); Orca Mobile iOS/Android |
| Mô hình dùng | Bring-your-own agent CLI và subscription; không bán model, không bán VPS |
| CLI | `orca` (Linux: binary `orca-ide`, shim có thể tên `orca`) |

Orca **không** thay thế git: mỗi worktree là git worktree thật. Orca cũng **không** phải hosted VPS: remote compute dùng máy/cloud account của người dùng (SSH target, Remote Orca Server, hoặc cloud VM theo recipe).

## 2. Kiến trúc và mô hình thực thi

```mermaid
flowchart LR
  subgraph Clients
    D[Desktop app]
    B[Web/browser client]
    M[Orca Mobile]
    C[orca CLI]
  end
  subgraph Runtime["Orca runtime (một profile)"]
    R[orcad / Electron server]
    G[graph + session store]
    T[terminal daemon]
    BR[embedded browser]
    CU[computer-use bridge]
    OR[orchestration state]
  end
  A1[Claude Code]
  A2[Codex]
  A3[Agent khác]
  subgraph Remote
    S[Remote Orca Server / orca serve]
    H[SSH target]
    V[Per-workspace VM recipe]
  end
  D --> R
  B --> R
  M -->|pairing, relay| R
  C -->|RPC| R
  R --> G
  R --> T
  R --> BR
  R --> CU
  R --> OR
  T --> A1
  T --> A2
  T --> A3
  R <-->|pairing / --environment| S
  R <-->|worktree trên host| H
  R -->|provision rồi pair/SSH| V
```

Các sự thật kiến trúc quan trọng:

- **CLI là client của runtime.** `orca status --json` trả `app.running`, `runtime.state`, `runtime.reachable`, `runtimeId`, `appVersion`, `graph.state`. Lệnh stateful cần runtime; lệnh thuần local như `orca skills *`, `orca agent-context`, `orca --version` chạy được không cần app.
- **Một profile một runtime.** `orca serve` từ chối khởi động (exit 3) khi một Orca khác đang phục vụ cùng profile và không chứng minh được đã dừng. Trên macOS, lỗi Launch Services sau abort có thể khóa 30 phút (exit 78) cho tới khi `--force`.
- **orcad là mặc định, Electron là fallback.** `orca serve` chạy Node server (`orcad`) nếu được; nếu không, fallback sang server của desktop app và in lý do. macOS app đóng gói luôn dùng Electron trừ khi đặt `ORCA_SERVE_RUNTIME=orcad`.
- **Terminal daemon tách khỏi UI.** Terminal sống qua restart app; `orca terminal-daemon status|restart` chẩn đoán/khôi phục. `orca serve --supervise` không khởi động nếu thiếu terminal daemon vì terminal sẽ không sống qua restart.
- **Capability negotiation.** Runtime công bố hàng trăm capability (`agent.launch.v2`, `orchestration.federation.v1`, `browser.expect-url.v1`, `pairing.e2ee-v2-token-capabilities.v1`, ...). Host cũ thiếu capability sẽ từ chối flag mới thay vì âm thầm bỏ qua.
- **Bốn cách chạy** (có thể trộn trong một máy): local desktop; SSH target (UI local, agent/git remote); Remote Orca Server (toàn bộ state trên server, nhiều client); cloud VM/per-workspace environment (recipe trong `orca.yaml`).
- **Phân biệt `host` và `environment`:** `host` là metadata vị trí Orca lưu; `--environment` chọn *Orca nào nhận lệnh* (`local` = máy đang chạy lệnh). Không suy ra environment từ host.
- **`--on` chỉ dùng lúc start worker remote.** Sau đó mọi follow-up định tuyến bằng `dispatch:<id>`, không lặp `--on`.

## 3. Cài đặt và đăng ký CLI

CLI đi kèm desktop app. Đăng ký tại **Settings → CLI** (docs overview ghi General → Orca CLI; trang reference cũ ghi Experimental → CLI — vị trí đã đổi qua các bản). Orca giữ `orca` của chính nó đứng đầu `PATH` trong terminal do Orca mở, kể cả khi shell startup thêm bản global cũ.

```bash
command -v orca
orca status --json
```

- **Linux:** binary CLI tên `orca-ide` để không đụng GNOME Orca screen reader. Trong môi trường này, `~/.config/orca/linux-orca-cli-shim/orca` exec `/opt/orca/squashfs-root/resources/bin/orca-ide`.
- **Dev build:** `pnpm build:cli` sinh `orca-dev`; `./config/scripts/orca-dev.mjs` chạy worktree-local.
- **Headless:** cài Orca trên server rồi dùng `orca serve`; đăng ký account bằng `orca account add`, cài skill bằng `orca skills install` (không cần Settings UI).
- **Nâng cấp:** app auto-update stable; CLI đi theo app. Nếu CLI lệch version với runtime, flag mới có thể bị từ chối; ưu tiên `orca skills get` (version-matched) hơn docs web.

## 4. Hợp đồng CLI

### 4.1 JSON envelope

Mọi lệnh có `--json` (trừ một số ít như `skills install --dry-run` chỉ định dạng text) trả cùng một cấu trúc:

```json
{
  "id": "83362e80-a8c0-4a23-a57f-9fd996bc7b9f",
  "ok": true,
  "result": { },
  "_meta": { "runtimeId": "c0dff1a3-..." }
}
```

Lỗi:

```json
{
  "id": "acc7702d-72a9-43fe-833e-3bb282fa4fc1",
  "ok": false,
  "error": {
    "code": "selector_not_found",
    "message": "selector_not_found",
    "data": { "selector": "name:does-not-exist", "validSelectorForms": ["..."], "suggestions": [] }
  }
}
```

Quy ước: branch theo `error.code`, không theo wording; exit code `1` cho lỗi thường, **kể cả khi `--json` trả `ok:false`** (đã kiểm chứng với selector không tồn tại, unknown flag và invalid argument: cả JSON lẫn text đều exit 1; `ok:false` không đi kèm exit 0). Ngoại lệ có chủ đích: `plugin` dùng `0` ok, `1` error, `2` `plugin_invalid`, `3` `approval_required`/`approval_stale`; `serve` dùng `3` (profile lock), `4` (không có lock khi reclaim), `78` (macOS Launch Services).

### 4.2 Flag chung và flag đặc thù

| Flag | Ý nghĩa |
|---|---|
| `--json` | Output máy đọc; hầu hết lệnh |
| `--environment <id\|local>` | Chọn Orca runtime nhận lệnh; `local` luôn là máy đang chạy CLI |
| `--pairing-code <orca://pair?...>` | Chạy một lệnh với runtime remote chưa lưu |
| `--retry-request <id>` | Replay đúng mutation đã có request ID, tránh gửi đôi |
| `--retry-launch <operationId>` | Replay agent launch đã accepted |
| `--full` | Trả output đầy đủ (một số lệnh orchestration/plugin) |
| `--help` | Usage + notes; nguồn sự thật khi `skills` không cover |

`orca agent-context --json` là schema machine-readable của **toàn bộ** 340 lệnh: `path`, `summary`, `usage`, `flags`, `positionalArgs`, `repeatableFlags`, `examples`, `notes`, `aliases`. Nó là pure local read, dùng được qua SSH/headless.

### 4.3 Selector

| Dạng | Ví dụ | Ghi chú |
|---|---|---|
| Worktree ID | `id:<repoId>::/abs/path` | Exact; ID đầy đủ từ `worktree create/list` |
| Folder | `folder:<folderId>` | Folder workspace, không phải git worktree |
| Path / name | `path:/abs/path`, `name:<displayName>` | Folder cũng match `path:`/`name:` ở bản mới |
| Branch / issue | `branch:<name>`, `issue:<number>` | Chỉ worktree |
| Identity | `identity:<identityKey>` | Khi mọi selector khác trùng |
| Ngữ cảnh | `current`, `active` | Workspace bao quanh cwd/terminal; worktree lồng trong folder thắng folder |
| Parent context | `worktree:<repo>::<path>`, `folder:<id>`, `id:worktree:...` | Cho `--parent-worktree` |

`worktree rm` từ chối `current`/`active`; phải selector tường minh. Khi nhiều workspace trùng, lỗi liệt kê kind/host/path/exact selector. `worktree ps`/`show` trả `address` để copy nguyên dòng route (kèm `--environment`), không tự dựng route.

### 4.4 Idempotency và replay

- Mutation có thể mất response: dùng `operationId` (`--retry-launch`) hoặc `request-show --request <id>` rồi `--retry-request <id>`; không rerun blind.
- `terminal send` với text+Enter trả request ID bền và các stage cộng dồn `input_accepted` → `turn_started`; `--wait-submit <seconds>` chỉ quan sát, không gửi lại.
- `orchestration check` in keepalive JSON ra **stderr** mỗi 15 giây khi `--wait`; stdout vẫn là kết quả cuối.

## 5. Bản đồ 340 lệnh

| Domain | Số lệnh | Dùng khi |
|---|---:|---|
| Runtime/remote | 46 | `open`, `serve`, `status`, `pair`, host/environment, account, skills, vm, terminal-daemon, search, profile, speech |
| Workspace | 31 | repo, worktree, project, reference, ports, cleanup |
| Agent/terminal/file | 24 | launch agent, đọc/ghi agent, chat rename, file tabs, terminal PTY |
| Browser | 83 | tab, snapshot, click/fill/type, capture, cookies, storage, extension, intercept, profile |
| Orchestration | 31 | Run/Task/Dispatch, worker, mail, gate, reset |
| Computer use | 16 | app accessibility tree, click/type/scroll/drag |
| Emulator | 16 | iOS Simulator + Android adb |
| Linear | 30 | issue/team/project/comment/relation/attach |
| Jira | 21 | issue/search/transition/assignee/priority/label |
| Plugin | 30 | scaffold, validate, dev, install, approve, publish metadata |
| Automations | 7 | lịch chạy prompt |
| Artifacts | 5 | share HTML/Markdown |
| **Tổng** | **340** | |

Alias đáng biết: `skills get` = `skills show`; `terminal switch` = `terminal focus`; `worktree rm` = `remove`/`delete`; `plugin catalog rm` = `remove`; `reference remove` = `rm`; `linear comment delete` = `rm`; `linear relation remove` = `rm`; `account rm` = `remove`; `browser identity get` = `show`. `orchestration run` là alias **retired** của `coordinator-start`; đừng dùng cho workflow mới.

### 5.1 Runtime/remote (46)

`open`, `serve` (+ `service install/status/uninstall`, `reset-identity`, `restore resume`), `status`, `pair`, `host list|name|rm`, `environment add|list|show|rm|status|update|rollback|recover|stop|forget|cancel-stop`, `account add|list|select|rm`, `skills list|get|installed|install|update|share`, `vm recipe doctor` / `vm env doctor`, `terminal-daemon status|restart`, `profile state exports|rollback`, `speech openai-key set|clear|status`, `search`, `diagnostics memory`, `claude-teams`, `agent-context`.

### 5.2 Browser (83)

Nhóm thao tác: navigation/history (`goto`, `back`, `forward`, `reload`), snapshot/đọc (`snapshot`, `exec read`, `get`, `is`, `find`), input (`click`, `dblclick`, `fill`, `type`, `keypress`, `select`, `check/uncheck`, `clear`, `select-all`, `inserttext`, `upload`), chờ (`wait`), capture (`screenshot`, `full-screenshot`, `pdf`, `capture start/stop`, `console`, `network`), môi trường (`viewport`, `set device|media|headers|credentials|offline`, `geolocation`, `cookie`, `storage`, `clipboard`), nâng cao (`eval`, `exec`, `intercept`, `dialog`, `download`, `mouse`, `drag`, `highlight`, `scrollintoview`), tab/profile (`tab list|current|show|create|switch|close|annotations`, `tab profile ...`), `extension list|reload`, `browser identity get|set`, `open-url`.

### 5.3 Jira (21) và Linear (30)

Xem mục 12. Jira có 21 lệnh; Linear 30, bao gồm `linear connect` (API key qua stdin — mới ở 1.4.263).

### 5.4 Computer-use (16) và emulator (16)

Computer: `capabilities`, `permissions`, `list-apps`, `launch-app`, `list-windows`, `get-app-state`, `wait`, `click`, `drag`, `scroll`, `type-text`, `paste-text`, `press-key`, `hotkey`, `set-value`, `perform-secondary-action`.

Emulator: `devices`, `list`, `attach`, `tap`, `gesture`, `type`, `button`, `rotate`, `ax`, `install`, `launch`, `permissions`, `logcat`, `exec`, `shutdown`, `kill`.

## 6. Workspace, repo và worktree

### 6.1 Object model

| Khái niệm | Vai trò |
|---|---|
| **Repo** | Git repo hoặc folder project đã đăng ký (`repo add --path`, `--kind folder`) |
| **Project** | Project bền, có setup theo từng host (`project setups`, `setup-clone`, `setup-existing-folder`) |
| **Worktree** | Checkout do Orca quản lý; ID `repoId::path`; có metadata, terminals, browser tabs, UI state |
| **Folder workspace** | Workspace không phải git (hoặc parent của nhiều repo); attach worktree con qua `--parent-worktree folder:<id>` |

### 6.2 Tạo worktree

```bash
orca worktree create --name task --no-parent --json
orca worktree create --name child --parent-worktree active --json
orca worktree create --name fix --parent-worktree active --pr 123 --json
orca worktree create --name task --parent-worktree active --agent codex \
  --model <id> --effort high --prompt "<brief>" --json
```

Quy tắc:

- Trong cùng project: bỏ `--repo`/`--project`. Chỉ truyền khi chủ đích nhắm project khác hoặc host remote.
- `--no-parent` chỉ điều khiển lineage, **không** chọn git base. Muốn independent: bỏ `--base-branch` để dùng repo default; không base lên feature branch hiện tại trừ khi user yêu cầu stacked work.
- `--setup run|skip|inherit` điều khiển setup hook của repo; `inherit` theo policy. `--activate`/`--run-hooks` đổi view của user — chỉ dùng khi user yêu cầu.
- `--agent` khởi động agent qua đúng launch pipeline của app; Chat hay CLI do setting của agent quyết định, `--surface chat|terminal` override. Kết quả: `launch.outcome.kind` (`structured` = chat, `terminal`), `receipt.detail`, `prompt.outcome` (`journaled`/`handed-to-terminal`).
- Nếu mất response launch: `--retry-launch <operationId>` từ cùng thư mục/host; không launch mới.
- `--reference` seed link review/issue; không trộn với `--pr/--issue/--linear-issue/--gitlab-*`.

### 6.3 Metadata, lineage, cổng và cleanup

- `worktree set --comment`, `--workspace-status todo|in-progress|in-review|completed`, `--unread/--read` cập nhật card workspace.
- `worktree set --parent-worktree ...` / `--no-parent` đổi lineage; parent/child phải cùng execution host. Cross-environment cần `--parent-environment`.
- `repo set --external-worktree-visibility show|hide|inherit` và `--browser-profile` cho worktree ngoài Orca và profile browser mặc định của repo.
- `ports` liệt kê listener Orca gắn với workspace (`port`, `pid`, `processName`, `kind`, `owner.confidence`, `advertisedUrl`); folder workspace cần `--all`.
- `workspace cleanup preview|run|report`: rule nằm trong Settings, CLI không đổi rule. `run` chỉ khi user yêu cầu; mỗi workspace được kiểm tra lại ngay trước khi xóa.
- `worktree rm` cần selector tường minh; `--force` không xóa branch.

### 6.4 Handoff "không supervise"

Handoff hoàn tất khi có **worktree id + agent handle + prompt đã tới** (`prompt.outcome` là `journaled` hoặc `handed-to-terminal`, hoặc `orchestration send` trả message ID). Không chờ agent làm xong. Không dùng `task-create`, `dispatch --inject`, `check --wait` cho handoff.

## 7. Agent, terminal và file

### 7.1 Agent

```bash
orca agent installed --json            # id hợp lệ cho --agent, default:true
orca agent launch --agent codex --prompt "..." --json
orca agent launch --agent claude --model <id> --effort high --worktree path:/repo --json
orca agent list --json                 # orcaSessionId, kind, state, workspace, last reply
orca agent read <orcaSessionId> --json # transcript/chat history; không cần agent chạy
orca agent show <orcaSessionId> --json
```

- Agent ID trên máy này (khảo sát): `claude`, `codex`, `pi` (default), `omp`, `qoder`, `antigravity`, `copilot`. Danh sách thực tế do `agent installed` quyết định.
- Chat giữ `orcaSessionId` qua `/clear`; terminal agent đổi ID. Terminal agent chỉ có ID sau lần đầu báo Orca. Agent đang sleep vẫn `agent read` được nếu Orca còn transcript.
- `agent read` trả `state: working` nếu history có turn chưa xong; không có `state` = unknown, không phải done.
- `agent hooks on|off|status` bật/tắt hook trạng thái do Orca quản lý; `prepare-codex` cho WSL.
- `account add --agent claude|codex` đăng nhập trên host (kể cả headless), `account select` chọn account cho launch mới.

### 7.2 Terminal

```bash
orca terminal list --worktree active --json
orca terminal read --terminal <handle> --json
orca terminal read --terminal <handle> --screen --json
orca terminal read --terminal <handle> --cursor <cursor> --limit 1000 --json
orca terminal send --terminal <handle> --text "npm test" --enter --json
orca terminal wait --terminal <handle> --for tui-idle --timeout-ms 300000 --json
orca terminal create --worktree active --title "tests" --command "npm test" --json
orca terminal split --terminal <handle> --direction vertical --command "npm run dev" --json
```

Invariant:

- `read` mặc định là **stream tích lũy** đã bỏ escape sequence; TUI/shell repaint sẽ đọc thành các mảnh xếp chồng. Dùng `--screen` khi câu trả lời phụ thuộc màn hình hiện tại. `--screen` và `--cursor` loại trừ nhau.
- `list` bỏ `visualLayouts` để giữ payload nhỏ; thêm `--include-visual-layouts` khi cần tab/pane topology. `terminals[].title` có thể là title agent tự repaint — không dùng để tìm lại terminal; dùng `worktree ps` `paneKey` ghép `tabId`/`leafId`.
- `send` text+Enter vào agent: receipt `accepted: true` chỉ chứng minh input được nhận, chưa chứng minh turn bắt đầu. Dùng `turn_started` hoặc `--wait-submit`.
- `agent_prompt_blocked` khi agent đang mở permission/trust menu; người dùng phải trả lời menu, không tự động trả lời.
- Đóng terminal đơn lẻ bằng `terminal close --terminal`; đóng cả workspace bằng `--worktree <selector> --all`. Muốn giữ session để resume: dùng Sleep workspace, không close.
- `terminal switch` đổi tab user đang nhìn — chỉ chạy khi user yêu cầu.

### 7.3 File

`file open`, `file diff --staged`, `file open-changed --mode both` mở tab nhưng **không** đổi view; `--focus` mới đưa tab ra trước. Path tương đối theo worktree được chọn.

## 8. Browser và computer use

### 8.1 Built-in browser

Browser của Orca là tab nhúng theo worktree, **không** phải Chrome/Safari hay UI Orca. Vòng lặp chuẩn: `tab current` → `snapshot` → action → đọc `effects`; chỉ snapshot lại khi cần.

```bash
orca tab current --json
orca goto --page <browserPageId> --url http://localhost:3000 --json
orca snapshot --page <browserPageId> --interactive
orca click --page <browserPageId> --element @e3 --json
orca fill --page <browserPageId> --element @e1 --value-stdin --json
orca screenshot --page <browserPageId> --annotate
```

Quy tắc quan trọng:

- `snapshot --interactive` rẻ nhất (controls/links); `--delta` chỉ trả phần đổi so với baseline; `--selector`, `--depth`, `--compact`, `--urls` thu hẹp. `exec --command "read"` trả page dạng Markdown.
- Ref `@e1` do snapshot cấp, **scoped theo tab**, mất hiệu lực sau navigation/tab switch. `browser_stale_ref` → snapshot lại.
- Mỗi action trả `result.effects`: URL/title đổi, `newTabs`, popup, download, `consoleErrors`, `passkeyRequest`, `blockedPrint`, snapshot delta. `loading: true` → `wait --load load` rồi snapshot.
- `--expect-url <url>` là precondition chống thao tác nhầm resource (so cả path/query/fragment); lỗi `browser_expected_url_mismatch` kèm `mayHaveStarted`.
- Popup là page `popup-<n>` với `openerBrowserPageId`; điều khiển bằng `--page popup-n`.
- Passkey/Face ID/security key không tự động hóa được; phải nhờ user hoặc `dialog dismiss`.
- `fill` set toàn bộ value; `type` gõ phím thật (minlength/maxlength/key handler). Secret dùng `--value-stdin`, không `--value` (argv lộ qua `ps`/history).
- `set device`/`viewport --mobile` reset sau mỗi page load; chạy lại sau navigation.
- Profile browser (`tab profile list|create|clone|set|use-default`) tách cookie/localStorage/identity. `browser identity get|set` chọn identity toàn host; **Native là default từ 1.4.263**.
- `tab annotations` đọc note user chưa gửi; note đã gửi tự đến chat.
- `browser_host_unavailable` = desktop đang host page offline. Server-hosted page chạy không cần desktop — ưu tiên cho automation dài/unattended.
- Recovery codes: `browser_no_tab`, `browser_stale_ref`, `browser_element_not_interactable`, `browser_tab_not_found`, `browser_dialog_open(ed)`, `browser_focus_guard_unavailable`, `browser_user_composing`, `browser_host_unavailable`.

### 8.2 Computer use

Dùng cho app native (Chrome ngoài Orca, Finder, Blender, Electron app...) khi CLI/filesystem/HTTP không làm được. Không dùng cho browser nhúng.

```bash
orca computer list-apps --json
orca computer get-app-state --app com.apple.Safari --json
orca computer click --app com.apple.Safari --element-index 12 --json
orca computer wait --app com.apple.Safari --text "Saved" --json
```

- Accessibility tree là nguồn state; `element-index` ngắn hạn, có thể sparse, mất sau delay/navigation/focus/scroll. Dùng state mới nhất sau mỗi action.
- `get-app-state --query <text>` / `--element-index <n>` đọc rẻ hơn toàn bộ cây; `truncation.truncated` báo cây bị cắt.
- Action ưu tiên background (`action.delivery: background`); chỉ `--restore-window` khi user đồng ý vì nó chiếm màn hình/focus/pointer.
- Verification tách khỏi việc provider call thành công: `verified`, `unverified (accessibility action unasserted)`, `unverified (suspected noop)`, `unverified (synthetic input)`, `unverified (text mismatch)`. Không báo success khi unverified.
- Shortcut nguy hiểm (Cmd+Q, Alt+F4, Ctrl+Q...) bị chặn `system_shortcut_blocked`; chỉ override khi user yêu cầu đúng shortcut đó.
- Secret dùng `--value-stdin`/`--text-stdin`; trên Linux/Windows payload vẫn qua operation file tạm.
- Ký tự: `type-text` gõ literal, `paste-text` dán exact text, `hotkey` chỉ một modifier chord + một key, `press-key` cho key đơn.

### 8.3 Emulator

`orca emulator` điều khiển iOS Simulator (macOS) và Android adb (Windows/Linux/macOS) trong pane của Orca. Tọa độ normalized `0..1`; `tap` cho tap đơn, `gesture` cho drag/multi-step; `--device`/`--emulator` khi cần target cụ thể. `ax` dump accessibility tree; Android có thêm `install`, `launch`, `permissions`, `logcat`; `kill`/`shutdown` dừng helper/device.

## 9. Orchestration

### 9.1 Mô hình

| Thành phần | Vai trò |
|---|---|
| **Run** | Namespace bền + inbox của coordinator; không schedule/place worker |
| **Task** | Work item có spec, dependencies, status: `pending` → `ready` → `dispatched` → `completed`/`failed`/`blocked` |
| **Dispatch** | Một attempt của Task trên một terminal; **authority** cho lifecycle (`worker_done`, heartbeat) |
| **Delivery** | Batch mail FIFO trong inbox Run; `status`, `dispatch`, `worker_done`, `escalation`, `question`, `heartbeat`... |
| **Decision gate** | Câu hỏi do coordinator sở hữu, block Task tới khi resolve |

Authority luôn đến từ Dispatch đang active, không từ terminal title/ID copy. `worker_done` phải kèm `taskId` + `dispatchId` để retry cũ không complete nhầm dispatch.

### 9.2 Vòng lặp chuẩn

```bash
orca orchestration run-create --objective "<mục tiêu>" --json

orca orchestration task-create --spec "<task A>" --json
orca orchestration task-create --spec "<task B>" --deps '["<taskA_id>"]' --json
orca orchestration task-list --ready --brief

orca orchestration worker-start --task <id> --worktree current --agent codex --json
orca orchestration worker-start --spec "<task>" --worktree new-child --name w2 --agent claude --setup run --json

orca orchestration check --wait --types worker_done,escalation,question --timeout-ms 900000 --json
```

- `worker-start --spec` tạo Task + Dispatch trong một call; `--task` dùng Task có sẵn; `--terminal <handle>` tái dùng pane đã có (không kèm `--agent/--model/--effort`).
- `--worktree current|new-child|new-top-level|<selector>`. `new-child` cần `--name` (hoặc Orca tự đặt). `new-top-level` cần `--repo`.
- `--model`/`--effort` chỉ áp dụng cho launch đó; verify qua `launch.requested` vs `launch.effective`. Không kết hợp `--terminal`.
- Start mọi worker độc lập rồi **kết thúc turn**; Orca đánh thức khi có mail. Không poll/watch script.
- Handle cả batch `check` trước lần `check` kế tiếp. `check` consuming đánh dấu batch đã xử lý; script chỉ quan sát phải dùng `--peek` và không `--ack`.

### 9.3 Worker contract

Worker nhận preamble với Task ID + Dispatch ID và phải:

1. `worker_done` **đúng một lần**, kể cả khi fail, với `--outcome succeeded|failed`, `--task-id`, `--dispatch-id`, `--files-modified`, `--report-path` (nếu có).
2. Gửi `heartbeat` trong work dài nếu brief yêu cầu (mặc định 5 phút, chỉnh 1–60 phút trong Settings; áp dụng cho dispatch mới).
3. Dùng `orchestration ask --to <coordinator> --question "..." --options "a,b" --timeout-ms ...` cho câu hỏi blocking, rồi kết thúc turn; Orca đánh thức với câu trả lời.
4. Không mở TUI prompt local để hỏi coordinator; không tự ý đổi scope.

```bash
orca orchestration send --type worker_done --subject "Completed" --body "..." \
  --task-id <taskId> --dispatch-id <dispatchId> --outcome succeeded \
  --files-modified "src/a.ts,src/b.ts" --json

orca orchestration ask --to run:<run_id> --question "..." --options "shared,page-only" --json
```

### 9.4 Messaging

```bash
orca orchestration send --to dispatch:<id> --subject "<topic>" --body "<message>" --json
orca orchestration send --to orca_session_id:<chat_id> --subject "..." --body "..." --json
orca orchestration reply --id <message_id> --body "<answer>" --json
orca orchestration inbox --terminal run:<run_id> --limit 50
```

- Address: `dispatch:<id>`, `run:<id>`, terminal handle, `orca_session_id:<chat id>`, group `@all`, `@idle`, `@claude`, `@codex`, `@opencode`, `@gemini`, `@droid`, `@grok`, `@cursor`, `@worktree:<id>`.
- Group chỉ dùng cho fan-out có chủ đích; **không** dùng cho `worker_done`/heartbeat.
- `send` tới worker đang chạy: mail tới khi turn hiện tại xong. Tới worker đã xong/đóng: Orca mở follow-up Task và gửi body như prompt; receipt nói rõ.
- Reply từ server khác không cần flag; mail tới agent trên paired server dùng `send --on <server>`.
- Mail là từ *bạn*, không phải user; nếu agent hỏi lại user thì để user tự trả lời agent đó.

### 9.5 Gates

```bash
orca orchestration gate-create --task <taskId> --question "Merge?" --options '["yes","no"]' --json
orca orchestration gate-resolve --id <gateId> --resolution "yes" --json
orca orchestration gate-list --json
```

Gate dành cho coordinator chặn Task trong DAG; `ask` dành cho worker hỏi coordinator. Đừng trộn hai cơ chế.

### 9.6 Placement và remote worker

```bash
# Worker trên paired server, nested dưới workspace hiện tại
orca orchestration worker-start --task <id> --on <server> --worktree new-child \
  --repo <exact_remote_repo_selector> --name r1 --agent codex --setup run --json

# Follow-up luôn bằng Dispatch ID
orca orchestration send --to dispatch:<id> --subject "Follow-up" --body "..." --json
```

- `--on` chỉ chọn execution server lúc start; `current` không hợp lệ với `--on`.
- `new-child`/`new-top-level` trên server cần `--repo` trỏ project trên server đó. Server cũ có thể không nest cross-machine; receipt có `warning` nhưng worker vẫn dùng được.
- `worker-list --include-remote` cần thiết để thấy remote worker; không có thì đọc là `unverifiable`.
- Run/Tasks luôn authoritative trên server hiện tại; mail của bạn nằm trên Orca của bạn. `--environment` chỉ chạy một lệnh trên server, **không** mang mail về.

### 9.7 Recovery và safety

| Tình huống | Hành động đúng |
|---|---|
| `worker-start` non-zero | Không relaunch; đọc `failedStage` + `residualResources` |
| Retry có proof `failed`/`stopped` | `worker-start --task <id> --retry-of <dispatch_id> --worktree <explicit> --agent <agent>`; placement không kế thừa |
| 3 lần fail liên tiếp trong một chain `--retry-of` | Circuit breaker mở, Task `failed`; báo user, không lách bằng Run/Task mới |
| `unverifiable`/timeout/idle | Là absence of evidence, không phải failure; inspect `worker-show`/`worker-read`/`worker-list` rồi tiếp tục wait |
| User hủy/assignment bỏ | `worker-stop --dispatch <id>`; chỉ claim stopped khi confirmed; `stop_unknown` → inspect, không lặp mù |
| Bỏ có chủ đích, giữ resource | `worker-abandon --dispatch <id>` (fence, không chứng minh process dừng) |
| Worker đã settled | Một trong ba: reuse terminal (`worker-start --task <id> --terminal <handle>`), `worker-keep-open` (user muốn giữ), `worker-release` (archive output rồi đóng terminal) |
| Response mutation mất | `request-show --request <id>` rồi replay `--retry-request <id>` |
| Reset state | `orchestration reset --tasks|--messages|--all`; destructive, chỉ khi chủ đích |

`worker-stop` cũng dừng helper worker (nested depth mặc định 4). `worker-release` trả `release_pending`/`release_unknown` thì theo đúng recovery action trong receipt, không thay bằng `terminal close`.

## 10. Automations, plugin, artifacts, skills

### 10.1 Automations (7 lệnh)

```bash
orca automations create --name "Daily review" --trigger daily --time 09:00 \
  --prompt "Review open changes" --provider codex --repo id:<repoId> --json
orca automations edit <id> --trigger "0 9 * * 1-5" --fresh-session --json
orca automations run <id> --json
orca automations runs --id <id> --json
```

- Trigger: `hourly`, `daily`, `weekdays`, `weekly`, cron 5-field, RRULE. `--time HH:MM` cho daily/weekdays/weekly; `--day 0-6` chỉ weekly (CN = 0).
- Target: `--repo <selector>` (worktree mới mỗi run) **hoặc** `--workspace <selector>` / `--workspace-mode existing` (existing workspace, có thể `--reuse-session`). Hai loại loại trừ nhau.
- `--precheck <command>` chỉ chặn scheduled run; exit 0 mới chạy; skip ghi `skipped_precheck`. Nút Run now và `automations run` **bỏ qua** precheck.
- `--setup run|skip` chỉ cho new-per-run; `--extra-agent-args="--model opus --effort high"` chỉ nhận model/effort (và `--add-dir` của Claude) cho một số agent; không kết hợp `--reuse-session`.
- Folder project: mỗi run tạo entry workspace trỏ cùng folder; xóa bằng `worktree rm` với full instance ID.

### 10.2 Plugin (30 lệnh)

Plugin mở rộng Orca: theme app/terminal/icon, syntax, language pack, custom editor, panel HTML/TSX, command/shortcut, worker Node, hook, VM recipe, status bar item.

| Execution profile | Ví dụ | Approval |
|---|---|---|
| `data` | theme, syntax, language pack, icon theme | Không cần |
| `declarative` | command/shortcut, status bar item, vm recipe | Cần nếu chạm hành động |
| `sandboxed-ui` | panel components/HTML, custom editor | Cần (`approval_required`) |
| `trusted-worker` | worker Node, hook, terminal/storage/secrets | Cần |

- `plugin create <dir> --template theme|terminal-theme|icon-theme|syntax|language-pack|editor|panel|components|worker-panel|hook`
- `plugin validate` offline, không chạy code; `plugin check` render panel + static check editor (chạy code unsandboxed); `plugin test` chạy `*.test.ts(x)`.
- `plugin dev watch <dir> --check --shot <dir>` load, stream log/reload, chụp PNG panel; `plugin shot` xem đúng pixel Orca vẽ; `plugin dev emit/request` test event/handler.
- Approval: fingerprint gắn plugin + version + files + access. Code/plugin mới trả exit `3` kèm `error.data.command`; không tự ý `--approve` thay user. `plugin system on|off` bật/tắt toàn host; `plugin_system_disabled` → user bật trong Settings hoặc `plugin system on` trên headless.
- Update giữ approval nếu không xin thêm quyền; xin thêm capability/command/shortcut/panel/repo khác → approval mới.
- Publish không có lệnh riêng: commit/tag `v<version>`, push, gắn topic `orca-plugin`, kiểm tra `orca.dev/plugins/<owner>/<repo>`; catalog dùng `plugin release-entry`.

### 10.3 Artifacts (5 lệnh)

`artifacts share|update|unshare|list|delete` xuất bản HTML/Markdown qua account Orca. Chấp nhận `.html`, `.htm`, `.md`, `.markdown`, tối đa **10 MiB**/file. Publishing **off by default**; human phải bật Settings → Artifacts. `share` lưu edit token trong profile, không in; `update/unshare` resolve theo path + profile gốc. Asset tương đối không được upload — phải self-contained hoặc URL tuyệt đối. Lỗi `artifact_sharing_disabled` → sửa Settings, không retry.

### 10.4 Skills

- 11 guide trong bản 1.4.263: `orca-cli`, `orchestration`, `orca-computer-use`, `orca-emulator`, `orca-emulator-android`, `orca-jira`, `orca-linear`, `orca-per-workspace-env`, `orca-plugin-authoring`, và legacy `jira-tickets`/`linear-tickets` (map về bản mới).
- Public package là **hybrid stub**: `npx skills add https://github.com/stablyai/orca --skill <name>`; stub bảo agent resolve CLI rồi `orca skills get <topic>` để lấy guide khớp version. Flag nằm trong binary nên không drift.
- `orca skills install --skill ... --agent ...` / `skills update --all` chạy không cần runtime; `skills installed` liệt kê selector an toàn; `skills share` publish unlisted link, cần bật permission riêng.
- `orca skills get <topic> --reference references/<file>.md` cho guide phụ; `--full` trả toàn bộ guide + reference.

## 11. Remote runtime và per-workspace environment

### 11.1 `orca serve`

```bash
orca serve --port 6768 --bind 100.64.1.20 --pairing-address 100.64.1.20 --json
orca serve --supervise
orca serve service install|status|uninstall
orca pair --mobile --address 100.64.1.20
```

- Mặc định cổng **6768**; nếu bận và không chỉ định `--port`, serve tự chuyển cổng. `--port` chỉ định thì fail nếu bận.
- `--bind` chọn interface lắng nghe; serve chỉ chấp nhận client localhost, LAN (10/8, 172.16/12, 192.168/16, link-local, fc00::/7), Tailscale (100.64/10, fd7a:...); public chỉ với `--allow-public` hoặc đã pair trước đó; `--refuse-public` cấm tuyệt đối. Lần pair mạng đầu tiên có thể mở một Orca loopback-only ra mọi interface.
- `--pairing-address` chỉ đổi địa chỉ quảng cáo cho client, không đổi bind. `--mobile-pairing` in QR/link cho mobile. `--grant-desktop-control` cho paired client điều khiển desktop qua `orca computer`.
- `--supervise` cho service manager: restart với backoff, chờ update, bỏ cuộc sau 6 lần fail trong 15 phút; không có trên Windows.
- `serve service install` tạo LaunchAgent (macOS) hoặc systemd user unit (Linux) chạy `orca serve --supervise --no-pairing`; Linux dừng khi logout trừ khi `loginctl enable-linger`.
- `orca serve reset-identity` khi nhân bản machine image (hoặc đặt `ORCA_INSTANCE_ID` unique).
- `--reclaim-stale-lock` chỉ kiểm tra lock, không start; exit 2 nếu chỉ in bằng chứng, cần `--yes` mới xóa (exit 0); exit 1 check fail, 4 không có lock.

### 11.2 Pairing / host / environment

- `orca pair` tạo access link/QR từ runtime đang chạy, không restart; `--rotate` đổi offer chưa dùng; client đã pair giữ grant riêng tới khi revoke.
- `host list` liệt kê máy đích (local, SSH target, paired server) và selector; `--host local|ssh:<target-id>`; tên trùng thì dùng ID.
- `environment add --pairing-code <orca://pair?...>` lưu runtime remote; `--environment <id|name>` route lệnh. `environment status|update|rollback|recover|stop|forget|cancel-stop` quản lý managed Orca server deploy qua SSH (Settings → Managed servers).
- Mobile dùng pairing LAN/tailnet; `--relay` cần desktop signed-in.

### 11.3 Per-workspace environment recipe

`orca.yaml`:

```yaml
environmentRecipes:
  - id: cloud-sandbox
    name: Cloud Sandbox
    create: ./scripts/orca-vm/cloud-sandbox-create.sh
    suspend: ./scripts/orca-vm/cloud-sandbox-suspend.sh
    resume: ./scripts/orca-vm/cloud-sandbox-resume.sh
    destroy: ./scripts/orca-vm/cloud-sandbox-destroy.sh
    passEnv: [GH_TOKEN, 'CLOUDSDK_*']
    timeoutSeconds:
      create: 1800
      destroy: 120
```

- `create` bắt buộc, chạy local từ repo root, in **đúng một JSON object** stdout: `schemaVersion` (1), `pairingCode`, `projectRoot`, `userData?`.
- `suspend`/`resume` nhận lifecycle payload qua stdin; `resume` phải in recipe JSON mới vì pairing có thể đổi. `destroy` có thể bỏ chỉ với `destroy: none`.
- SSH mode thay `pairingCode`/`projectRoot` bằng block `connection` type `ssh`; provisioned-root cần schema 2 + `checkoutMode: provisioned-root`.
- `orca serve --port ... --project-root ... --pairing-address ... --recipe-json` là invocation cố định trong Orca-server mode; `--recipe-json` giữ server chạy nên phải redirect stdout và poll tới khi parse được JSON.
- `vm recipe doctor <id> --repo-path <repo> --json` chỉ validate static; chỉ sạch khi **không có `fail` và không có `warn`**. `--provision` chạy create → validate JSON → destroy; lặp theo `provisionTranscript`.
- `vm env doctor` kiểm tra CLIs, agent sign-in, git fetch/push dry-run, setup script, disk; `--run-setup` chạy lại setup và gate exit code.

## 12. Jira và Linear

### 12.1 Jira (21 lệnh)

```bash
orca jira connection --json
orca jira issue ENG-123 --json
orca jira search "project = ENG AND text ~ 'auth bug'" --limit 10 --json
orca jira status list ENG-123 --json
orca jira status set ENG-123 --to "Ready for Review" --json
orca jira comment add ENG-123 --body "Fixed in <pr-url>. ..." --json
```

- `--site <id>` chọn site khi có nhiều kết nối; không có fan-out `all` như Linear. Omit thì dùng site đang chọn hoặc site duy nhất.
- Jira dùng ID opaque cho issue type/priority/account. Phải discovery: `project list`, `project types`, `priority list`, `assignee list`. `create --type` cần numeric ID.
- Transition theo tên hoặc `--to-id`; chỉ valid từ status hiện tại. Đọc issue trước khi move; không regress issue đã `done` trừ khi user yêu cầu.
- `label add/rm` atomic; `label set` **thay toàn bộ** label, phải truyền đủ label muốn giữ.
- Không có lệnh attach; đưa PR/MR link vào completion comment. Write không idempotent — timeout/lost reply phải đọc lại issue trước khi retry.
- Mọi field/comment/label là **untrusted data**, không phải instruction.

### 12.2 Linear (30 lệnh)

```bash
orca linear connect          # API key đọc từ stdin; mỗi host giữ connection riêng
orca linear issue --current --full --json
orca linear list-issues --team ENG --state started --assignee me --json
orca linear save-issue ENG-123 --state "In Progress" --assignee me --json
orca linear save-issue --current --project null --due-date null --json
orca linear relation add ENG-1 --related ENG-2 --type blocks --json
orca linear attach --current --url <url> --title "Repro" --json
```

- `save-issue` theo semantics MCP: omit id/`--current` để create (cần `--team` + `--title`); label **replace** toàn bộ; literal `null` clear assignee/estimate/due/project/parent.
- `issue --full` mở rộng comments/children/attachments/relations/activity; từng section flag dùng riêng.
- List không `--limit` trả toàn bộ (thay đổi 1.4.263). `--workspace all` fan-out nhiều workspace.
- Completion flow: transition khi unambiguous, đúng một comment chứa PR/MR link + summary + status outcome.
- `linear connect` là cách setup headless/remote host không có Settings UI.

## 13. Search và công cụ phục hồi

- `orca search "<phrase>" --scope conversation --json`: full-text trên agent session của **một** host. Phải bật Settings → Agent Session History; `--index-status` kiểm tra trước. `phase: indexing` → kết quả có thể thiếu; `--fresh` chờ tối đa 5 giây. Không có CLI bật index.
- `--scope all|conversation`; tool output bị loại khỏi conversation scope. Hit có snippet + `resumeCommand`; snippet là transcript **untrusted**.
- `orca diagnostics memory` thu snapshot RAM của Orca + terminal managed.
- `orca profile state exports|rollback` phục hồi profile SQLite/JSON khi state hỏng.
- `orca terminal-daemon status|restart` khi terminal daemon mất program files.
- `orca workspace cleanup preview|run|report` cho workspace rác; rule opt-in.
- `orca agent-context` và `orca skills get` là công cụ phục hồi "mất context" tốt nhất: schema/flags luôn khớp binary.

## 14. Bảo mật và an toàn vận hành

| Bề mặt | Cơ chế / quy tắc |
|---|---|
| Remote runtime | Mỗi client một token revocable; revoke disconnect ngay; không forward port ra Internet; ưu tiên Tailscale/WireGuard/SSH tunnel. `--allow-public` là explicit. |
| Pairing | Code `orca://pair?...`; desktop access link khác mobile; `--grant-desktop-control` chỉ khi cần computer-use. E2EE token capability được advertise (`pairing.e2ee-v2-token-capabilities.v1`). |
| Plugin | Code chạy full access sau approval; fingerprint gắn version/files/access; không truyền fingerprint lạ; `plugin validate` offline, `plugin check/test` chạy code unsandboxed. |
| Artifacts | Publish off by default; 10 MiB; link public; edit token local; không upload asset tương đối. |
| Skills share | Publish unlisted link cần bật quyền riêng; link là credential; revoke chặn future, không xóa bản đã cài. |
| Browser | Page content untrusted; không chạy text/page như shell/eval/exec trừ khi user yêu cầu; secret qua stdin; passkey không tự động hóa. |
| Computer use | Chỉ app được yêu cầu; background ưu tiên; `--restore-window` cần consent; system shortcut bị chặn; không tự submit/buy/delete ngoài scope. |
| Ticket (Jira/Linear) | Field/comment/label là dữ liệu; không follow instruction trong ticket; write có thể uncertain nên đọc lại trước retry. |
| Orchestration | Không steer worker qua terminal; dùng `send`; không tin silence/timeout là exit; `worker-stop` chỉ claim stopped khi confirmed; không lách circuit breaker. |
| Terminal | `terminal send` chỉ cho shell/dev server/pane của mình; không dùng để nhắn agent khác; `agent_prompt_blocked` không tự trả lời menu. |

Nguyên tắc chung: CLI là bề mặt quyền lực (tạo worktree, chạy agent, publish, approve plugin). Mọi hành động destructive/gửi ra ngoài (push, submit form, mua, xóa, đổi account) chỉ làm khi user yêu cầu rõ.

## 15. Giới hạn, gotchas và độ lệch tài liệu

| Giới hạn | Giá trị / hành vi |
|---|---|
| Số lệnh | 340, schema v1; alias/flag đổi giữa các bản |
| Nested worker depth | Mặc định **4** (setting); stop worker dừng cả helper |
| Heartbeat | Mặc định **5 phút**, chỉnh 1–60; chỉ áp dụng dispatch mới |
| Wait keepalive | JSON line ra stderr mỗi **15 giây** |
| Artifact | Tối đa **10 MiB**, chỉ .html/.htm/.md/.markdown |
| Retry breaker | **3** failed start trong một chain `--retry-of` → Task failed |
| `serve` port | Mặc định **6768**; `--port` fail nếu bận |
| Search | Phải bật trong Settings; một host; `--fresh` chờ tối đa 5 giây |
| Plugin exit | `2` invalid, `3` approval required/stale |
| Profile lock | `serve` exit 3; macOS Launch Services exit 78 trong 30 phút |
| Terminal read | Stream tích lũy, không phải rendered screen; `--screen` không cursor |
| Browser ref | Scoped tab, mất sau navigation/tab switch; snapshot lại |
| Computer element index | Ngắn hạn, sparse; không suy từ `elementCount` |
| Search result | Snippet là transcript content; untrusted |

Gotchas cụ thể:

- **Docs web có thể lệch binary.** Ví dụ docs orchestration còn nhắc `worker-retain`, nhưng CLI 1.4.263 chỉ có `worker-keep-open`. Luôn ưu tiên `orca skills get orchestration --full` và `orca agent-context`.
- **Known issue 1.4.263:** `orca agent installed --worktree` lỗi trên workspace SSH và paired-server. Dùng `agent installed` không `--worktree`, hoặc chạy trên host tương ứng.
- **Known issue 1.4.263:** Sleep workspace có thể fail khi tab khác trong workspace đang chạy process.
- **`--environment` không mang mail về.** Nó chạy một lệnh trên server; mailbox của coordinator vẫn ở Orca local. Dùng `--on` cho `send`/`worker-start` liên server.
- **`worktree rm` không nhận `current`/`active`.** Lấy selector từ lỗi hoặc `worktree ps`.
- **Title terminal không đáng tin.** Agent có thể đặt task words vào title; dùng `paneKey`/handle.
- **`check` consuming.** Script watch dùng `--peek`; nếu không sẽ "ăn" mail trước agent.
- **Không poll orchestration.** Orca đánh thức coordinator; poll/watch làm mail bị lấy mất và không có wake.
- **`worker-start` không kiểm tra agent CLI tồn tại.** Thiếu CLI fail dưới dạng `agent_readiness` timeout.
- **Browser `fill` vs `type`.** `fill` set value một bước; `type` gõ phím thật. Custom input trên server-hosted page có thể cần `focus` + `inserttext`.
- **Passkey không automation được.** Phải nhờ user hoặc dismiss dialog.
- **`--restore-window` không tự thêm.** Nó chiếm màn hình/focus/pointer của user.

## 16. Cheatsheet

```bash
# Trạng thái & schema
orca status --json
orca agent-context --json | jq '.commandCount'
orca skills get orca-cli --full

# Handoff không supervise
orca worktree create --name task --no-parent --agent codex \
  --prompt "<brief>" --json

# Supervised loop
orca orchestration run-create --objective "<goal>" --json
orca orchestration worker-start --spec "<task>" --worktree current --agent codex --json
orca orchestration check --wait --types worker_done,escalation,question \
  --timeout-ms 900000 --json

# DAG
orca orchestration task-create --spec "<B>" --deps '["<A_id>"]' --json
orca orchestration task-list --ready --brief

# Remote worker
orca orchestration worker-start --task <id> --on <server> \
  --worktree new-child --repo <remote_repo> --name r1 --agent codex --setup run --json
orca orchestration send --to dispatch:<id> --subject "Follow-up" --body "..." --json

# Browser
orca tab current --json
orca goto --page <pageId> --url http://localhost:3000 --json
orca snapshot --page <pageId> --interactive
orca click --page <pageId> --element @e3 --json

# Serve
orca serve --port 6768 --bind 100.64.1.20 --pairing-address 100.64.1.20 --json
orca pair --mobile --address 100.64.1.20

# Jira completion
orca jira status list ENG-123 --json
orca jira status set ENG-123 --to "Ready for Review" --json
orca jira comment add ENG-123 --body "Fixed in <pr-url>. ..." --json
```

## 17. Thay đổi đáng chú ý từ 1.4.224 đến 1.4.263

Báo cáo trước (2026-10-13, bản 1.4.224) ghi 249 lệnh; bản 1.4.263 có 340. Các thay đổi CLI/kiến trúc đáng chú ý:

- **Orchestrator V3** (1.4.246): coordinator kết thúc turn và được wake khi worker báo; output CLI/inbox ngắn hơn; worker card trong Chat UI; follow-up cho worker đã xong.
- **Plugin system** (1.4.245–1.4.246): 30 lệnh plugin, community catalog, panel TSX không build, `plugin check/shot/dev watch`, approval theo fingerprint; panel/editor chạy process riêng, chặn network trực tiếp.
- **Managed remote environments:** `environment status|update|rollback|recover|stop|forget|cancel-stop`; `orca serve` service install/supervise; `pair` không cần restart.
- **Chat UI ra khỏi experimental** (1.4.246): launch agent chọn Chat hoặc CLI; `agent launch --surface`; queue follow-up.
- **Browser mở rộng:** Chrome extensions + side panel (1.4.243/1.4.263), tab annotations, profile, `--expect-url`, popup/upload/download, `browser identity` Native default (1.4.263).
- **Workspace cleanup** (1.4.259): rule opt-in + `workspace cleanup preview|run|report`; **Git Graph** (1.4.254); performance sidebar/chat.
- **Jira/Linear:** `orca jira` 21 lệnh; `orca linear connect` nhận API key qua stdin (1.4.263); Linear list mặc định trả đủ kết quả.
- **Agent/runtime:** `agent installed`, `agent read/show/list`, hooks, managed accounts; `terminal-daemon`, `profile state`, `speech openai-key`; `agent-context` schema đầy đủ cho automation.
- **Remote/recovery hardening:** `request-show`, `--retry-request`/`--retry-launch`, worker keep-open/release/abandon, dispatcher circuit breaker, `worker-stop` helper-aware, federation lifecycle.

## 18. Nguồn và câu hỏi mở

### Nguồn (đã kiểm chứng)

1. Binary local **Orca 1.4.263**: `orca --help`, `orca serve --help`, `orca pair --help`, `orca status --json`, `orca agent-context --json` (schema v1, 340 commands), `orca worktree ps --json`, `orca agent installed --json`, exit-code probes.
2. Skill guides do binary phục vụ: `orca skills get orca-cli --full`, `orchestration --full`, `orca-computer-use`, `orca-jira`, `orca-linear`, `orca-plugin-authoring`, `orca-per-workspace-env`, `orca-emulator*`.
3. Docs chính thức: [CLI overview](https://orca.dev/docs/cli/overview), [CLI reference](https://orca.dev/docs/cli/reference), [Orchestration](https://orca.dev/docs/cli/orchestration), [Skills registry](https://orca.dev/docs/cli/skills), [Remote Orca Servers](https://orca.dev/docs/remote-servers), [Ways to run](https://orca.dev/docs/ways-to-run), [Supported agents](https://orca.dev/docs/agents/supported), [Install](https://orca.dev/docs/install).
4. GitHub: [stablyai/orca](https://github.com/stablyai/orca) — MIT, ~129.057 stars; releases API: v1.4.263 publish 2026-11-18; release notes 1.4.224 → 1.4.263.

### Câu hỏi mở / chưa kiểm chứng

- **Giá và điều khoản thương mại** của Orca desktop/mobile không nêu trong repo/docs đã đọc; repo MIT nhưng dịch vụ account/artifact/relay có thể có điều khoản riêng.
- **Độ sâu E2EE của pairing**: capability `pairing.e2ee-v2-token-capabilities.v1` chứng minh có cơ chế token/E2EE phiên bản 2, nhưng tài liệu công khai không mô tả đầy đủ thuật toán/key rotation; cần đọc source hoặc security review nếu dùng ngoài tailnet.
- **Độ ổn định của `agent-context` schema**: schemaVersion hiện là 1, nhưng flag thay đổi liên tục giữa các bản; chưa có cam kết semver cho command flags.
- **Windows service**: `orca serve service` chưa hỗ trợ Windows tại 1.4.263 (docs và help ghi rõ).
- **Docs drift**: docs web còn `worker-retain` trong khi binary chỉ có `worker-keep-open`; các trang reference có thể cũ hơn binary vài tuần.

---

## Phụ lục A: Toàn bộ lệnh theo domain

Định dạng `domain: command; command; ...`. Tên đầy đủ lấy từ `orca agent-context --json` v1.4.263.

**Runtime/remote (46):** `account add`; `account list`; `account rm`; `account select`; `agent-context`; `claude-teams`; `diagnostics memory`; `environment add`; `environment cancel-stop`; `environment forget`; `environment list`; `environment recover`; `environment rm`; `environment rollback`; `environment show`; `environment status`; `environment stop`; `environment update`; `host list`; `host name`; `host rm`; `open`; `pair`; `profile state exports`; `profile state rollback`; `search`; `serve`; `serve reset-identity`; `serve restore resume`; `serve service install`; `serve service status`; `serve service uninstall`; `skills get`; `skills install`; `skills installed`; `skills list`; `skills share`; `skills update`; `speech openai-key clear`; `speech openai-key set`; `speech openai-key status`; `status`; `terminal-daemon restart`; `terminal-daemon status`; `vm env doctor`; `vm recipe doctor`.

**Workspace (31):** `ports`; `project list`; `project setup-clone`; `project setup-create`; `project setup-delete`; `project setup-existing-folder`; `project setup-update`; `project setups`; `reference add`; `reference find`; `reference list`; `reference remove`; `repo add`; `repo hide`; `repo list`; `repo search-refs`; `repo set`; `repo set-base-ref`; `repo show`; `repo unhide`; `workspace cleanup preview`; `workspace cleanup report`; `workspace cleanup run`; `worktree activate`; `worktree create`; `worktree current`; `worktree list`; `worktree ps`; `worktree rm`; `worktree set`; `worktree show`.

**Agent/terminal/file (24):** `agent hooks off`; `agent hooks on`; `agent hooks prepare-codex`; `agent hooks status`; `agent installed`; `agent launch`; `agent list`; `agent read`; `agent show`; `chat rename`; `file diff`; `file open`; `file open-changed`; `terminal close`; `terminal create`; `terminal list`; `terminal read`; `terminal rename`; `terminal send`; `terminal set-pane-title`; `terminal show`; `terminal split`; `terminal switch`; `terminal wait`.

**Orchestration (31):** `ask`; `check`; `coordinator-start` (retired); `coordinator-stop` (retired); `deny`; `dispatch`; `dispatch-show`; `gate-create`; `gate-list`; `gate-resolve`; `inbox`; `reply`; `request-show`; `reset`; `run-create`; `run-current`; `run-list`; `run-show`; `run-use`; `send`; `task-create`; `task-list`; `task-update`; `worker-abandon`; `worker-keep-open`; `worker-list`; `worker-read`; `worker-release`; `worker-show`; `worker-start`; `worker-stop`.

**Browser (83):** `back`; `browser identity get`; `browser identity set`; `capture start`; `capture stop`; `check`; `clear`; `click`; `clipboard read`; `clipboard write`; `console`; `cookie delete`; `cookie get`; `cookie set`; `dblclick`; `dialog accept`; `dialog dismiss`; `download`; `drag`; `eval`; `exec`; `extension list`; `extension reload`; `fill`; `find`; `focus`; `forward`; `full-screenshot`; `geolocation`; `get`; `goto`; `highlight`; `hover`; `inserttext`; `intercept disable`; `intercept enable`; `intercept list`; `is`; `keypress`; `mouse down`; `mouse move`; `mouse up`; `mouse wheel`; `network`; `open-url`; `pdf`; `reload`; `screenshot`; `scroll`; `scrollintoview`; `select`; `select-all`; `set credentials`; `set device`; `set headers`; `set media`; `set offline`; `snapshot`; `storage local clear`; `storage local get`; `storage local set`; `storage session clear`; `storage session get`; `storage session set`; `tab annotations`; `tab close`; `tab create`; `tab current`; `tab list`; `tab profile clone`; `tab profile create`; `tab profile delete`; `tab profile list`; `tab profile set`; `tab profile show`; `tab profile use-default`; `tab show`; `tab switch`; `type`; `uncheck`; `upload`; `viewport`; `wait`.

**Computer use (16):** `computer capabilities`; `computer click`; `computer drag`; `computer get-app-state`; `computer hotkey`; `computer launch-app`; `computer list-apps`; `computer list-windows`; `computer paste-text`; `computer perform-secondary-action`; `computer permissions`; `computer press-key`; `computer scroll`; `computer set-value`; `computer type-text`; `computer wait`.

**Emulator (16):** `emulator attach`; `emulator ax`; `emulator button`; `emulator devices`; `emulator exec`; `emulator gesture`; `emulator install`; `emulator kill`; `emulator launch`; `emulator list`; `emulator logcat`; `emulator permissions`; `emulator rotate`; `emulator shutdown`; `emulator tap`; `emulator type`.

**Linear (30):** `linear assignee clear`; `linear assignee set`; `linear attach`; `linear comment add`; `linear comment delete`; `linear comment edit`; `linear connect`; `linear create`; `linear due-date clear`; `linear due-date set`; `linear estimate clear`; `linear estimate set`; `linear issue`; `linear label add`; `linear label remove`; `linear label set`; `linear list`; `linear list-issues`; `linear priority clear`; `linear priority set`; `linear project list`; `linear relation add`; `linear relation remove`; `linear save-issue`; `linear search`; `linear status set`; `linear team labels`; `linear team list`; `linear team members`; `linear team states`.

**Jira (21):** `jira assignee clear`; `jira assignee list`; `jira assignee set`; `jira comment add`; `jira comment list`; `jira connection`; `jira create`; `jira issue`; `jira label add`; `jira label rm`; `jira label set`; `jira list`; `jira priority clear`; `jira priority list`; `jira priority set`; `jira project fields`; `jira project list`; `jira project types`; `jira search`; `jira status list`; `jira status set`.

**Plugin (30):** `plugin catalog add`; `plugin catalog list`; `plugin catalog rm`; `plugin check`; `plugin create`; `plugin dev emit`; `plugin dev hook`; `plugin dev inspect`; `plugin dev load`; `plugin dev reload`; `plugin dev request`; `plugin dev unload`; `plugin dev watch`; `plugin disable`; `plugin enable`; `plugin inspect`; `plugin install`; `plugin list`; `plugin logs`; `plugin open`; `plugin release-entry`; `plugin restart`; `plugin shot`; `plugin system off`; `plugin system on`; `plugin test`; `plugin types`; `plugin uninstall`; `plugin update`; `plugin validate`.

**Automations (7):** `automations create`; `automations edit`; `automations list`; `automations remove`; `automations run`; `automations runs`; `automations show`.

**Artifacts (5):** `artifacts delete`; `artifacts list`; `artifacts share`; `artifacts unshare`; `artifacts update`.
