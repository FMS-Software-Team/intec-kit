> Superseded for the task-orchestration scope by docs/TASKDECK_SPEC.md; retained as design reference.

# TÀI LIỆU ĐẶC TẢ KỸ THUẬT VÀ KẾ HOẠCH PHÁT TRIỂN DỰ ÁN
# HỆ THỐNG AGENTDECK: BACKGROUND AGENT WORKER & WEB DASHBOARD MONITOR

- **Tên dự án:** AgentDeck (Agent Worker WebApp & Realtime Monitor)
- **Phiên bản:** 1.1.0 (Bổ sung cơ chế chống Conflict & DB/Docker Sandbox)
- **Ngày cập nhật:** 2026-09-26
- **Trạng thái:** Phê duyệt thiết kế (Approved)
- **Ưu tiên Engine:** `omp` (OpenCode / Oh My Prompt), hỗ trợ fallback `claude` (/ak:cook), `codex`
- **Concurrency:** Mặc định 5 tasks đồng thời (Cấu hình linh hoạt 1 - 10)
- **Bảo mật Web:** JWT Authentication (Bearer Token)

---

## MỤC LỤC

1. [TỔNG QUAN DỰ ÁN](#1-tổng-quan-dự-án)
2. [KIẾN TRÚC TỔNG THỂ HỆ THỐNG](#2-kiến-trúc-tổng-thể-hệ-thống)
3. [ĐẶC TẢ CÁC THÀNH PHẦN CỐT LÕI](#3-đặc-tả-các-thành-phần-cốt-lõi)
   - 3.1. GitHub Task Ingestion & Optimistic Locking
   - 3.2. Worker Pool & Concurrency Semaphore
   - 3.3. Git Worktree Lifecycle & Isolation
   - 3.4. OMP Execution Engine & Deep Customization
   - 3.5. Process Group Killer (Cơ chế Ngắt Task tức thì)
   - 3.6. Realtime Terminal Streaming (xterm.js)
   - 3.7. JWT Authentication & Web Control Plane
4. [CHUYÊN ĐỀ 1: GIẢI PHÁP CHỐNG GIT MERGE CONFLICT SONG SONG](#4-chuyên-đề-1-giải-pháp-chống-git-merge-conflict-song-song)
   - 4.1. File Ownership Locking (Phòng ngừa từ đầu)
   - 4.2. Auto-Rebase & Agent Conflict Resolver (Xử lý khi merge)
5. [CHUYÊN ĐỀ 2: CÔ LẬP MÔI TRƯỜNG DỮ LIỆU & DOCKER/DB SANDBOX](#5-chuyên-đề-2-cô-lập-môi-trường-dữ-liệu--dockerdb-sandbox)
   - 5.1. Database-per-Slot Isolation
   - 5.2. Ephemeral Docker Compose Sandbox
6. [THIẾT KẾ CƠ SỞ DỮ LIỆU (DATABASE SCHEMA)](#6-thiết-kế-cơ-sở-dữ-liệu-database-schema)
7. [ĐẶC TẢ GIAO DIỆN LẬP TRÌNH (API & WEBSOCKET SPECS)](#7-đặc-tả-giao-diện-lập-trình-api--websocket-specs)
8. [LỘ TRÌNH PHÁT TRIỂN THEO PHA (ROADMAP CẬP NHẬT)](#8-lộ-trình-phát-triển-theo-pha-roadmap-cập-nhật)
9. [RỦI RO KỸ THUẬT VÀ PHƯƠNG ÁN XỬ LÝ (RISKS & MITIGATIONS)](#9-rủi-ro-kỹ-thuật-và-phương-án-xử-lý-risks--mitigations)
10. [HƯỚNG DẪN CÀI ĐẶT VÀ VẬN HÀNH](#10-hướng-dẫn-cài-đặt-và-vận-hành)

---

## 1. TỔNG QUAN DỰ ÁN

### 1.1. Bối cảnh
Trong quy trình phát triển phần mềm hiện đại, việc ứng dụng AI Agent để tự động hóa lập trình đang phát triển mạnh mẽ. Tuy nhiên, việc để AI tự lên kế hoạch (autonomous planning) thường dẫn đến lạc đề hoặc sai lệch kiến trúc. Mô hình tối ưu là:
- **Con người (Tech Lead/Architect):** Lập kế hoạch phân rã tính năng, viết tài liệu chi tiết (Phases, Target Files, Acceptance Criteria) và push lên GitHub Issue.
- **Hệ thống Worker (AgentDeck):** Tự động phát hiện task đã có plan, khởi tạo môi trường cô lập, ủy quyền cho các Coding Agent CLI (tiêu biểu là `omp`, `claude`, `codex`) thực hiện, tự động test và tạo Pull Request.
- **Web Dashboard (DSH-like):** Cung cấp giao diện trực quan cho kỹ sư theo dõi thời gian thực các task đang chạy, xem log terminal có màu sắc ANSI, và cho phép **ngắt (kill/abort) task ngay lập tức** nếu agent đi sai hướng.

### 1.2. Mục tiêu hệ thống
- Chạy nền 24/7 dưới dạng Daemon/Service.
- Quản lý đồng thời từ 1 đến 10 workers (mặc định 5).
- Tích hợp sâu với CLI `omp` để tùy biến prompt, flag, và model.
- Không xung đột mã nguồn nhờ kiến trúc Git Worktree độc lập kết hợp cơ chế kiểm soát Conflict thông minh.
- Cô lập môi trường DB/Docker cho từng slot chạy song song, loại bỏ việc tranh chấp dữ liệu test.
- Bảo mật Web UI bằng cơ chế JWT Authentication.
- Hỗ trợ hủy tiến trình con sạch sẽ (clean process-group termination) không để lại zombie process.

---

## 2. KIẾN TRÚC TỔNG THỂ HỆ THỐNG

```mermaid
flowchart TD
    subgraph Frontend["Web Dashboard (React + Vite + Xterm.js)"]
        UI[Task Monitor Grid: 1..10 Slots]
        Term[Live ANSI Log Viewer]
        Action[Kill / Abort / Retry Buttons]
    end

    subgraph Backend["AgentDeck Server (Node.js / Fastify Daemon)"]
        Auth[JWT Guard]
        WS[Socket.IO Hub]
        Pool[Worker Pool Manager: Concurrency = 5]
        LockMgr[File Lock & Conflict Manager]
        Poller[GitHub Issue Poller]
        DB[(SQLite: agentdeck.db)]
    end

    subgraph IsolationLayer["Slot Isolation: Worktree + Docker Sandbox"]
        subgraph Slot1["Slot 1 Sandbox"]
            WT1["Worktree 1 (agent/issue-101)"]
            DB1[(PostgreSQL Slot 1: Port 54321)]
        end
        subgraph Slot2["Slot 2 Sandbox"]
            WT2["Worktree 2 (agent/issue-102)"]
            DB2[(PostgreSQL Slot 2: Port 54322)]
        end
    end

    subgraph Engines["AI Execution Engines"]
        OMP1["OMP Process (PGID: 30101)"]
        OMP2["OMP Process (PGID: 30102)"]
    end

    subgraph GitHub["GitHub Services"]
        Issues[GitHub Issues: Planned Tasks]
        PRs[GitHub Pull Requests]
    end

    UI -->|REST with Bearer JWT| Auth
    Term <-->|Realtime Chunks| WS
    Action -->|POST /api/tasks/:id/abort| Pool
    Poller <-->|Query & Lock Issue| Issues
    Poller --> LockMgr --> Pool
    Pool --> DB
    Pool -->|Spawn Slot| Slot1 & Slot2
    WT1 --> OMP1
    WT2 --> OMP2
    OMP1 & OMP2 -->|Terminal Output| WS
    OMP1 -->|Create PR & Sync| PRs
```

---

## 3. ĐẶC TẢ CÁC THÀNH PHẦN CỐT LÕI

### 3.1. GitHub Task Ingestion & Optimistic Locking
- **Trigger**: Polling định kỳ (mỗi 30s) hoặc Webhook từ GitHub.
- **Tiêu chí lọc Issue**: `state = open`, `label = status:ready-for-agent`, `assignee = none`.
- **Khóa trạng thái (Optimistic Lock)**:
  1. Gán label `status:in-progress`, bỏ label `status:ready-for-agent`.
  2. Gán comment: `🤖 AgentDeck Worker đã nhận task và đang khởi tạo môi trường thực thi...`

### 3.2. Worker Pool & Concurrency Semaphore
- **Cấu hình**: `MAX_CONCURRENCY` (mặc định = 5, giới hạn min 1, max 10).
- **Hàng đợi (Queue)**: Tự động điều phối khi có slot trống.

### 3.3. Git Worktree Lifecycle & Isolation
- Tạo mới độc lập qua `git worktree add -B "agent/issue-<ID>" "../worktrees/issue-<ID>" origin/main`.
- Tự động symlink `node_modules` hoặc cache chung để tiết kiệm thời gian và dung lượng.
- Dọn dẹp sạch sẽ qua `git worktree remove --force` khi kết thúc.

### 3.4. OMP Execution Engine & Deep Customization
- Lưu chỉ thị vào `./AGENT_PLAN.md` bên trong worktree.
- Chạy headless với model cấu hình linh hoạt (`deepseek/deepseek-chat`, `anthropic/claude-3.5-sonnet`, `qwen/qwen-2.5-coder`).

### 3.5. Process Group Killer (Cơ chế Ngắt Task Tức Thì)
- Khởi tạo tiến trình với `detached: true` để tạo Process Group độc lập.
- Ngắt sạch toàn bộ tiến trình con thông qua `process.kill(-pgid, 'SIGKILL')` khi người dùng bấm nút trên Web.

### 3.6. Realtime Terminal Streaming (xterm.js)
- Bắt stream `stdout`/`stderr` gửi qua WebSocket room `task:<task_id>`.
- Client dùng `@xterm/xterm` render màu ANSI thời gian thực.

### 3.7. JWT Authentication & Web Control Plane
- Bảo mật toàn bộ REST API và WebSocket kết nối bằng Bearer JWT.

---

## 4. CHUYÊN ĐỀ 1: GIẢI PHÁP CHỐNG GIT MERGE CONFLICT SONG SONG

Khi 5–10 worker chạy đồng thời, nguy cơ sửa chung các file cốt lõi (như `routes.ts`, `schema.prisma`, `package.json`) dẫn đến xung đột khi merge vào `main` là rất cao. Hệ thống áp dụng chiến lược 2 lớp:

```mermaid
flowchart TD
    Issue[Task mới từ GitHub Issue] --> ParseTarget[Phân tích danh sách Target Files]
    ParseTarget --> CheckLock{Có giao thoa Target Files với Task đang chạy?}
    
    CheckLock -->|Có xung đột file| QueueWait[Đưa vào hàng đợi: Chờ task trước hoàn tất]
    CheckLock -->|Không xung đột| RunSlot[Chạy đồng thời trên Worktree Slot]
    
    RunSlot --> Finish[Agent hoàn thành code & test]
    Finish --> Rebase[Chạy git fetch & git rebase origin/main]
    
    Rebase --> HasConflict{Có Conflict rebase?}
    HasConflict -->|Không| PushPR[Push Branch & Tạo PR sạch]
    HasConflict -->|Có| AIResolver[Gọi OMP Conflict Resolution Subagent]
    
    AIResolver --> ResolvePass{Test pass sau rebase?}
    ResolvePass -->|Pass| PushPR
    ResolvePass -->|Fail| MarkManual[Label: status:conflict-needs-human & Báo lên Issue]
```

### 4.1. File Ownership Locking (Phòng ngừa từ đầu)
1. **Phân tích Metadata**: Trong phần Human Planning của GitHub Issue bắt buộc có mục:
   ```markdown
   ### Target Files
   - src/modules/users/user.service.ts
   - src/modules/users/user.controller.ts
   ```
2. **Khóa tài nguyên (File Lock Table)**:
   - Trước khi cấp Slot cho task, `LockManager` so sánh danh sách `Target Files` của task mới với các file mà 5 task đang chạy sở hữu.
   - Nếu có file trùng nhau (ví dụ cả 2 task cùng sửa `schema.prisma`), task mới sẽ bị giữ lại ở trạng thái `queued` (File Lock Contention) cho đến khi task trước hoàn tất và tạo PR.
   - Đảm bảo **không bao giờ có 2 agent cùng sửa 1 file tại một thời điểm**.

### 4.2. Auto-Rebase & AI Conflict Resolver (Xử lý khi tạo PR)
1. Khi Agent hoàn thành công việc, trước khi push:
   ```bash
   git fetch origin main
   git rebase origin/main
   ```
2. Nếu xảy ra rebase conflict nhẹ (như cùng thêm dòng mới vào cuối file import/routes):
   - Kích hoạt **OMP Conflict Resolver** với prompt đặc thù:
     `"Resolve git conflict markers in current branch against origin/main. Preserve both changes if logical. Run test suite to verify."`
3. Nếu test suite pass sau khi resolve ➔ Tiếp tục push và tạo PR.
4. Nếu conflict phức tạp làm gãy test ➔ Hủy rebase (`git rebase --abort`), push nhánh gốc và gán label `status:conflict-needs-human` kèm thông báo chi tiết lên Issue.

---

## 5. CHUYÊN ĐỀ 2: CÔ LẬP MÔI TRƯỜNG DỮ LIỆU & DOCKER/DB SANDBOX

Chạy đồng thời 5 worker kiểm thử code sẽ dẫn đến xung đột dữ liệu (data collision) nếu dùng chung một database test hoặc cùng tranh chấp cổng mạng (port collision).

### 5.1. Database-per-Slot Isolation (Mô hình CSDL riêng cho từng Slot)
Mỗi Slot chạy song song (từ Slot 1 đến Slot 10) được cấp phát một cơ sở dữ liệu biệt lập:

```ini
# Cấu hình biến môi trường tự động sinh cho từng slot
# Slot 1
DATABASE_URL=postgresql://postgres:pass@localhost:5432/test_db_slot_1
REDIS_URL=redis://localhost:6379/1
PORT=4001

# Slot 2
DATABASE_URL=postgresql://postgres:pass@localhost:5432/test_db_slot_2
REDIS_URL=redis://localhost:6379/2
PORT=4002
```

- **Vòng đời CSDL Slot**:
  1. Khi Slot khởi động: Worker chạy script reset DB riêng của slot đó:
     `npx prisma db push --force-reset` hoặc `npm run db:reset:slot`.
  2. Bơm dữ liệu mẫu (Seeding) riêng biệt.
  3. Sau khi task kết thúc: Tự động truncate/clean để giải phóng dung lượng.

### 5.2. Ephemeral Docker Compose Sandbox (Mô hình Container hoàn chỉnh)
Đối với các dự án phức tạp có nhiều service phụ thuộc (PostgreSQL, Redis, Elasticsearch, Kafka):
- Sử dụng **Docker Compose Project Name** theo từng slot:
  ```bash
  # Khi bắt đầu task ở Slot X:
  docker compose -p "agent_slot_${SLOT_INDEX}" -f docker-compose.test.yml up -d
  ```
- **Dynamic Port Allocation**:
  - `Slot 1`: PostgreSQL port `54321`, Redis port `63791`.
  - `Slot 2`: PostgreSQL port `54322`, Redis port `63792`.
  - `Slot N`: PostgreSQL port `54320 + N`, Redis port `63790 + N`.
- **Dọn dẹp triệt để (Tear Down)**:
  - Khi task xong hoặc khi người dùng bấm nút **Ngắt Task (Kill)** trên Web:
  ```bash
  docker compose -p "agent_slot_${SLOT_INDEX}" down -v --remove-orphans
  ```
  Xóa sạch toàn bộ volume và network, đảm bảo không có rò rỉ RAM hay xung đột container.

---

## 6. THIẾT KẾ CƠ SỞ DỮ LIỆU (DATABASE SCHEMA)

Sử dụng SQLite (File: `agentdeck.db`):

```sql
-- 1. Bảng Người dùng & Xác thực
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT DEFAULT 'admin',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. Bảng Tasks
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    issue_number INTEGER NOT NULL,
    issue_title TEXT NOT NULL,
    issue_url TEXT NOT NULL,
    repo_name TEXT NOT NULL,
    plan_content TEXT,
    target_files TEXT,                 -- JSON array: ["src/user.ts", "src/auth.ts"]
    branch_name TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    slot_index INTEGER,                -- 1 đến 10
    db_schema_name TEXT,               -- test_db_slot_X
    assigned_ports TEXT,               -- JSON: {"app": 4001, "db": 54321}
    status TEXT NOT NULL,              -- 'queued' | 'running' | 'completed' | 'failed' | 'aborted'
    engine TEXT NOT NULL DEFAULT 'omp',
    process_pid INTEGER,
    process_pgid INTEGER,
    exit_code INTEGER,
    pr_url TEXT,
    pr_number INTEGER,
    error_message TEXT,
    started_at DATETIME,
    finished_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 3. Bảng Quản lý Khóa File (Active File Locks)
CREATE TABLE IF NOT EXISTS active_file_locks (
    file_path TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    locked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

-- 4. Bảng Cấu hình Hệ thống
CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
```

---

## 7. ĐẶC TẢ GIAO DIỆN LẬP TRÌNH (API & WEBSOCKET SPECS)

### 7.1. REST API
| Method | Endpoint | Yêu cầu Auth | Mô tả |
|---|---|---|---|
| `POST` | `/api/auth/login` | Không | Đăng nhập lấy Bearer JWT |
| `GET` | `/api/tasks` | Có | Danh sách task (hỗ trợ phân trang, filter status) |
| `GET` | `/api/tasks/:id` | Có | Chi tiết task, danh sách file lock, ports sandbox |
| `POST` | `/api/tasks/:id/abort` | Có | Ngắt ngay lập tức tiến trình và dọn dẹp Docker/Worktree |
| `POST` | `/api/tasks/:id/retry` | Có | Đưa task thất bại/bị ngắt vào hàng đợi lại |
| `GET` | `/api/system/stats` | Có | Thông số slots (1..10), CPU/RAM, danh sách file locks |
| `POST` | `/api/system/concurrency` | Có | Điều chỉnh số slot chạy đồng thời (1..10) |

### 7.2. WebSocket Events
- **Client -> Server**:
  - `join:task`: `{ taskId }` - Đăng ký stream log của task.
  - `leave:task`: `{ taskId }` - Rời khỏi room log.
- **Server -> Client**:
  - `terminal:data`: `{ taskId, chunk }` - Dữ liệu chuỗi ANSI gửi vào xterm.js.
  - `task:status_changed`: `{ taskId, status, prUrl }` - Cập nhật trạng thái card trên Web.
  - `slots:updated`: `{ activeCount, maxSlots, activeLocks }` - Cập nhật thông số slot và khóa file.

---

## 8. LỘ TRÌNH PHÁT TRIỂN THEO PHA (ROADMAP CẬP NHẬT)

| Giai đoạn | Nội dung công việc | Output đạt được |
|---|---|---|
| **Phase 1: Worker Core & Process Isolation** | Cấu hình Node.js + Fastify + SQLite; Module Git Worktree; Module OMP Runner (`detached: true`); Module `ProcessKiller` (`process.kill(-pgid, 'SIGKILL')`). | Chạy thử OMP trong worktree và ngắt bằng script terminal thành công 100%. |
| **Phase 2: DB/Docker Sandbox per Slot** | Cơ chế cấp phát Slot ID (1..10), Dynamic Port Allocation, script reset DB / Docker Compose lifecycle cho từng slot. | Mỗi slot chạy test trên database riêng, không tranh chấp port hay dữ liệu. |
| **Phase 3: File Locking & Auto-Rebase** | Trích xuất `Target Files` từ Issue, khóa file ngăn ngừa conflict, cơ chế auto-rebase và AI Conflict Resolver trước khi mở PR. | Chạy 5 task song song mà không sợ xung đột mã nguồn. |
| **Phase 4: Fastify API & JWT Authentication** | JWT middleware cho Fastify, các route quản lý task và điều khiển slot, Socket.IO hub streaming ANSI log. | Backend API bảo mật và sẵn sàng kết nối Frontend. |
| **Phase 5: Web Dashboard (React + Xterm.js)** | Giao diện Web tương tự DSH, hiển thị 5-10 slots realtime, nút Ngắt Task tức thì, live terminal popup xterm.js. | Giao diện điều khiển trực quan hoàn chỉnh. |
| **Phase 6: GitHub Auto-Sync & Triển khai 24/7** | Hoàn thiện logic `gh pr create`, comment tóm tắt lên Issue, cấu hình PM2 / Systemd service chạy nền. | Hệ thống tự hành toàn diện từ Issue đến PR. |

---

## 9. RỦI RO KỸ THUẬT VÀ PHƯƠNG ÁN XỬ LÝ (RISKS & MITIGATIONS)

| Rủi ro | Mức độ | Phương án phòng ngừa & Xử lý |
|---|---|---|
| **Tranh chấp Port / Database Test** | Cao | Cấp phát Port động và CSDL riêng biệt cho từng Slot (`slot_1` .. `slot_10`). |
| **Merge Conflict giữa các Task** | Cao | Phân tích `Target Files` để khóa tài nguyên trước khi chạy; tự động rebase và resolve bằng AI trước khi push PR. |
| **Orphan Child Process & Docker rác** | Cao | Bắt buộc `detached: true` gửi `SIGKILL` tới `-PGID`; kích hoạt lệnh `docker compose down -v` khi abort. |
| **Agent chạy vô tận (Infinite Loop)** | Cao | Đặt `hard_timeout` (ví dụ 30 phút); cảnh báo nhấp nháy trên Web Dashboard khi task chạy quá thời lượng dự kiến. |
| **Lộ Token qua Live Logs** | Cao | Bộ lọc Regex phía backend tự động mask các chuỗi nhạy cảm (`ghp_*`, `sk-*`, `Bearer *`) trước khi phát tán qua WebSocket. |

---

## 10. HƯỚNG DẪN CÀI ĐẶT VÀ VẬN HÀNH

### 10.1. Cấu hình biến môi trường (`.env`)
```ini
PORT=3000
HOST=0.0.0.0
JWT_SECRET=your-secure-jwt-secret-key-32-chars
REPO_PATH=/home/vif/tuan-vu/intec-kit
WORKTREES_ROOT=/home/vif/tuan-vu/intec-worktrees
MAX_CONCURRENCY=5
POLL_INTERVAL_SEC=30
GITHUB_REPO=owner/repo-name
OMP_MODEL=deepseek/deepseek-chat

# Cấu hình Sandbox Base Ports
BASE_APP_PORT=4000
BASE_DB_PORT=54320
BASE_REDIS_PORT=63790
```

### 10.2. Khởi chạy
```bash
# Cài đặt thư viện
npm install

# Khởi tạo database
npm run db:push

# Chạy development
npm run dev

# Chạy production nền qua PM2
pm2 start ecosystem.config.js --name "agentdeck"
```
