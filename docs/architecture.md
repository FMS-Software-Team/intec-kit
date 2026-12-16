# Kiến trúc hệ thống `intec-kit`

Tài liệu này mô tả ranh giới module (WHERE), các luồng tương tác chính giữa CLI, Control Room Web, Orca, Pi extensions và sổ quyết định kiến trúc (WHY) của codebase hiện tại.

---

## 1. Sơ đồ kiến trúc tổng thể

```mermaid
flowchart TB
    subgraph Operators["Người vận hành & Chat"]
        User["Kỹ sư / PO (Browser / PWA / Terminal)"]
        Chat["openmausbot Chat Thread"]
    end

    subgraph ControlPlane["intec-kit Control Plane"]
        CLI["intec CLI (src/cli.ts, src/commands/)"]
        Web["intec web Server (src/dashboard/server.ts)"]
        Runner["TodoRunner Tick (src/dashboard/runner.ts)"]
        WebUI["React PWA Control Room (web/src/)"]
    end

    subgraph LocalState["Per-machine State (~/.config/intec & ~/.local/state/intec)"]
        Config["projects.yaml, todos.yaml, config.json"]
        CapStats["capacity-stats.jsonl"]
        Runs["runs/<id>.json & runs/<id>.review-<n>.json"]
        Lock["File Locks (src/flock.ts)"]
    end

    subgraph Execution["Orca & Pi Agent Runtime"]
        Orca["Orca CLI (orca-ide)"]
        Worker["Worker / Reviewer Pi Sessions"]
        Ext["Extensions: intec-status, intec-compact, pi-footer-cache-tps"]
        Verify["Layer-1 Verify & QA Stacks (src/verify.ts)"]
    end

    User -->|"Lệnh CLI"| CLI
    User -->|"HTTP / SSE / PWA"| WebUI
    WebUI -->|"API & EventSource"| Web
    Web -->|"Spawn định kỳ mỗi 90s / timer"| Runner
    Runner -->|"intec todo run"| CLI

    CLI <-->|"Đọc/ghi có lock"| Lock
    Lock --> Config
    CLI <--> CapStats
    CLI -->|"Dispatch / Reconcile / Stop"| Orca
    CLI -->|"Notify done/failed/ask"| Chat
    CLI -->|"up/health/seed/test/down"| Verify

    Web -->|"Đọc snapshot + capacity"| Config
    Web -->|"Đọc run state"| Runs
    Web -->|"Đọc mẫu RAM"| CapStats

    Orca -->|"Mở terminal trong worktree"| Worker
    Worker -->|"Chạy cùng"| Ext
    Ext -->|"Ghi atomic run state (không gọi HTTP)"| Runs
```

---

## 2. Bản đồ mã nguồn theo ranh giới module (WHERE)

### 2.1 Core CLI, Kit Sync & Hàng đợi Todo (`src/`)

| Thành phần | Chủ sở hữu | Trách nhiệm ranh giới |
|---|---|---|
| Entry & Parse cờ | [src/cli.ts](../src/cli.ts), [src/args.ts](../src/args.ts) | Dispatch subcommand, phân tích cờ (bao gồm cờ lặp `repeated`) và tách lệnh `project`/`todo`/`web` chạy không cần kit root. |
| Kit Root & Manifest | [src/paths.ts](../src/paths.ts), [src/manifest.ts](../src/manifest.ts), [src/types.ts](../src/types.ts) | Phân giải `checkout` vs `package` root; đọc và kiểm tra [kit.manifest.json](../kit.manifest.json). |
| Đồng bộ Harness & Packages | [src/agents.ts](../src/agents.ts), [src/sync.ts](../src/sync.ts), [src/hashing.ts](../src/hashing.ts), [src/lockfile.ts](../src/lockfile.ts), [src/packages.ts](../src/packages.ts) | Adapter cho 4 harness (`pi`, `omp`, `codex`, `claude`), hash thư mục, ghi `.intec-lock.json` và đồng bộ `piPackages`. |
| Setup & Config | [src/setup.ts](../src/setup.ts), [src/config.ts](../src/config.ts), [src/table.ts](../src/table.ts) | Wizard `intec setup` (idempotent + non-interactive `--yes`), lưu override per-máy (`intec.config.json` hoặc `~/.config/intec/config.json`). |
| Registry Dự án | [src/projects.ts](../src/projects.ts) | Quản lý `~/.config/intec/projects.yaml`, bảo toàn block `runner:`/`review:`/`verify:`/`ci:`/`capacity:` khi `add`/`remove`, resolve `orca-ide` và `pi` executable. |
| Hàng đợi & Điều phối Todo | [src/todos.ts](../src/todos.ts), [src/todos/](../src/todos/) | State machine hàng đợi (`todos.yaml`) tách theo domain (`types`, `store`, `mutations`, `orca`, `notify`, `review-*`, `interact`, `dispatch`). |
| Cổng CI của PR/MR | [src/todos/ci.ts](../src/todos/ci.ts) | Parse URL PR/MR, adapter `gh`/`glab` (đọc per-job), state machine `pending/green/red/none` thuần (runner + clock inject), một lượt poll chạy **ngoài** khoá queue trong `todo run`, vòng tự sửa tối đa 4 và cổng cho `approve`/`close`/`wait`; tự đòi worker mở PR khi `done` mà chưa có PR (tối đa 2 lần, rồi `blocked`) và tự gắn PR bằng cách hỏi provider theo branch của worktree (README, mục “CI của PR/MR”). |
| Vòng đời & Năng lực máy | [src/agent-resume.ts](../src/agent-resume.ts), [src/pi-session.ts](../src/pi-session.ts), [src/proc-tree.ts](../src/proc-tree.ts), [src/memory.ts](../src/memory.ts), [src/capacity.ts](../src/capacity.ts) | Dựng lệnh resume theo runner, tìm session `pi` theo nonce, gom/dừng cây tiến trình theo terminal handle, đo RSS/MemAvailable/PSI và tính ước lượng RAM `p90`. |
| Verify lớp 1 & Reaper | [src/verify.ts](../src/verify.ts) | Kiểm tra ngưỡng CPU/disk/port band, thực thi 5 lệnh `verify:` của dự án trong worktree, liệt kê và dọn stack QA (`intec.qa=1`). |
| Khóa đồng thời | [src/flock.ts](../src/flock.ts) | File lock độc quyền (`O_CREAT|O_EXCL`), hỗ trợ thu hồi lock nếu PID giữ lock đã chết (`stealIfDead`). |

### 2.2 Web Server & Background Service (`src/dashboard/`)

| Thành phần | Chủ sở hữu | Trách nhiệm ranh giới |
|---|---|---|
| HTTP Server & Snapshot | [src/dashboard/server.ts](../src/dashboard/server.ts), [routes.ts](../src/dashboard/routes.ts), [snapshot.ts](../src/dashboard/snapshot.ts), [login.ts](../src/dashboard/login.ts), [origin.ts](../src/dashboard/origin.ts), [markdown.ts](../src/dashboard/markdown.ts) | Phục vụ static/PWA, API REST, `/api/events` (SSE), `/api/capacity`, `/api/models`, `/api/settings`, `/api/projects`, `/api/todos/*`. |
| Auth & Host Authority | [src/dashboard/auth.ts](../src/dashboard/auth.ts), [src/dashboard/authority.ts](../src/dashboard/authority.ts) | Password hash (`scrypt`), session cookie HMAC, rate limit đăng nhập, kiểm tra `Host`/`Origin` cho loopback, LAN và `--public-host`. |
| AX Parity (Agent-facing) | [src/dashboard/ax.ts](../src/dashboard/ax.ts) | Chiếu snapshot sang bucket (`approve`, `problem`, `running`, `closed`), slim JSON (`?view=todos`), Markdown (`/api/state.md`, `/api/todos/:id.md`, `?format=md`) và `/llms.txt`. |
| Background Runner & SSE | [src/dashboard/runner.ts](../src/dashboard/runner.ts), [src/dashboard/sse.ts](../src/dashboard/sse.ts), [src/dashboard/runs.ts](../src/dashboard/runs.ts), [src/dashboard/models.ts](../src/dashboard/models.ts) | Gọi `intec todo run` định kỳ (không chặn event loop HTTP), phát SSE khi queue/runs đổi, đọc `runs/*.json`, cache danh sách model từ `pi`. |
| Daemon & OS Service | [src/dashboard/daemon.ts](../src/dashboard/daemon.ts), [src/dashboard/service.ts](../src/dashboard/service.ts), [src/dashboard/ports.ts](../src/dashboard/ports.ts), [src/dashboard/projects-api.ts](../src/dashboard/projects-api.ts) | Quản lý PID/log/shutdown (`web start|stop|status|logs`), sinh unit `systemd` / Windows Task Scheduler (ghim đường dẫn `orca` và `pi`). |

### 2.3 Giao diện Web, Extensions, Skills & Evals

- **Frontend Control Room (`web/src/`):** Thiết kế theo [DESIGN.md](../DESIGN.md). Entry tại [web/src/App.tsx](../web/src/App.tsx) với 4 trang: `overview` (`Cần bạn xử lý`), `todos` (`Todos`), `projects` (`Dự án`), `settings` (`Cài đặt`), kèm `TodoDrawer`, `CommandPalette` (`Ctrl/Cmd+K`), `AddProjectDialog` và `PwaInstallBanner`. Logic lọc/bucket tại [web/src/lib/dashboard.ts](../web/src/lib/dashboard.ts) giữ đồng bộ hành vi với [src/dashboard/ax.ts](../src/dashboard/ax.ts) (được khóa bởi test parity).
- **Pi Extensions (`extensions/`):** [intec-status](../extensions/intec-status/index.ts), [intec-compact](../extensions/intec-compact/index.ts), [pi-footer-cache-tps.ts](../extensions/pi-footer-cache-tps.ts).
- **Skills (`skills/`):** Toàn bộ danh mục và target harness khai báo tại [kit.manifest.json](../kit.manifest.json).
- **Evals (`evals/`):** Live browser/API eval cho dashboard tại [evals/intec-web/live.mjs](../evals/intec-web/live.mjs), bộ eval cho skill `vt-fastendpoint` tại [evals/vt-fastendpoint/](../evals/vt-fastendpoint/), và bộ eval worker `intec-vibe` tại [evals/intec-vibe/](../evals/intec-vibe/).

---

## 3. Các luồng chạy cốt lõi

### 3.1 Vòng đời Todo, Verify, Review & Stop/Resume

```mermaid
flowchart LR
    Add["todo add (ready)"] -->|"todo run + đủ slot/RAM/after"| Dispatch["dispatching -> running (Orca worktree)"]
    Dispatch -->|"Worker xong + có verify:"| WorkDone["work-done / verify-queued"]
    Dispatch -->|"Worker xong + không verify:"| DoneCheck{"Bật review?"}
    WorkDone -->|"verify passed"| DoneCheck
    WorkDone -->|"verify failed/blocked"| FailOrBlock["failed / blocked"]
    DoneCheck -->|"Không"| Done["done"]
    DoneCheck -->|"Có (detached review)"| Review["review: queued -> running"]
    Review -->|"agreed"| Done
    Review -->|"blocked"| BlockedRev["review.state = blocked"]
    Done -->|"approve"| Approved["approved"]
    Done -->|"stopAfterDone + hết idleGraceSec"| Stopped["Dừng process tree (giữ session)"]
    Stopped -->|"todo send"| Resume["Resume đúng session theo nonce (running)"]
```

### 3.2 Bề mặt HTTP API & AX Parity (`src/dashboard/server.ts`)

Chủ sở hữu định tuyến là [src/dashboard/server.ts](../src/dashboard/server.ts) và renderer Markdown là [src/dashboard/ax.ts](../src/dashboard/ax.ts):

| Nhóm | Route | Mục đích |
|---|---|---|
| Công khai / Điều khiển nội bộ | `GET /healthz`, `GET/POST /login`, `POST /_control/shutdown` | Probe loopback (`/healthz` chặn ngoài loopback), xác thực cookie, tắt daemon an toàn qua control key `0600`. |
| Đọc trạng thái & AX | `GET /api/state` (`?view=todos`, `?fields=...`), `GET /api/state.md` (`/index.md`), `GET /api/todos/:id.md`, `GET /llms.txt`, `GET /?format=md\|json` | Đọc snapshot đầy đủ hoặc rút gọn, giữ đồng nhất filter/sort/bucket giữa UI và Markdown cho AI agent. |
| Realtime & Capacity | `GET /api/events`, `GET /api/capacity`, `GET /api/models` | Luồng SSE snapshot/capacity, thông số RAM máy (`MemTotal`, `MemAvailable`, PSI) + ước lượng từng agent, cache danh sách model `pi`. |
| Tác vụ Todo & Cấu hình | `POST /api/todos/:id/(approve\|cancel\|retry\|send)`, `POST /api/projects`, `POST /api/projects/remove`, `POST /api/settings`, `POST /api/models/refresh` | Thao tác duyệt/hủy/retry/giao thêm việc (tự động xếp `pendingSend` nếu hết slot), quản lý dự án và cập nhật `defaults`/`timer`/`notifyPrompt`. |

---

## 4. Sổ quyết định kiến trúc đã triển khai (WHY)

| Quyết định | Lý do chọn & Phương án loại bỏ | Chủ sở hữu |
|---|---|---|
| **Copy + Hash Lockfile (`.intec-lock.json`) thay vì Symlink** | Một số harness/tool hoặc môi trường Windows/sandbox xử lý symlink kém ổn định; hash nội dung thư mục phát hiện chính xác `local-modified` để không ghi đè chỉnh sửa tay ngoài ý muốn (trừ khi `--force`). | [src/sync.ts](../src/sync.ts), [src/lockfile.ts](../src/lockfile.ts) |
| **Lưu state bằng YAML/JSON cục bộ + `flock` thay vì SQLite/DB** | Dữ liệu mang tính per-machine, dễ đọc/sửa/backup trực tiếp bằng editor hoặc CLI; lock `O_CREAT|O_EXCL` + ghi atomic đủ đảm bảo an toàn giữa `intec web`, `todo run` và các lệnh CLI. | [src/flock.ts](../src/flock.ts), [src/todos.ts](../src/todos.ts) |
| **`intec-compact` nén ở trần tuyệt đối 300k tại `agent_settled` thay vì hạ `compaction.reserveTokens` của `pi`** | Ngưỡng tuyệt đối không phụ thuộc cửa sổ model (model 1M vẫn nén ở 300k) và không sửa settings của máy; chỉ nén khi run đã settle vì `ctx.compact()` abort run đang chạy, nên extension không cắt ngang worker tự động. | [extensions/intec-compact/index.ts](../extensions/intec-compact/index.ts) |
| **`intec-status` ghi file JSON thay vì gọi HTTP về dashboard** | Phiên `pi` vẫn báo trạng thái hoạt động ngay cả khi `intec web` đang tắt/restart, không cần token HTTP bên trong môi trường chạy agent. | [extensions/intec-status/index.ts](../extensions/intec-status/index.ts) |
| **Spawning `intec todo run` ở tiến trình con thay vì chạy in-process trong `intec web`** | Lệnh gọi `orca-ide` mang tính đồng bộ; tách sang tiến trình con ngăn đứng event loop của HTTP server và SSE. | [src/dashboard/runner.ts](../src/dashboard/runner.ts) |
| **Chạy review 2 phiên trong tiến trình con detached** | Khởi động lại dịch vụ `intec web` (`web service restart`) không giết ngang các phiên review đang chạy; cơ chế `lastSeenAt` bảo vệ phiên sống không bị đánh dấu `blocked` nhầm. | [src/todos.ts](../src/todos.ts) |
| **Ghi nhận session `pi` bằng nonce ở tin nhắn đầu tiên thay vì lấy file mới nhất** | Một worktree có thể chứa cả transcript của worker lẫn reviewer/fixer; so khớp nonce đảm bảo `todo send` resume đúng phiên worker (`pi --session <file>`), fallback launch mới nếu thiếu. | [src/pi-session.ts](../src/pi-session.ts), [src/agent-resume.ts](../src/agent-resume.ts) |
| **Ước lượng RAM bằng `p90` của 20 mẫu thực tế thay vì chỉ đọc cấu hình tĩnh** | Tiêu thụ RAM phụ thuộc mạnh vào cặp `(kind, agent, model, project)`; học từ peak RSS trong `capacity-stats.jsonl` phản ánh tải thật khi xét `agent_memory_budget_gb`. | [src/memory.ts](../src/memory.ts), [src/capacity.ts](../src/capacity.ts) |
| **Ghim đường dẫn tuyệt đối của `orca` và `pi` vào OS service unit** | Service nền (`systemd`) thường thiếu `~/.local/bin` hoặc `~/.bun/bin` trong `PATH` mặc định. | [src/projects.ts](../src/projects.ts), [src/dashboard/service.ts](../src/dashboard/service.ts) |
| **Từ chối tự đổi cổng khi `4317` bận** | Giữ cố định URL cho service nền, PWA đã cài và cấu hình HTTPS tunnel `--public-host`. | [src/dashboard/ports.ts](../src/dashboard/ports.ts), [src/commands.ts](../src/commands.ts) |
