# Tổng quan dự án `intec-kit`

`intec-kit` (`@fms-software-team/intec-kit`) là công cụ dòng lệnh (CLI), trình điều phối hàng đợi công việc cục bộ và Control Room Web Dashboard phục vụ đội ngũ phát triển làm việc cùng các coding agent (**pi**, **omp**, **codex**, **claude code**) thông qua **Orca** và **openmausbot**.

> **Tham chiếu thực thi:** Hướng dẫn cài đặt, dựng máy mới và bảng lệnh/cờ CLI đầy đủ nằm tại [README.md](../README.md). Danh sách tài nguyên phân phối nằm tại [kit.manifest.json](../kit.manifest.json).

---

## 1. Mục tiêu và 5 khối chức năng hiện hành

Hiện trạng mã nguồn trên `dev` bao gồm 5 khối chức năng đã hoàn chỉnh:

### 1.1 Đồng bộ Kit & Quản lý Agent Harness
- Đồng bộ `skills`, `agents`, `rules` và `extensions` từ repository (hoặc từ gói npm đã đóng gói) vào 4 harness trên máy: `pi` (`~/.pi/agent`), `omp` (`~/.omp/agent`), `codex` (`~/.codex`), `claude` (`~/.claude`).
- Theo dõi sai khác bằng hash trong `.intec-lock.json` tại từng harness root; cài đặt các `piPackages` khai báo trong [kit.manifest.json](../kit.manifest.json) qua `intec setup` / `intec install`.
- Hỗ trợ phát hiện harness (`init`), kiểm tra sai lệch (`status`), cập nhật từ GitHub Packages hoặc `git pull --ff-only` (`update`), tạo skill mới (`new`), gỡ tài nguyên đồng bộ (`remove`) và wizard cài đặt một lần từ đầu (`setup`).

### 1.2 Registry Dự án & Hàng đợi Todo Per-machine
- Đăng ký dự án cục bộ trong `~/.config/intec/projects.yaml` (`intec project add|list|remove|resolve`), gắn alias dự án với `cwd`, `role`, cấu hình `runner:`/`review:`, `verify:` và `capacity:`.
- Hàng đợi brief đã chốt nằm trong `~/.config/intec/todos.yaml` (`intec todo ...`), hỗ trợ:
  - Điều phối song song theo `maxParallel` và ngưỡng tài nguyên máy, khai báo phụ thuộc `--after`, ưu tiên xét trước `--now`.
  - Xác thực lớp 1 (`--verify`) chạy 5 pha lệnh do dự án tự khai báo (`up`, `health`, `seed`, `test`, `down`) trong worktree cùng dọn dẹp container QA gắn nhãn `intec.qa=1` (`todo stack list|reap`).
  - Review hai phiên (`--review`, bật/tắt toàn cục bằng công tắc `defaults.review.enabled`) giữa worker và reviewer trên cùng worktree thông qua trao đổi mail nội bộ.
  - Báo cáo trạng thái (`done`, `failed`, `ask`, `review-agreed`, `review-blocked`) về thread chat **openmausbot** (`--notify-thread`) kèm prompt chân trang cấu hình được một dòng (`defaults.notifyPrompt`).
  - Tối ưu tài nguyên vòng đời agent: dừng agent đã xong việc (opt-in theo dự án qua `runner.stopAfterDone`), ghi nhận `session` để `todo send` resume đúng phiên cũ bằng nonce, và chặn spawn vượt trần `capacity.agent_memory_budget_gb` dựa trên ước lượng RAM từ lịch sử thực tế (`capacity-stats.jsonl`).

### 1.3 Control Room Web Dashboard (`intec web`)
- WebApp quản trị (`React 18` + `Vite` + `Tailwind CSS v4`, thiết kế theo [DESIGN.md](../DESIGN.md)), đóng gói sẵn trong gói npm và phục vụ trực tiếp từ Node HTTP server (mặc định `127.0.0.1:4317`, hỗ trợ LAN `--host 0.0.0.0` và HTTPS tunnel qua `--public-host`).
- Là PWA cài đặt được (`manifest.webmanifest`, `sw.js`, `offline.html`), cập nhật thời gian thực qua SSE (`/api/events`) và cung cấp **AX Parity** (phiên bản Markdown/JSON đồng nhất dữ liệu trang cho agent đọc tại `/api/state.md`, `/api/todos/:id.md`, `/llms.txt`, `?format=md`).
- Kiêm nhiệm chạy nền `intec todo run` định kỳ theo lịch `timer` (`intervalSeconds` và khung giờ `window`) và cài đặt được thành OS service (`systemd` / `launchd` / Windows Task Scheduler).

### 1.4 Pi Runtime Extensions
Ba extension dành riêng cho harness `pi` (khai báo trong [kit.manifest.json](../kit.manifest.json), biên dịch qua [tsconfig.extensions.json](../tsconfig.extensions.json)):
- **`intec-status`** ([extensions/intec-status/](../extensions/intec-status/)) — Ghi trạng thái phiên `pi` đang chạy vào `~/.local/state/intec/runs/<todoId>.json` (hoặc `<todoId>.review-<attempt>.json`) để dashboard và `todo show` đọc mà không cần gọi HTTP.
- **`intec-guard`** ([extensions/intec-guard/](../extensions/intec-guard/)) — Khóa phạm vi ghi file của phiên `pi` trong worktree thuộc todo đó và nhắc nộp báo cáo kết thúc (`report`); tự động no-op khi `pi` chạy ngoài worktree của `intec`.
- **`pi-footer-cache-tps`** ([extensions/pi-footer-cache-tps.ts](../extensions/pi-footer-cache-tps.ts)) — Xuất dữ liệu TTL của prompt-cache và tốc độ sinh token (TPS) lên widget của `pi-footer`.

### 1.5 Bridge `mausbot-orca`
Gói phụ độc lập tại [packages/mausbot-orca/](../packages/mausbot-orca/) đóng vai trò cầu nối watcher-first giữa chat bot **openmausbot** và **Orca** (`submit`, `answer`, `watch`, evidence gate, systemd user unit) cho luồng coordinator bot giao việc trực tiếp từ chat.

---

## 2. Thuật ngữ cốt lõi (Domain Glossary)

| Thuật ngữ | Định nghĩa trong `intec-kit` | Nơi sở hữu |
|---|---|---|
| **Harness** | Công cụ agent cục bộ trên máy nhận tài nguyên từ kit: `pi`, `omp`, `codex`, `claude`. | [src/types.ts](../src/types.ts) |
| **Kit Root (`checkout` vs `package`)** | Nguồn kit đang chạy: ưu tiên checkout git chứa thư mục hiện tại, nếu không thì dùng thư mục package của chính CLI `intec`. | [src/paths.ts](../src/paths.ts) |
| **Lockfile Entry State** | Trạng thái đồng bộ per-agent trong `.intec-lock.json`: `applied`, `missing`, `outdated`, `local-modified`, `extra`, `untracked`. | [src/types.ts](../src/types.ts) |
| **Todo State** | Trạng thái vòng đời của một mục trong `todos.yaml`: `ready`, `dispatching`, `running`, `work-done`, `verify-queued`, `done`, `approved`, `failed`, `blocked`, `cancelled`. | [src/todos.ts](../src/todos.ts) |
| **Verify Run State** | Kết quả thực thi 5 lệnh kiểm thử lớp 1 (`verify:`): `queued`, `running`, `passed`, `failed`, `blocked`. | [src/todos.ts](../src/todos.ts), [src/verify.ts](../src/verify.ts) |
| **Review State & Mail** | Trạng thái hội thoại review 2 phiên (`idle`, `queued`, `running`, `agreed`, `blocked`) gồm tối đa 5 loại thông điệp (`findings`, `question`, `answer`, `fix`, `verdict`). | [src/todos.ts](../src/todos.ts) |
| **Run Record** | File JSON ghi trạng thái sống của phiên agent tại `~/.local/state/intec/runs/<id>.json` (worker) hoặc `<id>.review-<attempt>.json` (reviewer). | [extensions/intec-status/index.ts](../extensions/intec-status/index.ts), [src/dashboard/runs.ts](../src/dashboard/runs.ts) |
| **Capacity & RAM Admission** | Cơ chế kiểm tra ngân sách CPU/disk/port cho `verify:` và ngân sách RAM ước tính (`p90` của 20 mẫu gần nhất trong `capacity-stats.jsonl`) cho agent trước khi spawn mới. | [src/verify.ts](../src/verify.ts), [src/memory.ts](../src/memory.ts), [src/capacity.ts](../src/capacity.ts) |
| **AX Parity** | Nguyên tắc mọi thông tin và trạng thái lọc trên UI của `intec web` đều có đầu ra Markdown/JSON tương ứng cho AI agent tiêu thụ trực tiếp. | [src/dashboard/ax.ts](../src/dashboard/ax.ts) |

---

## 3. Nguyên tắc & Giới hạn thiết kế hiện hành (Invariants & Non-goals)

Các ràng buộc dưới đây là sự thật kiến trúc hiện có trong mã nguồn (không tự ý phá vỡ khi mở rộng tính năng):

1. **Tách biệt trạng thái Per-machine khỏi Repository:** Registry dự án (`projects.yaml`), hàng đợi (`todos.yaml`), config per-máy (`~/.config/intec/config.json`), lịch sử RAM (`capacity-stats.jsonl`) và state chạy (`~/.local/state/intec/`) chứa đường dẫn cá nhân và thông tin máy cục bộ, **không bao giờ** commit vào git repo.
2. **Một nguồn cấu hình Model/Effort duy nhất:** Model và reasoning effort của worker và reviewer được giải quyết theo thứ tự từ `projects.yaml` (`runner:` / `review:`) rồi fallback về `defaults` trong `todos.yaml`. Lệnh `intec todo add` cố ý từ chối cờ `--model` / `--effort` để tránh phân tán cấu hình theo từng todo.
3. **Chỉ `pi` làm runner cho hàng đợi Todo:** Hàng đợi `todos.yaml` hiện ràng buộc runner là `pi` (`ALLOWED_RUNNERS = ['pi']` trong [src/todos.ts](../src/todos.ts)); các harness khác (`omp`, `codex`, `claude`) nhận bộ kit qua `intec install` và vẫn được hỗ trợ trong `agent-resume.ts` ở mức lệnh resume.
4. **Cô lập môi trường qua Worktree & Guard:** Mỗi todo chạy trên worktree riêng do Orca tạo; extension `intec-guard` ngăn phiên worker/reviewer ghi file ra ngoài các worktree được cấp cho todo đó.
5. **Mô hình bảo mật đơn giản (Single-operator):** `intec web` không có hệ thống tài khoản đa người dùng hay RBAC; bảo mật dựa vào một mật khẩu dashboard (hash lưu quyền `0600`), session cookie HMAC, kiểm tra `Host`/`Origin` chặt chẽ (chỉ mở rộng khi khai báo `--public-host`) và chặn `/healthz` lẫn route shutdown nội bộ ngoài loopback.
6. **Cổng dịch vụ xác định trước:** `intec web` mặc định bind `127.0.0.1:4317` và từ chối tự nhảy sang port khác khi port đang bận (để URL của PWA, service và tunnel không bị trôi).
7. **Ngoài phạm vi hiện tại:** Hệ thống **chưa** có linter tích hợp trong repo (`package.json`), chưa có Docker Preview tự build và bảng Kanban/Queue chi tiết (đang được đặc tả tại [docs/specs/ik-25-preview/](specs/ik-25-preview/)).
