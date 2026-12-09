# AGENTDECK: BẢNG CHECKLIST VẤN ĐỀ ĐÃ GIẢI QUYẾT & ĐỀ XUẤT MỞ RỘNG TƯƠNG LAI

- **Dự án:** AgentDeck (Autonomous Agent Worker WebApp & Realtime Monitor)
- **Tài liệu tham chiếu:** [docs/AGENT_WORKER_PROJECT_SPEC.md](file:///home/vif/tuan-vu/intec-kit/docs/AGENT_WORKER_PROJECT_SPEC.md)
- **Ngày lập:** 2026-09-26
- **Trạng thái:** Kế hoạch cơ sở + Định hướng mở rộng (Baseline & Future Vision)

---

## PHẦN 1: CHECKLIST CÁC VẤN ĐỀ ĐÃ GIẢI QUYẾT TRONG KẾ HOẠCH HIỆN TẠI

Bảng checklist dưới đây tổng hợp toàn bộ các bài toán kỹ thuật cốt lõi đã được thiết kế kiến trúc và đưa vào kế hoạch thực thi trong tài liệu đặc tả dự án:

### 1. Quản lý Task & Tự động hóa Quy trình (Task Lifecycle)
- [x] **Tránh AI lạc đề / Ảo giác kiến trúc**: Áp dụng nguyên tắc *Human-in-the-loop Planning*, bóc tách cấu trúc Markdown từ GitHub Issue (`Target Files`, `Phases`, `Acceptance Criteria`).
- [x] **Tránh trùng lặp task giữa các worker (Race Condition)**: Sử dụng Optimistic Locking qua GitHub Labels (`status:ready-for-agent` ➔ `status:in-progress`) kết hợp gán bot assignee.
- [x] **Đóng gói kết quả tự động**: Tự động commit chuẩn *Conventional Commits*, push branch độc lập và mở Pull Request (`Fixes #<id>`), cập nhật tiến độ ngược lại Issue.

### 2. Cô lập Môi trường Mã nguồn (Source Isolation)
- [x] **Tránh tắc nghẽn & làm bẩn working tree chính**: Ứng dụng **Git Worktree**, mỗi task chạy trong thư mục vật lý độc lập (`/worktrees/issue-<id>`).
- [x] **Tối ưu thời gian tải package (Dependency Caching)**: Tự động symlink `node_modules` hoặc dùng shared cache từ repo chính, không tốn thời gian chạy lại `npm install`.
- [x] **Tự động dọn dẹp rác ổ đĩa**: Cơ chế `git worktree remove --force` và `git worktree prune` khi task kết thúc hoặc bị hủy.

### 3. Phân bổ & Kiểm soát Tiến trình (Execution & Process Control)
- [x] **Tùy biến sâu công cụ AI**: Tích hợp CLI **`omp`** (OpenCode / Oh My Prompt) làm engine mặc định, hỗ trợ cấu hình prompt TDD, linh hoạt chọn model (`deepseek`, `qwen`, `claude`).
- [x] **Điều phối tải đồng thời (Concurrency Control)**: Sử dụng Semaphore điều phối mặc định **5 slots** chạy song song (hỗ trợ tùy biến linh hoạt từ 1 - 10 slots).
- [x] **Triệt tiêu Zombie / Orphan Processes khi ngắt task**: Khởi tạo tiến trình với cờ `detached: true` để tạo Process Group độc lập, cho phép ngắt toàn bộ cây tiến trình con (compiler, git, test runner) bằng `process.kill(-pgid, 'SIGKILL')`.
- [x] **Tránh vòng lặp vô tận (Infinite Loop / Token Burn)**: Thiết lập `hard_timeout` tự động hủy bỏ task nếu vượt quá thời gian tối đa cho phép.
- [x] **Trả RAM khi agent đã xong việc**: Với dự án bật `runner.stopAfterDone`, quest dừng agent sau `idleGraceSec` khi todo `done`, review đã kết luận, agent không `working`, người dùng không chờ trả lời và worktree sạch. Việc dừng đóng terminal rồi `SIGTERM`/`SIGKILL` cả cây tiến trình (MCP, build con) nhận diện qua `ORCA_TERMINAL_HANDLE`.
- [x] **Resume đúng phiên khi giao thêm việc**: Ghi lại file phiên pi của worker theo nonce trong tin nhắn đầu tiên (không chọn "file mới nhất" vì worktree có cả session reviewer/fixer), rồi `todo send` mở lại đúng phiên đó với `pi --session <file>` và fallback về launch phiên mới khi không resume được.
- [x] **Trần RAM cho agent**: `capacity.agent_memory_budget_gb` cộng dồn RAM ước tính (p90 của 20 mẫu thực tế trong `capacity-stats.jsonl`, mặc định theo agent) của worker và reviewer; vượt trần thì todo ở lại `verify-queued` hoặc review chờ, không spawn thêm.

### 4. Giải quyết Xung đột Mã nguồn (Git Merge Conflict Prevention)
- [x] **Phòng ngừa xung đột từ đầu (File Ownership Locking)**: So sánh danh sách `Target Files` của task mới với các task đang chạy. Nếu trùng file cốt lõi (như `schema.prisma`, `routes.ts`), tự động giữ task ở hàng đợi, không cho chạy song song.
- [x] **Tự động giải quyết conflict khi merge (Auto-Rebase & AI Resolver)**: Chạy `git rebase origin/main` trước khi push PR; nếu có conflict nhẹ, tự động kích hoạt subagent OMP giải quyết conflict và verify lại bằng test suite.

### 5. Cô lập Dữ liệu & Container (DB / Docker Sandbox)
- [x] **Tránh tranh chấp CSDL test (Data Collision)**: Cấp phát Database biệt lập cho từng slot (`test_db_slot_1` .. `test_db_slot_10`), tự động reset DB trước khi chạy test.
- [x] **Tránh xung đột cổng mạng (Port Collision)**: Cơ chế Dynamic Port Allocation (Slot 1 dùng port 4001/54321, Slot 2 dùng port 4002/54322,...).
- [x] **Cô lập toàn diện môi trường dịch vụ (Docker Compose Sandbox)**: Khởi tạo container theo namespace slot (`agent_slot_<index>`), tự động `docker compose down -v` dọn dẹp sạch khi kết thúc.

### 6. Giám sát & Quản trị Trực quan (Web Dashboard & Security)
- [x] **Giám sát thời gian thực (Visibility)**: Giao diện Web tương tự DSH / Celery Flower, hiển thị trạng thái từng slot, thời lượng live timer (`hh:mm:ss`).
- [x] **Live Terminal Streaming**: Stream `stdout`/`stderr` giữ nguyên mã màu ANSI qua WebSocket, render mượt mà bằng thư viện `@xterm/xterm`.
- [x] **Kill Switch tức thì trên Web**: Nút bấm ngắt khẩn cấp kèm hộp thoại xác nhận trên UI.
- [x] **Bảo mật truy cập**: Bảo vệ API và WebSocket bằng **JWT Authentication** (Bearer Token).
- [x] **Số liệu dung lượng sống**: `GET /api/capacity` và event `capacity` trên SSE trả RAM máy (MemTotal/MemAvailable + PSI `some avg10`), RSS thực của từng agent, ước lượng và trần ngân sách; lấy mẫu tối đa 5 giây một lần, không lộ đường dẫn hay command line.

---

## PHẦN 2: ĐỀ XUẤT CÁC VẤN ĐỀ CÓ THỂ GIẢI QUYẾT KHI MỞ RỘNG TRONG TƯƠNG LAI

Khi hệ thống đã hoạt động ổn định ở quy mô cơ sở, việc mở rộng thêm các tính năng nâng cao dưới đây sẽ biến AgentDeck thành một nền tảng **Autonomous Software Engineering Platform** toàn diện:

```mermaid
flowchart LR
    subgraph Intake["1. Giai đoạn Tiếp nhận"]
        F1["💡 AI Plan Drafter: Hỗ trợ con người lập plan từ ý tưởng thô"]
        F2["🔒 SAST & Security Guard: Quét leak secret trước khi code"]
    end

    subgraph Execution["2. Giai đoạn Thực thi"]
        F3["💬 Interactive Pair-Programming: Can thiệp stdin qua Web"]
        F4["🌐 Multi-Repo & Monorepo: Xử lý task liên repository"]
        F5["🖥️ Visual Regression Sandbox: Playwright E2E & Snapshot Diff"]
    end

    subgraph Verification["3. Giai đoạn Thẩm định"]
        F6["🔄 Self-Healing CI Loop: Tự sửa code khi CI báo đỏ"]
        F7["📊 Token & Cost Intelligence: Thống kê $ / ROI theo Model"]
        F8["☁️ Distributed Runner Nodes: Mở rộng cụm Worker phân tán"]
    end

    Intake --> Execution --> Verification
```

---

### 1. Trợ lý Lập kế hoạch Tự động (AI Pre-Planning & Spec Refiner)
- **Bài toán:** Con người mất nhiều thời gian để viết chi tiết `Target Files`, `Phases`, `Acceptance Criteria` cho từng issue.
- **Khả năng giải quyết:**
  - Kỹ sư chỉ cần tạo một issue ngắn gọn với 2 dòng user story.
  - Một Agent Planner chuyên trách sẽ tự động phân tích codebase hiện tại, đề xuất sẵn bản thảo Markdown (gồm file cần sửa, rủi ro, test case) và comment vào Issue.
  - Con người chỉ cần bấm **"Approve"** hoặc chỉnh sửa 10% nội dung để kích hoạt worker.

### 2. Tự sửa lỗi CI/CD Sau khi Tạo PR (Self-Healing CI Loop)
- **Bài toán:** Sau khi tạo PR, GitHub Actions CI chạy toàn bộ test suite trên cloud có thể phát hiện lỗi tích hợp hoặc linting mà môi trường local chưa thấy.
- **Khả năng giải quyết:**
  - Hệ thống lắng nghe Webhook `check_run.completed` từ GitHub Actions.
  - Nếu CI báo đỏ (`failure`), worker tự động checkout lại branch của PR, phân tích log lỗi từ GitHub CI, chạy OMP để fix bug và push commit bổ sung cho đến khi CI xanh 100%.

### 3. Chế độ Lập trình Cặp Tương tác Trực tiếp (Interactive Web Terminal / Pair Programming)
- **Bài toán:** Hiện tại giao diện terminal xterm.js chỉ là chế độ "xem log thụ động" (Read-only). Khi Agent gặp câu hỏi phân vân cần người quyết định, task có thể bị dừng hoặc timeout.
- **Khả năng giải quyết:**
  - Biến cửa sổ xterm.js thành **Terminal 2 chiều (Bidirectional PTY)**.
  - Khi Agent dừng lại hỏi lựa chọn (ví dụ: *"Bạn muốn chọn cấu hình A hay B?"*), kỹ sư có thể gõ phản hồi trực tiếp ngay trên Web để điều hướng Agent mà không cần mở terminal máy chủ.

### 4. Kiểm thử Giao diện & So sánh Trực quan (E2E Visual Regression Sandbox)
- **Bài toán:** Với các task liên quan đến Frontend / UI, unit test xanh chưa chắc giao diện đã hiển thị đúng hoặc đẹp mắt.
- **Khả năng giải quyết:**
  - Tích hợp **Headless Playwright** vào trong Docker Sandbox.
  - Sau khi code xong giao diện, agent tự động khởi chạy app web nội bộ, chụp ảnh màn hình (screenshot) các trang bị ảnh hưởng.
  - Tạo bảng so sánh ảnh Trước / Sau (Before vs After Visual Diff) và đính kèm trực tiếp vào nội dung Pull Request để reviewer duyệt bằng mắt chỉ trong 3 giây.

### 5. Hỗ trợ Monorepo và Nhiều Repository Cùng Lúc (Multi-Repo Orchestration)
- **Bài toán:** Một tính năng lớn thường đòi hỏi sửa đổi đồng thời trên nhiều repo (ví dụ: `backend-api`, `frontend-web`, và `shared-proto`).
- **Khả năng giải quyết:**
  - Mở rộng Worktree Manager để hỗ trợ quản lý liên repo (Multi-worktree link).
  - Tự động tạo các branch tương ứng trên cả 3 repository và liên kết chéo các Pull Request với nhau qua metadata issue.

### 6. Quản trị Chi phí & Đánh giá Hiệu năng Model (Cost & ROI Analytics)
- **Bài toán:** Quản lý ngân sách token khi nhiều kỹ sư cùng tạo task cho hệ thống chạy song song.
- **Khả năng giải quyết:**
  - Tích hợp module đo đạc số lượng prompt/completion token tiêu thụ của từng task.
  - Dashboard hiển thị biểu đồ: Chi phí quy đổi ra USD ($), thời gian thực thi trung bình, tỉ lệ task hoàn thành thành công ngay lần đầu (First-pass Success Rate) phân loại theo Model (DeepSeek-V3 vs Claude-3.5-Sonnet vs Qwen-2.5-Coder).
  - Tự động gợi ý: Task nào nên dùng model rẻ, task nào cần model cao cấp.

### 7. Quét Bảo mật & Rà soát Lỗ hổng Trước khi Mở PR (Automated Pre-PR SAST Guard)
- **Bài toán:** Nguy cơ code do AI sinh ra vô tình chứa lỗ hổng bảo mật (SQL Injection, XSS, Hardcoded Secret/Token).
- **Khả năng giải quyết:**
  - Trước khi commit và push, worker tự động chạy một phase quét bảo mật bằng các công cụ mã nguồn mở nhẹ (TruffleHog, Semgrep).
  - Nếu phát hiện secret bị lộ hoặc mã nguồn vi phạm tiêu chuẩn OWASP, chặn push và yêu cầu agent refactor ngay tại local worktree.

### 8. Kiến trúc Cụm Phân tán (Distributed Cluster Runner Nodes)
- **Bài toán:** Khi quy mô đội ngũ tăng lên, 1 máy chủ đơn lẻ không đủ CPU/RAM để chạy đồng thời 20–50 Docker containers và nhiều worktree nặng.
- **Khả năng giải quyết:**
  - Tách kiến trúc thành **AgentDeck Control Plane (Master)** và nhiều **Worker Nodes (Runners)**.
  - Sử dụng hàng đợi phân tán (Redis / RabbitMQ). Control Plane chỉ làm nhiệm vụ quản lý Web UI, nhận task từ GitHub và bắn job tới các server worker rảnh rỗi trong mạng nội bộ.

---

## TỔNG KẾT BẢNG SO SÁNH GIAI ĐOẠN

| Tiêu chí | Giai đoạn Hiện tại (Baseline) | Giai đoạn Mở rộng (Future Vision) |
|---|---|---|
| **Lập kế hoạch** | 100% do con người viết trên Issue | Con người + AI Pre-planning Copilot |
| **Môi trường chạy** | Single Server (5-10 slots), Docker Sandbox | Distributed Cluster (Hàng chục runner nodes) |
| **Tương tác trên Web** | Giám sát thụ động + Nút Ngắt Khẩn Cấp | Tương tác 2 chiều (Bidirectional Web PTY) |
| **Kiểm thử nghiệm thu** | Unit Test, Integration Test cơ bản | Full E2E Visual Diff + Self-Healing CI Loop |
| **Độ phủ dự án** | 1 Repository tại 1 thời điểm | Monorepo / Multi-repository liên kết chéo |
| **An toàn mã nguồn** | Git Lock + Auto Rebase | File Lock + SAST / Secret Scanner tự động |
