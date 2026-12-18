# Tài liệu Đặc tả Yêu cầu Phần mềm (SRS) — IK-25: Docker Preview Tự Build & Verify qua UI/API (v5)

- **Mã ticket:** IK-25 (phân kỳ thành **IK-25a** và **IK-25b**; tác vụ lint nội bộ tách sang **IK-28**; chạy thí điểm thật trên `demo-web` thuộc **IK-26**)
- **Dự án:** `intec-kit`
- **Ngày lập:** 2026-12-09
- **Nguồn sự thật duy nhất:** `analysis-261209-docker-preview.md` (bản chốt v5, §1–§16, 83 mã yêu cầu: `R-D1`…`R-D42`, `R-V1`…`R-V27`, `R-PV-01`…`R-PV-14`)
- **Trạng thái:** Chờ PO duyệt để làm cơ sở giao worker (IK-25a trước, IK-25b xếp tầng sau khi IK-25a hoàn tất)

> **CẢNH BÁO DỮ LIỆU TEST:** Mọi môi trường preview dùng cơ sở dữ liệu dùng chung là **dữ liệu test, không phải môi trường thật**. Dữ liệu được gắn tiền tố `ik<todo>r<vòng>-`; hệ thống chỉ seed và tuyệt đối không migrate/reset schema.

---

## 1. Mục tiêu, phạm vi và định nghĩa

### 1.1 Mục tiêu
1. **Loại bỏ hoàn toàn phụ thuộc Coolify** trên PR #34 trước khi merge: thay thế provider Coolify bằng provider **Docker tự build trực tiếp trên máy host** của `intec-kit`, gỡ webhook và màn hình cài đặt Coolify.
2. **Đạt mục tiêu cốt lõi của PO (verify khép kín):** mọi agent khác (hoặc PO) có thể **tự verify lại đúng tính năng vừa hoàn thành ngay qua giao diện web hoặc HTTP API/CLI của chính `intec`** — không cần hỏi PO và không cần mở worktree.
3. **Kiểm soát chặt tài nguyên và bề mặt bảo mật trên host dùng chung:** cô lập container untrusted, áp trần 4 tầng tài nguyên (bao gồm trần cứng 10 GB RAM bằng systemd slice `intec-preview.slice`), giữ ổn định cho worker các dự án khác chạy cùng máy.
4. **Chuẩn hóa vận hành qua 5 chiều:** vòng đời 13 trạng thái + audit journal, quản lý tài nguyên & capacity một mối, bảng Kanban web, quản trị hàng đợi (Queue), và cổng Lint trước build.

### 1.2 Phạm vi áp dụng (In-Scope)

Phạm vi được phân kỳ thành **2 todo độc lập, 2 nhánh riêng, mở PR xếp tầng** (Quyết định §15.2 #7 & §15.6):

| Phân kỳ | Nhánh & PR | Phạm vi yêu cầu | Đầu ra chính |
|---|---|---|---|
| **IK-25a** (bắt buộc trước) | `feat/ik-25a-docker-preview` → PR base `dev` | `R-D1`…`R-D42`, `R-V1`…`R-V10`, `R-V18`, `R-V20`, `R-V22`…`R-V27`, `R-PV-01`…`R-PV-14`, ràng buộc §16 (`intec-preview.slice` 10 GB + dọn `coolify-proxy`/`coolify-sentinel`) | Provider Docker tự build, proxy Caddy + basic auth, lifecycle projection + journal, capacity 4 tầng, lint gate repo đích, hợp đồng verify (`verify:` YAML, evidence, `/healthz`, `x-intec-image-digest`), HTTP API (`schemaVersion: "1"`), CLI (`preview plan`, `todo show --json`, `stack list/reap`), gỡ Settings Coolify + thêm route log & nút "Mở preview", tài liệu `docs/previews.md`, `docs/api.md`, skill `ik-preview-onboarding`. Mở khoá cho IK-26. |
| **IK-25b** (sau khi 25a xanh build/test + review) | `feat/ik-25b-kanban-queue` cắt từ nhánh 25a → **PR xếp tầng** base nhánh 25a (retarget về `dev` sau khi 25a merge) | `R-V11`…`R-V17`, `R-V19` | Bảng Kanban 7 cột (360 px, SSE, bộ lọc), màn Queue (vị trí chờ, slot, ETA, pause/resume/cancel/retry/priority), panel Capacity (gồm mức dùng `intec-preview.slice`), tài liệu `docs/kanban.md`. Không sửa hành vi preview đã chốt ở 25a. |

**Các phần giữ nguyên so với PR #34 (không phụ thuộc provider):**
- Substate `preview?`, vòng test/sửa tối đa `maxTestRounds` (mặc định 3).
- AI tester (agent mới, cùng worktree, 1 tester/`testBackend`), smoke probe, `verdict.md` + header, cơ chế kiểm bằng chứng (`evidence`), tiền tố dữ liệu `ik<todo>r<vòng>-`, `inconclusive` không tiêu vòng.
- Review 2 phiên trên worktree + công tắc tổng `defaults.review.enabled`, notify tiếng Việt, file tài khoản test quyền `0600`.

**Các phần bỏ hẳn so với PR #34:**
- Adapter HTTP Coolify, `coolify.json`, `coolify-events.json`, màn hình Settings "Coolify connection", route `POST /hooks/coolify/<token>`, event store webhook, polling deployment, quy tắc "SHA khớp deployment Coolify", trường `deploymentUuid`/`beDeploymentUuid`, substate `pr-draft`, bước `gh pr ready`.
- Toàn bộ unit/integration test của provider Coolify bị xoá cùng code; **không** dùng con số "845 test cũ" làm bằng chứng cho provider Docker.

**Các quyết định PO đã chốt (ràng buộc kiến trúc):**
- **Q1:** Chỉ push và mở PR **Ready** khi test AI và review 2 phiên đều đạt; bỏ `pr-draft` và `gh pr ready`; review đọc diff trên worktree; rebase lên `dev` trước push; CI đỏ quay về worker bằng ngân sách riêng, không tiêu vòng test.
- **Q2:** Bảo vệ link preview bằng **basic auth trên proxy**, một tài khoản dùng chung, mật khẩu lưu file `0600`; link gửi PO/notify không chứa `user:pass`; tester nhận credential qua biến môi trường.
- **Q3:** `intec` chỉ seed dữ liệu test có tiền tố `ik<todo>r<vòng>-`, **không** migrate/reset DB; lệch schema ⇒ `inconclusive` (không tiêu vòng).
- **Quyết định v5-a (§15.2 #7):** 25b tách nhánh riêng và mở PR xếp tầng trên nhánh 25a (đúng quy tắc 1 todo ↔ 1 nhánh ↔ 1 PR).
- **Quyết định v5-b (§15.2 #4):** Lint nội bộ cho chính repo `intec-kit` (`R-V21`) tách sang ticket riêng **IK-28**, nằm ngoài phạm vi 25a/25b.
- **Quyết định v5-c (§16):** Preview vẫn chạy Docker trực tiếp trên máy host (không dùng Cua sandbox); đặt trần RAM 10 GB bằng systemd slice `/etc/systemd/system/intec-preview.slice` và `--cgroup-parent=intec-preview.slice`.

### 1.3 Ngoài phạm vi (Out-of-Scope)
- Dời `demo-be`/PostgreSQL/Redis khỏi Coolify và gỡ hoàn toàn Coolify khỏi máy (thuộc **IK-26/ops**; lưu ý IK-25a vẫn có bước dừng/xoá container `coolify-proxy`, `coolify-sentinel` và network của chúng để tránh tranh cổng 80/443/9543, không xoá dữ liệu Coolify).
- Chạy thí điểm thực tế trên `demo-web` (đo thời gian build thật, delta đĩa, tạo credential Mongo read-only thực tế, probe mạng thật — thuộc **IK-26**).
- Thêm linter, script `npm run lint`, bước lint trên CI cho chính repo `intec-kit` (`R-V21` → chuyển sang **IK-28**).
- Hệ thống tài khoản đa người dùng, phân quyền theo vai trò (RBAC), token có scope riêng cho PO.
- Preview nhiều repository trong cùng một task; ứng dụng chạy bằng `docker-compose`; remote Docker build; thay Caddy bằng reverse proxy khác; chạy preview trong Cua sandbox.
- Migrate cấu hình tự động từ `coolify:` sang `preview:` (chưa merge lên `dev`/`main`, chỉ từ chối và in hướng dẫn chuyển đổi).

### 1.4 Định nghĩa cốt lõi
- **Preview:** Một bản dựng Docker độc lập được build từ đúng snapshot commit (`git archive <head-sha>`) của một todo trên dự án có khai báo khối `preview:`, chạy trong container bị hạn chế đặc quyền trên máy host dưới `intec-preview.slice`, kết nối tới `backendNetwork` đã cấu hình và chỉ được truy cập qua một reverse proxy Caddy HTTPS duy nhất (cổng mặc định `9543`) có bảo vệ basic auth.
- **Verify lại bằng UI/API:** Khả năng để AI tester, PO hoặc một agent bất kỳ kiểm chứng độc lập một tiêu chí nghiệm thu (AC) thông qua: (a) truy cập trực tiếp ứng dụng preview qua giao diện web (`type: ui`) hoặc gọi HTTP endpoint (`type: api`) có đối chiếu header `x-intec-image-digest` / `/healthz`, và (b) truy vấn trạng thái, bằng chứng (`verdict.md`), thông tin vòng đời/tài nguyên qua Dashboard Web, HTTP API (`/api/todos/:id`, `/api/queue`, `/api/capacity`) hoặc CLI (`intec todo show <id> --json`) mà không phải đọc trực tiếp worktree hay hỏi lại PO.

### 1.5 Vị trí bắt buộc hiển thị cảnh báo dữ liệu test
Theo §14.4 (`R-D34`, `R-D37`), thông điệp **"dữ liệu test, không phải môi trường thật"** phải xuất hiện tại đủ **6 vị trí**:
1. Đầu tài liệu `docs/previews.md`.
2. Mục Seed trong `docs/previews.md`.
3. Khối mô tả preview trong `README.md`.
4. Step 3 của skill `ik-preview-onboarding`.
5. Badge trên thẻ preview trong Dashboard Web.
6. Header `db_state: shared` trong `verdict.md`.

---

## 2. Actors & hệ thống tham gia

### 2.1 Nguyên tắc xác thực & không phân quyền theo vai
- **Không có phân quyền theo vai (No RBAC / No Role):** Dashboard `intec` hiện chỉ sử dụng **một mật khẩu dùng chung cho mỗi máy** (`src/dashboard/auth.ts`). Mọi phiên đã đăng nhập hợp lệ đều có quyền thực hiện tất cả các hành động queue (`pause`, `resume`, `cancel`, `retry`, `approve`, `send`, đổi ưu tiên) và mở preview.
- **Mục đích của trường `actor`:** `actor` là enum `queue | cli | dashboard | bot:<name>` được ghi vào `preview-journal.jsonl` **chỉ để truy vết (audit)**, tuyệt đối **không** dùng làm điều kiện chặn quyền.
- **Mục đích của Basic Auth trên Proxy:** Bảo vệ endpoint preview bằng **một tài khoản dùng chung** (mật khẩu lưu file `0600`) để chặn truy cập trái phép trên mạng LAN; không tách tài khoản theo vai người dùng.

### 2.2 Danh sách Actors và Thành phần hệ thống

| Actor / Hệ thống | Vai trò & Trách nhiệm | Tương tác chính |
|---|---|---|
| **PO (Product Owner)** | Phê duyệt kế hoạch onboarding (`intec preview plan`), xem Kanban/Queue/Capacity, mở link preview qua nút "Mở preview" trên Dashboard, thực hiện hành động queue, review/merge PR. | Dashboard Web (1 mật khẩu chung), Notify (tiếng Việt), GitHub PR. |
| **Worker** | Agent lập trình làm việc trên worktree của todo: sửa code, commit sạch, sửa lỗi khi lint/test/review/CI không đạt. **Code worker tạo ra được xem là untrusted.** | Worktree git, nhận phản hồi log lỗi từ Queue. Không tự push (khi chạy dưới luồng điều phối). |
| **Queue (Intec Orchestrator)** | Điều phối vòng đời todo, duy trì `todos.yaml` (source of truth), ghi `preview-journal.jsonl`, kiểm tra preflight (worktree, đĩa, `verify:` spec), cấp phát slot (`worker`, `previewBuild`, `testBackend`), chạy lint gate, gọi Docker build/run/reap, điều phối seed/smoke/tester/review/rebase/push/PR/CI, thu thập `docker stats`. | `todos.yaml`, `preview-journal.jsonl`, Docker daemon, Git/GitHub CLI, Proxy config. |
| **AI Tester** | Agent kiểm thử chạy ở phiên độc lập (cùng worktree, 1 tester/`testBackend`), thực thi các tiêu chí `type: api` và `type: ui`, tin CA nội bộ của Caddy, đối chiếu `x-intec-image-digest`/`/healthz`, tạo bằng chứng (`evidence/`) và ghi `verdict.md`. | Proxy HTTPS (qua env `QA_BASE_URL`, `QA_USERNAME`, `QA_PASSWORD`), `verdict.md`, `evidence/`. |
| **Proxy (Caddy)** | Một container Caddy duy nhất trên host, publish duy nhất cổng `proxyPort` (mặc định `9543`), cấp TLS nội bộ (`tls internal`), thực thi basic auth, định tuyến theo hostname preview tới container đích, chèn header `x-intec-image-digest` từ nhãn container. | Mạng LAN / Tester / PO ↔ Container preview qua mạng nội bộ Docker. |
| **Dashboard (Web UI + HTTP API)** | Cung cấp giao diện Web (Kanban 7 cột, màn Queue, panel Capacity, xem build log theo `todo id`, nút "Mở preview") và HTTP API (`/api/queue`, `/api/todos`, `/api/todos/:id`, `/api/capacity`, `/api/state`, `/api/events` SSE). | Phục vụ PO và Agent ngoài; đọc `todos.yaml`, `preview-journal.jsonl`, ring `docker stats`, file mật khẩu/log `0600` phía server. |
| **Agent ngoài (Consumer)** | Các bot/agent khác (PM bot, QA bot, v.v.) cần tự verify tính năng vừa làm mà không mở worktree. | Gọi HTTP API (`GET /api/todos/:id`, `/api/queue`, `/api/capacity`), CLI (`intec todo show <id> --json`), `curl -u` tới URL preview và đọc `verdict.md`. |

### 2.3 Ranh giới tin cậy (Trust Boundary)
Code do Worker viết (bao gồm `Dockerfile`, ứng dụng web/API, script) được xem là **untrusted**:
- Không được chạy ở chế độ privileged, không bind-mount host, không dùng `--network host`, không publish cổng trực tiếp ra host.
- Vì container preview nối vào `backendNetwork` dùng chung với backend/DB test, kết nối Mongo **bắt buộc** dùng credential read-only; seed chỉ thao tác trên bản ghi có tiền tố `ik<todo>r<vòng>-`.
- Build context được trích từ `git archive <head-sha>` vào thư mục tạm cô lập, ngăn rò rỉ `.git`, `.env*` hoặc file nhạy cảm trên host vào image.

---

## 3. Yêu cầu chức năng (5 nhóm theo yêu cầu PO)

### 3.1 Nhóm 1: Vòng đời (Lifecycle) & Luồng xử lý Preview

#### 3.1.1 Kiến trúc máy trạng thái 13 state (Projection)
- Hệ thống định nghĩa **13 trạng thái vòng đời** duy nhất trong module `preview-lifecycle`:
  `queued`, `running`, `linting`, `fixing`, `building`, `starting`, `testing`, `reviewing`, `pr_open`, `ready`, `blocked`, `merged`, `cancelled`.
- **Một nguồn sự thật duy nhất:** Trạng thái vòng đời là **hàm dẫn xuất (projection)** từ `todos.yaml` (`state`, `run.phase`, `preview`), **không** lưu một kho trạng thái thứ hai.
- **`preview-journal.jsonl` chỉ là audit log append-only:** mọi chuyển trạng thái hợp lệ ghi bản ghi `{todo, from, to, at, actor, reason, round}` đồng thời cập nhật `todos.yaml`. Nếu sửa tay hoặc xoá `preview-journal.jsonl`, API/CLI vẫn tính đúng trạng thái hiện hành từ `todos.yaml`.
- **Đọc chịu lỗi (tolerant read):** khi đọc trạng thái lạ trong `todos.yaml` hoặc journal, hệ thống không làm mất todo hay crash queue.
- **Bảo toàn chuyển trạng thái (`R-V2`):** chuyển trạng thái sai thứ tự phải bị từ chối rõ ràng kèm lý do (không bỏ qua im lặng); chuyển lặp (idempotent) với cùng khoá dedupe `(todo, from, to, round, actor)` không ghi thêm bản ghi trùng.
- **Đường thoát và huỷ (`§15.2 #1`):** hỗ trợ chuyển `blocked → queued` khi retry/unblock và chuyển sang `cancelled` từ **mọi trạng thái trừ `merged`**.
- **Đo thời lượng từng pha (`R-V3`):** `run.preview` lưu mốc `startedAt` và `endedAt` cho từng pha (`queue`, `lint`, `build`, `start`, `test`, `fix`, `review`, `ci`); thời lượng là hiệu số hai mốc, không đếm lại khi đọc.

> **[GAP-01]** `analysis-261209-docker-preview.md` chốt lifecycle là hàm dẫn xuất từ `(state, run.phase, preview)` trong `todos.yaml` nhưng chưa liệt kê bảng ánh xạ tường minh từng tổ hợp giá trị `(state, run.phase, preview.*)` sang đủ 13 state (`linting`, `building`, `starting`, `testing`, `fixing`, `reviewing`, `pr_open`, `ready`, `merged`, `blocked`, `cancelled`).
> **Đề xuất:** Chuẩn hóa bảng ánh xạ 1-1 từ `state` (`queued|running|blocked|done|cancelled`) × `run.phase` (`worker|linting|fixing|building|starting|testing|reviewing|pr_open|ready|merged`) sang `PreviewState` trong `src/preview-lifecycle.ts` trước khi worker code 25a.

> **[GAP-02]** Sau khi bỏ webhook Coolify, v5 chưa định nghĩa cơ chế tự động phát hiện PR đã được merge (`ready → merged`) hoặc PR bị đóng (`ready/pr_open → blocked · pr-closed`), bao gồm chu kỳ poll `gh pr view` và hành vi khi gọi `gh` lỗi liên tiếp.
> **Đề xuất:** Dùng vòng poll `gh pr view --json state,mergedAt` theo chu kỳ cấu hình (mặc định 5 phút) cho các todo ở `pr_open`/`ready`; nếu lỗi API GitHub 3 lần liên tiếp thì giữ nguyên trạng thái + cảnh báo, không tự dọn preview.

#### 3.1.2 Bảng Trạng thái × Tài nguyên (`R-PV-01`)

| Trạng thái | Container preview | Image vòng hiện tại / trước | Build log (0600) | Proxy route | Dữ liệu seed (`ik<todo>r<vòng>-`) | Slot đang giữ |
|---|---|---|---|---|---|---|
| `queued` | Không | Không (hoặc giữ vòng trước nếu retry) | Không | Không | Không | Không (chờ `worker`) |
| `running` | Không (hoặc cũ nếu đang chạy lại) | Không / cũ | Không / cũ | Không / cũ | Không / cũ | `worker` |
| `linting` | Không | Không / cũ | Không / cũ | Không / cũ | Không / cũ | Không (`previewBuild` chưa cấp) |
| `fixing` | Giữ để kiểm tra hoặc dọn trước rebuild (`R-D19`) | Giữ hiện tại + trước | Giữ | Giữ nếu container còn | Giữ | `worker` |
| `building` | Container cũ bị `rm -f` trước khi run mới (`R-D19`) | Đang build tag mới; giữ vòng trước | Đang ghi | Giữ cũ đến khi swap hoặc chưa có | Giữ cũ | `slots.previewBuild` + `cpu_budget` |
| `starting` | Mới tạo, đang healthcheck + seed + smoke | Mới + vòng trước | Đã xong | Swap/tạo 1 route duy nhất (`R-PV-03`) | Seed chạy sau up, trước smoke (`R-PV-08`) | Không giữ `previewBuild` |
| `testing` | Đang chạy | Mới + vòng trước | Giữ | Hoạt động | Đang dùng | `testBackend` (tester slot) |
| `reviewing` | Đang chạy (giữ sau PASS) | Mới + vòng trước | Giữ | Hoạt động | Giữ (`R-PV-10`) | Slot review (nếu có) |
| `pr_open` | Đang chạy | Mới + vòng trước | Giữ | Hoạt động | Giữ (`R-PV-10`) | Không (chờ CI) |
| `ready` | Giữ tới khi merge hoặc PR đóng (`R-D21`, `R-V4`) | Giữ hiện tại + trước | Giữ | Hoạt động | Giữ (`R-PV-10`) | Không |
| `blocked` | Giữ `previewKeepHours` (mặc định 4 giờ) rồi dọn (`R-D21`, `R-V4`); riêng `pr-closed` dọn ngay (`R-D31`) | Giữ đến hết TTL 4h, khi dọn giữ theo chính sách hoặc xoá hẳn khi kết thúc | Giữ đến lúc dọn preview (`R-D25`) | Giữ đến lúc dọn preview | Giữ đến lúc dọn preview | Không (đã nhả mọi slot) |
| `merged` | Đã dọn (`rm -f`) | Đã dọn | Đã xoá (`R-D25`) | Đã gỡ | Đã dọn / hết hiệu lực | Không |
| `cancelled` | Đã dọn (`rm -f`; nếu đang build thì kill ≤ 30s — `R-D20`) | Đã dọn | Đã xoá (`R-D25`) | Đã gỡ | Đã dọn | Không (nhả ngay) |

#### 3.1.3 Luồng xử lý đầu-cuối (Build → Run → Proxy → Seed → Test → Review → Push/PR → CI)
1. **Preflight & Build (`R-D1`…`R-D7`, `R-D39`):**
   - Kiểm tra điều kiện `--after <backend>`: backend chưa up ⇒ không gọi `docker build` (`R-D39`).
   - Kiểm tra worktree sạch: nếu `git status --porcelain` không rỗng ⇒ từ chối build, chuyển `blocked · preview-config`, **0 vòng** (`R-D1`).
   - Kiểm tra block YAML `verify:` trong brief (xem §6): thiếu/lỗi ⇒ `inconclusive` + `blocked · verify-spec`, **0 vòng, 0 lệnh build** (`R-V23`).
   - Chạy **Lint gate** trước build (xem §3.5).
   - Kiểm tra preflight đĩa (xem §3.2) và xếp hàng FIFO lấy `slots.previewBuild` + token `capacity.cpu_budget`.
   - Xuất mã nguồn bằng `git archive <head-sha>` ra thư mục tạm; build context **không** được chứa `.git`, `node_modules` của host, `evidence/`, file log build, `.env*` (`R-D1`, `R-D2`).
   - Chạy `docker buildx` tạo image tag `intec-preview/<alias>:t<todo>-r<vòng>-<sha12>`, tính `image_digest` và `context_digest` (`R-D3`). Secret không được đưa vào `--build-arg` (chỉ nhận biến công khai `NEXT_PUBLIC_*`) (`R-D7`).
   - Build timeout mặc định `previewTimeoutMin = 40` phút; không tiến triển (log không dài thêm và không có layer mới) trong 10 phút ⇒ dừng build (`R-D6`). Build fail ⇒ `blocked · infrastructure`, không chạy `docker run`, gửi notify kèm exit code + 100 dòng cuối đã redact (`R-PV-07`).
2. **Khởi chạy Container & Proxy (`R-D8`…`R-D16`, `R-D19`, `R-PV-02`…`R-PV-06`):**
   - Khi rebuild vòng 2/3: `docker rm -f` container cũ **trước** khi `docker run` container mới (`R-D19`).
   - Gắn đủ 3 nhãn `intec.preview=1`, `intec.todo=<id>`, `intec.round=<n>` (`R-D17`, `R-PV-02`).
   - Chạy container với đầy đủ cờ hardening (`R-D8`), `--env-file` quyền `0600` (`R-D7`), nối `backendNetwork`, không publish cổng ra host (`R-D9`), gắn `--cgroup-parent=intec-preview.slice` (§16.1).
   - Lỗi khởi động: `OOMKilled` (exit 137) hoặc lỗi Docker daemon ⇒ `blocked · infrastructure` (0 vòng); exit ≠ 0 trong 60 giây đầu ⇒ tính là lỗi code (`R-D12`).
   - Cập nhật 1 route duy nhất trên container proxy Caddy (`proxyPort` mặc định `9543`) cho todo đó (`R-D13`, `R-PV-03`), giữ `X-Forwarded-Host`/`X-Forwarded-Proto`, bảo vệ bằng basic auth 1 tài khoản chung (`R-D16`), chèn `x-intec-image-digest` vào mọi response (`R-V25`).
   - Xác minh resolve được backend (vd `demo-be:50051`) và tenant host trỏ đúng container; sai ⇒ `blocked · preview-config`, 0 vòng (`R-D10`). Với repo API-only, xác minh `/healthz` trả `{commit, imageDigest, builtAt}`; thiếu ⇒ `blocked · preview-config` (`R-V25`).
3. **Seed, Smoke & AI Tester (`R-D35`…`R-D37`, `R-D41`, `R-PV-08`…`R-PV-11`, `R-V23`…`R-V25`):**
   - Chạy **seed** sau khi container up và **trước** smoke; seed fail ⇒ `blocked · preview-config`, 0 vòng (`R-PV-08`). Seed dùng tiền tố `ik<todo>r<vòng>-`, tuyệt đối không `UPDATE`/`DELETE` ngoài tiền tố (`WHERE` prefix bắt buộc), giữ dữ liệu tới khi dọn preview (`R-D37`, `R-PV-10`, `R-PV-11`).
   - Chạy smoke probe (và tenant probe).
   - Chờ slot tester (`testBackend`) độc lập — thời gian chờ slot tester **không** tính vào `previewTimeoutMin` (`R-D35`).
   - AI tester chạy toàn bộ tiêu chí `verify:` (`api` và `ui`), tin CA nội bộ của Caddy (chỉ fallback `-k` theo cấu hình dự án — `R-D15`), đối chiếu `x-intec-image-digest` và ghi `verdict.md` + `evidence/`.
   - Kết quả `FAIL` ở vòng < 3 ⇒ chuyển `fixing` cho worker sửa; `FAIL` vòng 3 ⇒ `blocked · test-fail`; `inconclusive` ⇒ không tiêu vòng test.
4. **Review, Rebase, Push, PR & CI (`R-D28`…`R-D31`, `R-D38`, `R-PV-12`…`R-PV-14`):**
   - Tester `PASS` ⇒ chạy **Review 2 phiên trên worktree** (chưa mở PR, bỏ `pr-draft`/`gh pr ready` — `R-D28`). Có findings ⇒ quay `fixing` (ngân sách riêng 4 vòng review).
   - Review đạt ⇒ **rebase lên `dev`** (`R-D29`):
     - Rebase conflict ⇒ `blocked · rebase` (0 vòng, cần người xử lý).
     - Rebase không đổi nội dung ⇒ không chạy lại test.
     - Rebase có đổi nội dung ⇒ chạy lại smoke (không chạy full test); ghi `base_sha` vào `verdict.md` (`R-PV-14`).
   - Kiểm tra `pr-in-use` (1 todo ↔ 1 nhánh ↔ 1 PR) **tại thời điểm push** (`R-D38`): trùng nhánh/PR với todo khác ⇒ `blocked · pr-in-use` (0 vòng).
   - Push nhánh: lỗi auth/mạng/protected branch ⇒ `blocked · push`, giữ container + log, 0 vòng (`R-PV-12`).
   - Tạo PR ở trạng thái **Ready** đúng **1 lần duy nhất**; các vòng review-fix/CI-fix sau tái sử dụng PR đó (`R-PV-13`).
   - Theo dõi CI: CI đỏ do code ⇒ quay `fixing` dùng ngân sách CI riêng (4 vòng, không tiêu vòng test AI); CI đỏ do hạ tầng không tiêu vòng (`R-D30`). Nếu PR bị đóng giữa chừng ⇒ `blocked · pr-closed` và dọn container (`R-D31`).
   - CI xanh ⇒ `ready`, notify PO kèm link PR + link preview (không `user:pass`).
5. **Reconcile sau restart (`R-D18`, `R-V5`):**
   - Ở lần `todo run` đầu tiên sau restart: đối chiếu `todos.yaml` + `preview-journal.jsonl` + nhãn Docker thực tế:
     - Todo đang ở substate preview & container hợp lệ ⇒ **adopt** (giữ nguyên trạng thái và số vòng, không nhân đôi).
     - Todo đã xong (`merged`/`cancelled`) hoặc không tồn tại ⇒ `docker rm -f` + xoá image cũ.
     - Container mang nhãn lạ / không có nhãn preview ⇒ **không chạm**, chỉ ghi log (`R-D18`, `R-D40`).
     - Precedence: **journal thắng** khi xem lịch sử audit; **nhãn Docker thắng** khi xác định tài nguyên đang tồn tại trên host. Nếu trạng thái thực tế lệch không tự dung hoà được ⇒ `blocked · reconcile`, chỉ ghi log, **không tự xoá** (`R-V5`).

> **[GAP-03]** Mâu thuẫn giữa `R-D14` và `R-PV-03`: `R-D14` quy định hostname có phần vòng `<tenantHostPrefix>.t<todo>-r<vòng>.<previewBaseDomain>`, trong khi `R-PV-03` yêu cầu "cùng todo nhiều vòng ⇒ một route duy nhất, proxy thay route cũ (không tạo host thứ hai)". Nếu hostname chứa `-r<vòng>`, vòng 2 sẽ đổi sang host khác.
> **Đề xuất:** Bỏ `-r<vòng>` khỏi hostname preview thành `<tenantHostPrefix>.t<todo>.<previewBaseDomain>` để proxy luôn giữ 1 host/route duy nhất mỗi todo (cập nhật upstream container khi sang vòng mới), còn số vòng `r<vòng>` vẫn giữ trong image tag (`R-D3`), nhãn Docker (`R-PV-02`) và log filename (`R-D25`).

> **[GAP-04]** Mâu thuẫn về xử lý `exit ≠ 0` trong 60 giây đầu khi khởi động container: `R-D12` nói "exit ≠ 0 trong 60 giây đầu = lỗi code (tính vòng)", còn sơ đồ §12.1 chỉ có cạnh `starting --> blocked: exit≠0 / OOM`.
> **Đề xuất:** Khi container `exit ≠ 0` trong 60s đầu (và không phải `OOMKilled`/lỗi daemon): nếu `testRound < maxTestRounds` thì tăng bộ đếm vòng test và chuyển `starting → fixing` (trả log cho worker sửa); nếu đã hết vòng thì chuyển `starting → blocked · test-fail`.

---

### 3.2 Nhóm 2: Tài nguyên & Capacity

#### 3.2.1 Mô hình Capacity một mối — 4 tầng giới hạn (`R-V6`, `R-D5`, §16)
Mọi giới hạn tài nguyên nằm trong một cấu hình `capacity` duy nhất (không có budget thứ hai):

| Tầng | Tên cấu hình / Cơ chế | Giá trị mặc định | Phạm vi áp dụng & Hành vi |
|---|---|---|---|
| **Tầng 1** | `preview.slice` (`/etc/systemd/system/intec-preview.slice`) | `MemoryHigh=9G`, `MemoryMax=10G`, `MemorySwapMax=0`, `CPUQuota=300%`, `TasksMax=2048` | Mọi container preview và builder container chạy với `--cgroup-parent=intec-preview.slice` (Docker cgroup driver systemd). Vượt `MemoryMax` ⇒ OOM kill (exit 137) ⇒ `blocked · infrastructure` (0 vòng). Nếu daemon không dùng systemd cgroup driver ⇒ ghi `capacity.slice: none`, chỉ còn cap per-container, verdict ghi `degraded` (không im lặng). |
| **Tầng 2** | `capacity.cpu_budget` | `3` (trên máy 4 core) | Dùng chung cho toàn bộ `build` và `verify`. **Không** cap động khi tranh chấp: build phải có cả `slots.previewBuild` (1) **và** token `capacity.cpu_budget`; thiếu thì xếp hàng FIFO chờ (`R-V9`). |
| **Tầng 3** | `preview.build` | `cpu: 2`, `memoryGb: 3` | Áp trực tiếp lên tiến trình `docker buildx` (`--cpu-quota`, `--memory`). Tối đa **1 build** tại một thời điểm (`slots.previewBuild = 1`). |
| **Tầng 4** | `preview.run` | `cpu: 1.5`, `memoryGb: 2` (+ `--pids-limit`, `--ulimit nofile`) | Áp trực tiếp lên từng container preview lúc `docker run`. |

> **[GAP-05]** Lệch số học giữa §16.2 và `R-V6`/§16.3: `preview.run` đặt trần `2 GB` mỗi container, nhưng bảng dự toán §16.2 tính 4 preview đồng thời × `1,5 GB` = 6 GB (+ 3 GB build + 0,5 GB proxy = 9,5 GB < 10 GB). Nếu 4 preview chạy thực tế chạm trần `2 GB` đồng thời cùng 1 build `3 GB`, tổng RAM đạt `11,5 GB > 10 GB` và bị `intec-preview.slice` OOM kill.
> **Đề xuất:** Bổ sung giới hạn mềm số preview chạy đồng thời tối đa (ví dụ `maxRunningPreviews = 3` để `3×2 + 3 + 0,5 = 9,5 GB < 10 GB`) hoặc hạ `preview.run.memoryGb` mặc định về `1.5`.

#### 3.2.2 Cổng mạng (`R-D9`, `R-V6`, §15.2 #6)
- `capacity.port_band` (`[3100, 3999]`) **chỉ dành cho `verify`** (`pickVerifySlot`). Preview **tuyệt đối không** cấp phát cổng từ `port_band`.
- Container preview không publish cổng nào ra host (`-p` cấm). **Chỉ container proxy** publish duy nhất một cổng cấu hình `proxyPort` (mặc định `9543`).

#### 3.2.3 Đĩa và Prune an toàn (`R-D22`, `R-D23`, `R-V8`, §14.3 #1)
- Đo dung lượng trống, dung lượng build cache và delta của todo trên phân vùng chứa `DockerRootDir`.
- **Công thức Disk delta của một todo (`R-V8`):** `diskDelta = containerSize (docker ps -s) + imageSize` của todo đó (không đo theo chênh lệch overlay toàn ổ).
- **Preflight trước build:** kiểm tra dung lượng trống trên `DockerRootDir` đạt ngưỡng `capacity.disk_floor_gb = 25 GB` (và công thức yêu cầu dư `max(30, imageSize × 3)` — xem `[GAP-06]`).
- **Prune có điều kiện (`R-D22`):**
  - **Cấm** chạy `docker builder prune` / `docker system prune` khi đang có bất kỳ build hoặc verify nào chạy.
  - Chỉ được phép chạy prune **build cache** (không prune image, không prune volume) khi preflight dưới ngưỡng **và** không có build/verify nào đang chạy; sau khi prune kiểm tra lại ngay.
  - Nếu vẫn dưới ngưỡng ⇒ **không gọi bất kỳ lệnh `docker build` nào**, chuyển `blocked · disk` (0 vòng).

> **[GAP-06]** Mâu thuẫn nhẹ giữa `R-D23` và §14.3 #1: §14.3 #1 chốt "dùng chung `capacity.disk_floor_gb = 25 GB`; preview không có ngưỡng riêng" (bỏ `preview.diskFloorGb = 30`), nhưng `R-D23` vẫn giữ công thức preflight `max(30, imageSize × 3)` và §5b ghi `≥ 30 GB`.
> **Đề xuất:** Chốt công thức preflight dùng đúng `max(capacity.disk_floor_gb, imageSize × 3)` với `capacity.disk_floor_gb = 25` (và cho phép nâng `capacity.disk_floor_gb` lên 30 ở môi trường chạy thật IK-26 nếu cần).

#### 3.2.4 Giám sát `docker stats` & Slice (`R-V7`, §16.3)
- Lấy mẫu `docker stats` mỗi **15 giây** cho mọi container preview đang chạy, lưu **ring buffer 10 phút/todo trong RAM** (không ghi đĩa).
- Đọc thêm `memory.current` của `/sys/fs/cgroup/intec-preview.slice` (hoặc tương đương systemd) để tính mức dùng tổng trên trần 10 GB cho panel Capacity.
- API trả về **mẫu cuối cùng** + **giá trị lớn nhất (max)** trong cửa sổ 10 phút cho CPU, RAM, và disk delta.
- Nếu container đã exit/chết giữa lúc lấy mẫu ⇒ trả `null` cho các chỉ số live, **không** phát sinh lỗi API.
- Ngưỡng cảnh báo: đánh dấu mức cảnh báo vàng ở **75%** và đỏ ở **90%** quota (theo `preview.run` và theo trần 10 GB của slice).

#### 3.2.5 Quản lý nhãn & chống tài nguyên mồ côi (`R-D17`, `R-D40`, `R-V10`, `R-PV-02`)
- Mọi tài nguyên preview (container, image, network phụ nếu có) bắt buộc gắn 3 nhãn: `intec.preview=1`, `intec.todo=<id>`, `intec.round=<n>`.
- Mở rộng `planReap` và CLI `intec todo stack list|reap` sẵn có (không viết bộ dọn thứ hai):
  - `list` hiển thị riêng biệt: nhóm preview, nhóm QA, và container lạ (không mang nhãn).
  - `reap` tách thao tác dọn preview khỏi dọn QA; lệnh dọn **từ chối** mọi tài nguyên thiếu nhãn preview; container lạ bị bỏ qua và ghi log, không xoá; dọn todo A không ảnh hưởng todo B; gọi `reap` lặp lại nhiều lần (idempotent) vẫn trả thành công.

---

### 3.3 Nhóm 3: Kanban Web (IK-25b)

- **Route & cấu trúc (`R-V11`):** Tích hợp trong Dashboard Web (view Kanban trong `/todos` hoặc `?view=kanban`), hiển thị đúng **7 cột**:
  `Queue` · `Running` · `Build/Test` · `Fixing` · `Review` · `Ready` · `Blocked`.
- **Bảng ánh xạ 13 state → 7 cột (`R-V11`):**

| Cột Kanban (7) | Trạng thái vòng đời (13) | Ghi chú hiển thị |
|---|---|---|
| **Queue** | `queued` | Badge phụ phân biệt **"chờ worker slot"** vs **"chờ build slot"** (`R-V11`, `R-V19`). |
| **Running** | `running`, `linting` `[GAP-07]` | Hiển thị pha con (`worker` / `linting`). |
| **Build/Test** | `building`, `starting`, `testing` | Hiển thị pha con; khi đang chờ `slots.previewBuild` hiện nhãn **"đang chờ slot build"** thay vì "đang build" (`R-V19`). |
| **Fixing** | `fixing` | Hiển thị nguyên nhân sửa (`lint` / `test` / `review` / `ci`). |
| **Review** | `reviewing`, `pr_open` `[GAP-07]` | Hiển thị vòng review hoặc trạng thái chờ CI của PR. |
| **Ready** | `ready` | Kèm link PR Ready và nút "Mở preview". |
| **Blocked** | `blocked` | Bắt buộc hiển thị mã `blocked_reason` + lý do tóm tắt. |
| *(Ngoài 7 cột chính — lịch sử/lưu trữ)* | `merged`, `cancelled` `[GAP-07]` | Ẩn khỏi 7 cột active mặc định hoặc xem qua bộ lọc trạng thái / danh sách lịch sử. |

> **[GAP-07]** v5 yêu cầu bảng map 13 state → 7 cột (`R-V11`, §15.3) nhưng chưa chốt chính thức vị trí của `linting` (vào `Running` hay `Build/Test`), `pr_open` (vào `Review` hay `Ready`), và cách hiển thị 2 trạng thái kết thúc `merged`/`cancelled` trên bảng 7 cột.
> **Đề xuất:** Chốt bảng ánh xạ như trên (`linting → Running` hoặc `Build/Test`, `pr_open → Review`, `merged`/`cancelled` nằm ngoài 7 cột active và mở được qua filter trạng thái) trước khi giao IK-25b.

- **Nội dung bắt buộc trên mỗi thẻ Kanban (`R-V11`, §14.4):**
  - `id` todo, tiêu đề, tên project, agent/model.
  - Chỉ số vòng test `n/3`.
  - Link preview (qua nút **"Mở preview"**) kèm **tên đăng nhập (username)** basic auth; **tuyệt đối không** hiển thị mật khẩu basic auth trong HTML/JSON/DOM.
  - Badge cảnh báo **"dữ liệu test, không phải môi trường thật"** khi dùng DB dùng chung.
  - Thời lượng từng pha (queue, build, test, fix, review, CI).
  - Chip tài nguyên (CPU/RAM/disk delta + màu/biểu tượng cảnh báo 75%/90%).
  - Lý do chặn (`blocked_reason`) nếu ở cột `Blocked`.
- **Chế độ tương tác (`R-V12`, `§15.3`):** Kanban là **chỉ đọc** (không kéo thả đổi state), ngoại trừ các hành động sẵn có (`approve`, `cancel`, `retry`, `send`) kèm hộp thoại xác nhận. Các hành động `pause`/`resume`/`priority` **chỉ đặt ở màn Queue**, không đặt nút trên thẻ Kanban.
- **Responsive 360 px (`R-V13`):** Ở độ rộng viewport `360 px`, các cột cuộn ngang trong khung chứa riêng, thẻ bên trong cột xếp dọc, toàn trang không bị tràn ngang (`scrollWidth <= clientWidth`).
- **Cập nhật thời gian thực (`R-V14`):** Cập nhật trực tiếp qua SSE (`/api/events`) không reload toàn trang; khi mất kết nối SSE tự động reconnect và gọi đồng bộ lại trạng thái mới nhất.
- **Bộ lọc (`R-V15`, §15.3):** Hỗ trợ lọc theo `project`, `state` (trạng thái), và `agent`. **Bỏ bộ lọc "chỉ của tôi"** do hệ thống không có danh tính người dùng/vai trò.

---

### 3.4 Nhóm 4: Queue (Hàng đợi — API ở IK-25a, UI ở IK-25b)

- **Thông tin hiển thị (`R-V16`, `R-V19`):**
  - Danh sách todo đang chờ theo thứ tự ưu tiên/FIFO: **vị trí chờ** (`position`), **chờ từ khi nào** (`waitingSince`), **loại chờ** (`worker-slot` vs `build-slot` vs `tester-slot` vs `backend-after`).
  - Trạng thái slot hiện tại: `worker N/M`, `previewBuild 0/1`, và mức dùng `capacity.cpu_budget` / `intec-preview.slice`.
  - **ETA:** ước lượng thời gian build bằng **p50 (trung vị) của 20 lần build thành công gần nhất theo từng project**; nếu project có **dưới 5 mẫu** ⇒ hiển thị `—` (`§15.3 V16`).
- **Trật tự build (`R-D4`, `R-V16`):** Slot `previewBuild` cấp phát theo thứ tự **FIFO** căn cứ thời điểm todo bước vào pha chờ preview (sau khi qua lint).
- **Loại trừ timeout khi chờ slot (`R-D6`, `R-D35`, `R-V19`):** Thời gian chờ slot build và thời gian chờ slot tester **không** tính vào `previewTimeoutMin` (40 phút); UI hiển thị rõ **"đang chờ slot build"** thay vì "đang build".

> **[GAP-08]** Mâu thuẫn trực tiếp giữa `R-D4` và `R-D6`/`R-V19`: `R-D4` viết "chờ slot quá `previewTimeoutMin` ⇒ `blocked · infrastructure`", trong khi `R-D6` và `R-V19` đều khẳng định "thời gian chờ slot build không tính vào `previewTimeoutMin`".
> **Đề xuất:** Bỏ việc dùng `previewTimeoutMin` cho thời gian chờ slot ở `R-D4`; hoặc thêm tham số riêng `previewBuildQueueTimeoutMin` (mặc định không giới hạn hoặc vd 180 phút) để tách biệt rõ với thời gian build thực (`previewTimeoutMin = 40`).

- **Hành động quản trị Queue (`R-V17`, §15.2 #5):**
  - `pause` / `resume`: áp dụng **toàn cục** hoặc **theo từng project**. Khi `pause`, queue không nhận/khởi động todo hoặc build mới, nhưng **build đang chạy tiếp tục hoàn tất bình thường**; khi `resume`, không nhân đôi vòng.
  - `cancel`: huỷ todo (từ mọi trạng thái trừ `merged`); nếu đang build thì kill tiến trình build trong ≤ 30 giây và nhả slot (`R-D20`).
  - `retry`: đưa todo từ `blocked → queued` (giữ nguyên hoặc xử lý bộ đếm theo bảng §9, xoá `blocked_reason`).
  - `priority`: đổi thứ tự ưu tiên của todo đang chờ.
  - Mọi hành động đều **không phân quyền theo vai** (một mật khẩu dashboard thực hiện được hết) và bắt buộc **ghi bản ghi vào `preview-journal.jsonl`** kèm `actor`.

> **[GAP-09]** v5 chưa quy định chi tiết 3 điểm của `R-V17`: (a) thang giá trị `priority` (enum `low|normal|high` hay số nguyên) và liệu `priority` chỉ đổi thứ tự chờ `worker` slot hay được chen ngang FIFO của `slots.previewBuild`; (b) nơi lưu trạng thái `paused` (toàn cục & per-project) để chịu được restart (`todos.yaml` hay `preview.json`).
> **Đề xuất:** Dùng `priority: number` (mặc định 0, lớn hơn chạy trước) chỉ tác động hàng đợi `queued` chờ worker slot (giữ nguyên FIFO thuần cho `slots.previewBuild` đúng `R-D4`/`R-V16`); lưu trạng thái `paused` (global + per-project) trong `todos.yaml` để bền vững qua restart.

---

### 3.5 Nhóm 5: Cổng Lint trước Build (IK-25a; `R-V21` tách sang IK-28)

- **Vị trí trong pipeline (`§15.5`):**
  `worker (commit sạch) → lint gate → docker build → start → seed → smoke → AI tester → review 2 phiên → rebase → push/PR → CI`.
- **Phân biệt với `verify:` của IK-9:** `verify:` (IK-9) là kiểm tra lớp 1 trước push; **lint gate** là cổng chặn trước `docker build` để bắt lỗi cú pháp/type sớm mà không tốn 20–30 phút build Docker.
- **Môi trường & điều kiện thực thi (`R-V20`, `R-V22`, §15.2 #4):**
  - Chạy trên **host trong worktree** của todo **sau khi cài dependencies theo lockfile** (`node_modules` sẵn có); trong lúc chạy lệnh lint **không** tải/cài gói từ mạng và nằm trong giới hạn tài nguyên.
  - Tự động kiểm tra `package.json` của repo đích cho script `lint` và `typecheck`. Nếu repo không khai báo script nào ⇒ bỏ qua cổng lint, ghi `lint: none` vào `verdict.md`.
  - **Cấm `--fix`:** không bao giờ truyền cờ tự động sửa file; ngay sau khi lint chạy xong, queue kiểm tra `git diff` phải rỗng — nếu worktree bị sửa đổi ⇒ `inconclusive` (không tiến sang build).
  - **Timeout:** giới hạn tối đa **10 phút**; vượt quá 10 phút ⇒ dừng tiến trình và chuyển `blocked · lint` (không xếp `infrastructure`).
  - **Khi lint fail:** **không gọi bất kỳ lệnh `docker build` nào**, trả ngay todo về worker (`fixing`) kèm **N lỗi đầu tiên** trong log, tăng bộ đếm sửa lint (trần 5), **không tiêu vòng test AI**.
- **Bảng 4 bộ đếm độc lập (§15.4):**

| Bộ đếm | Trần | Reset khi (theo §15.4) | Khi chạm trần | Ghi chú / `[GAP]` |
|---|---|---|---|---|
| **Vòng test (AI)** | `3` | worker push commit mới *(xem `[GAP-10]`)* | `blocked · test-fail` | Không bị trừ bởi lint/review/CI/hạ tầng |
| **Vòng review** | `4` | worker sửa xong findings *(xem `[GAP-10]`)* | `blocked · review` | Không bị trừ bởi test/lint/CI/hạ tầng |
| **Lần sửa lint** | `5` | lint pass | `blocked · lint` | Đếm liên tiếp các lần sửa lint thất bại |
| **Vòng CI đỏ** | `4` | push commit mới *(xem `[GAP-10]`)* | `blocked · ci` | CI đỏ do hạ tầng không tăng bộ đếm |

- **Nguyên tắc chung cho 4 bộ đếm:** Không bộ đếm nào tiêu vòng của bộ khác. Các lỗi `infrastructure` (Docker daemon, OOM, runner fail, timeout mạng), `verify-spec`, `preview-config`, `proxy`, `push`, `rebase`, `pr-in-use`, `disk`, `capacity`, `reconcile` **không tiêu bất kỳ vòng nào**.
- **Phạm vi `R-V21` (lint của chính `intec-kit`):** Tách hẳn khỏi IK-25a/25b sang ticket riêng **IK-28** (thêm linter, script `npm run lint`, bước lint trên CI và baseline chỉ-báo cho code cũ).

> **[GAP-10]** Lỗi logic trong điều kiện **Reset** của 3 bộ đếm tại §15.4 (nguy cơ vòng lặp vô hạn nếu implement nguyên văn):
> 1. *Vòng test (AI)* ghi reset khi "worker push commit mới", nhưng theo Q1 worker chưa push trước khi pass test + review; thực tế vòng test chỉ nên reset khi bắt đầu một chu kỳ task mới hoặc người dùng retry thủ công.
> 2. *Vòng review* ghi reset khi "worker sửa xong findings" — nếu reset mỗi lần worker sửa xong thì bộ đếm luôn về 0 và không bao giờ đạt trần 4.
> 3. *Vòng CI đỏ* ghi reset khi "push commit mới" — mỗi lần sửa CI đều phải push commit mới để chạy lại CI, nên bộ đếm sẽ reset về 0 ở mọi vòng và không bao giờ chạm trần 4.
> **Đề xuất:** Chốt lại điều kiện reset chuẩn: Test AI reset khi `retry` thủ công từ PO (hoặc không reset tự động trong 1 lần chạy); Review reset khi chuyển sang pha mới sau `review` pass hoặc `retry` thủ công; Lint reset khi `lint pass`; CI đỏ reset khi `CI xanh` hoặc `retry` thủ công.

---

## 4. Yêu cầu phi chức năng (NFR)

### 4.1 Hiệu năng & Thời gian phản hồi
- **Thời lượng build:** Chỉ cho phép 1 build chạy đồng thời (`slots.previewBuild = 1`, FIFO) để tránh bóp nghẹt CPU của worker các bot khác trên máy 4 core; thời gian build dự kiến 20–30 phút (số đo thực tế của `demo-web` lấy ở IK-26 để hiệu chỉnh `previewTimeoutMin`).
- **Timeout & phát hiện treo:** `previewTimeoutMin = 40` phút; stall detection = 10 phút liên tiếp log không dài thêm và không có layer mới (`R-D6`); lint timeout = 10 phút (`R-V22`).
- **Phản hồi huỷ (Cancel):** Huỷ todo khi đang build phải kết thúc tiến trình build và nhả `slots.previewBuild` trong **≤ 30 giây** (`R-D20`).
- **Giám sát tài nguyên:** Chu kỳ lấy mẫu `docker stats` là **15 giây**, lưu tối đa **10 phút/todo** trong ring buffer RAM (`R-V7`).
- **Thông báo tiến độ:** Notify khi bắt đầu build phải ghi rõ số vòng hiện tại và thời gian dự kiến (≈20–30 phút) để PO không thấy hệ thống im lặng (`R-D27`).

### 4.2 Thời gian giữ tài nguyên & Retention
- **Image:** Luôn giữ tối đa image của **vòng hiện tại + vòng trước**; xoá các image cũ hơn khi dọn hoặc rebuild (`R-D21`).
- **Preview khi `blocked`:** Giữ tối đa `previewKeepHours` (mặc định **4 giờ**), sau đó tự động dọn (`R-D21`, `R-V4`); ngoại lệ `pr-closed` dọn ngay (`R-D31`).
- **Preview sau `ready`:** Giữ cho tới khi PR được **merge** hoặc **đóng** rồi dọn (`R-D21`, `R-V4`).
- **Dữ liệu seed:** Giữ tới khi dọn preview (kể cả sau khi tester PASS), không xoá ngay sau test (`R-PV-10`).
- **Build log:** Tail hiển thị tối đa **2 MB**, xoá đồng thời với thao tác dọn preview (`R-D25`).
- **Audit journal (`preview-journal.jsonl`):** Tự động xoay vòng (rotate) khi đạt **30 ngày hoặc 20 MB**, tuỳ điều kiện nào đến trước (`R-V4`, §15.3).

### 4.3 Bảo mật & Cách ly
- **Container hardening (`R-D8`, `R-D9`):** Bắt buộc `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` kèm tmpfs cho thư mục cần ghi, user non-root, `--pids-limit`, `--ulimit nofile`; **cấm** `--privileged`, **cấm** bind-mount host (`-v`), **cấm** `--network host`, **cấm** publish cổng (`-p`) trừ container proxy.
- **Bảo vệ Basic Auth trên Proxy (`R-D16`, `R-PV-04`, `R-PV-05`, `R-PV-06`):**
  - Một tài khoản dùng chung; file chứa mật khẩu đặt quyền `0600`.
  - Mọi request không có credential hợp lệ trả HTTP `401`.
  - Xoay mật khẩu định kỳ mỗi **30 ngày** và ngay sau mỗi lần offboard thành viên; credential cũ trả `401` ngay sau reload proxy.
  - Access log proxy ghi username nhưng **tuyệt đối không** ghi header `Authorization`.
  - Link gửi PO trong notify **không chứa `user:pass`**; PO mở qua nút "Mở preview" trên Dashboard (đọc file `0600` phía server qua API đã đăng nhập). Mật khẩu basic auth không xuất hiện trong HTML/JSON công khai, thẻ Kanban hay log.
- **Bảo vệ Secret lúc build & run (`R-D7`, `R-D25`, `R-D33`):**
  - Không truyền secret qua `-e KEY=VAL` trên argv và không qua `--build-arg` (chỉ nhận biến công khai `NEXT_PUBLIC_*`).
  - Secret lúc run chỉ đi qua `--env-file` quyền `0600` (thiếu quyền `0600` ⇒ từ chối chạy).
  - Template compose/network commit trong repo không chứa secret; giá trị thật đặt tại `~/.config/intec/stacks/`.
- **Log an toàn & chống Traversal (`R-D25`, `R-D26`, `R-PV-07`):**
  - Log build lưu ngoài worktree (`~/.config/intec/preview-logs/<todo>-r<vòng>.log`), quyền `0600`, che (redact) theo mẫu secret trước khi hiển thị hoặc trích 100 dòng cuối gửi notify.
  - Endpoint xem log của Dashboard chỉ nhận `todo id` trong phiên đã đăng nhập, **không** nhận đường dẫn file tuỳ ý (chặn `../` và path traversal).
- **TLS (`R-D15`):** Tester tin chứng chỉ CA nội bộ của Caddy; cấm tắt kiểm TLS toàn cục; chỉ cho phép fallback `-k` theo cấu hình từng dự án và bắt buộc ghi rõ vào verdict (`tls: caddy-internal` hoặc `tls: ignored`).
- **An toàn DB dùng chung (`R-D11`, `R-PV-11`):** Mongo bắt buộc dùng credential read-only (onboarding từ chối lưu nếu thiếu; IK-26 kiểm chứng bằng probe từ trong container); mọi SQL seed có `UPDATE`/`DELETE` bắt buộc có điều kiện `WHERE` theo tiền tố `ik<todo>r<vòng>-`.

> **[GAP-11]** `R-D25` và `R-PV-07` yêu cầu "che theo mẫu secret trước khi hiển thị / gửi notify", nhưng v5 chưa liệt kê tập regex/từ khoá redact tối thiểu.
> **Đề xuất:** Chốt danh sách redact mặc định gồm: biến môi trường kết thúc bằng `_SECRET|_TOKEN|_PASSWORD|_KEY|_PASS`, chuỗi `Authorization: ...`, `Bearer ...`, basic auth URL `https?://[^:@/\s]+:[^@/\s]+@`, và URI kết nối DB (`mongodb://`, `postgres://`, `redis://`).

### 4.4 Chịu lỗi, Restart & Tương thích ngược
- **Ghi `todos.yaml` atomic (`R-D24`):** Mọi thao tác ghi thực hiện bằng `write tmp → fsync → rename`; có test mô phỏng lỗi ghi/ENOSPC chứng minh file `todos.yaml` cũ còn nguyên vẹn và queue các bot khác vẫn đọc được bình thường.
- **Chịu restart (`R-D18`, `R-V5`):** Khởi động lại `intec` giữa bất kỳ pha nào (`queued`, `building`, `testing`, `reviewing`, `pr_open`) vẫn dựng lại đúng trạng thái và số vòng từ `todos.yaml` + nhãn Docker, không nhân đôi vòng, không tạo container mồ côi.
- **Cô lập lỗi Proxy (`R-D13`):** Một preview/host lỗi không làm sập route của các host preview khác trên Caddy; host lạ trả `404`; proxy chết ⇒ `blocked · proxy` (không tính test fail).
- **Tương thích ngược (`R-D42`, DM14):** Dự án không khai báo khối `preview:` giữ nguyên hoàn toàn chuỗi hành vi hiện có (có snapshot test). Dự án vẫn dùng khối `coolify:` bị từ chối lúc parse kèm thông báo hướng dẫn chuyển sang `preview:`.

---

## 5. Giao diện (CLI & HTTP API)

### 5.1 Giao diện dòng lệnh (CLI)

| Lệnh CLI | Phân kỳ | Mô tả hành vi & Đầu ra |
|---|---|---|
| `intec preview plan <repo>` | IK-25a | Phân tích và in kế hoạch onboarding: port, env, submodule, DB test, tài khoản test, `backendNetwork`, script lint/typecheck, `/healthz`, và **kiểm tra unit `/etc/systemd/system/intec-preview.slice`** (nếu thiếu thì in đúng nội dung file unit và yêu cầu cài 1 lần bằng root, không tự `sudo`). Chỉ thực hiện ghi cấu hình sau khi người duyệt xác nhận; từ chối nếu thiếu Mongo read-only hoặc AC thiếu khai kiểu (`R-D11`, `R-D32`, §16.1). |
| `intec todo show <id> --json` | IK-25a | Xuất JSON chi tiết của 1 todo sử dụng **cùng một hàm serialize** với `GET /api/todos/:id`, có `schemaVersion: "1"`, khớp từng khoá với API và đồng nhất thông tin với `state.md` (`R-V26`). |
| `intec todo verify` | Hiện có | Giữ nguyên `--json` và cơ chế cấp cổng từ `capacity.port_band` `[3100, 3999]`; chia sẻ `capacity.cpu_budget = 3` với `previewBuild` (`R-V6`, `R-V9`). |
| `intec todo stack list` | IK-25a | Liệt kê đồng thời 3 nhóm: tài nguyên preview (`intec.preview=1`), tài nguyên QA, và các container lạ không nhãn (`R-D17`, `R-V10`). |
| `intec todo stack reap` | IK-25a | Dọn tài nguyên theo nhãn; tách phạm vi dọn preview và dọn QA; từ chối/bỏ qua + ghi log với mọi tài nguyên thiếu nhãn; idempotent (`R-D17`, `R-D40`, `R-V10`). |
| `intec lint` | **IK-28** | Ngoài phạm vi IK-25a/25b; **không** đưa vào `--help` của 25a/25b cho đến khi IK-28 hoàn thành (§15.5). |

### 5.2 Giao diện HTTP API

#### 5.2.1 Hợp đồng chung
- **Phiên bản hóa (`schemaVersion`):** Mọi response JSON mới/mở rộng có `schemaVersion: "1"` (`R-V18`, §15.2 #3).
- **Quy tắc tương thích (Additive-only):** Trong cùng `schemaVersion: "1"`, chỉ được **thêm trường mới**; không đổi tên, không đổi kiểu dữ liệu và không xoá trường đã công bố.
- **Xác thực:** Dùng chung cơ chế phiên đăng nhập (session) 1 mật khẩu của Dashboard hiện có; request chưa đăng nhập trả `401`.
- **Hợp đồng Markdown:** Các endpoint sẵn có `/api/state.md` và `/api/todos/<id>.md` là một phần của hợp đồng đầu ra (bắt buộc có snapshot test, không làm vỡ định dạng khi thêm tính năng preview).

> **[GAP-12]** Mâu thuẫn về cấu trúc bọc (envelope) JSON giữa §15.2 #3 và §15.5: §15.2 #3 nói "`schemaVersion: "1"` thêm ở gốc `/api/state` và `/api/todos/:id`; chỉ thêm trường, không đổi/bỏ", trong khi §15.5 (`docs/api.md`) ghi "envelope `{schemaVersion, generatedAt, data}`". Nếu bọc `/api/state` sẵn có vào trường `data`, client cũ sẽ gãy.
> **Đề xuất:** Giữ cấu trúc phẳng (flat) + thêm `schemaVersion: "1"` và `generatedAt` ở cấp gốc cho `/api/state` (tương thích ngược tuyệt đối), và dùng chuẩn thống nhất `{ schemaVersion: "1", generatedAt: "<ISO-8601>", data: ... }` cho 4 endpoint mới (`/api/queue`, `/api/todos`, `/api/todos/:id`, `/api/capacity`) — hoặc dùng cấu trúc phẳng kèm `schemaVersion` + `generatedAt` cho cả 5 endpoint để `todo show --json` gọn nhẹ.

#### 5.2.2 Danh sách Endpoint

| Endpoint | Method | Phân kỳ | Mô tả & Trường bắt buộc tối thiểu |
|---|---|---|---|
| `/api/queue` | `GET` | IK-25a | Trạng thái hàng đợi: trạng thái `paused` (global/per-project), danh sách todo đang chờ (`id`, `position`, `waitingSince`, `waitType: worker-slot\|build-slot\|tester-slot\|backend-after`, `priority`, `etaSec` hoặc `null`), trạng thái slot (`workerUsed/Total`, `previewBuildUsed/1`). |
| `/api/todos` | `GET` | IK-25a | Danh sách todo phục vụ Kanban/Agent: `id`, `title`, `project`, `agent`, `model`, `lifecycleState` (13 state), `kanbanColumn` (7 cột), `round`, `maxTestRounds`, `previewUrl`, `basicAuthUser` (tuyệt đối không password), `dbState`, `phaseDurations`, `resources` (mẫu cuối + max + cảnh báo 75/90%), `blockedReason`, `blockedMessage`. |
| `/api/todos/:id` | `GET` | IK-25a | Chi tiết 1 todo (cùng serializer với `intec todo show <id> --json`): toàn bộ trường của `/api/todos` + `preview` (`image_digest`, `context_digest`, `env_fingerprint`, `be_image_digest`, `be_sha`, `schema_fingerprint`, `base_sha`, `tls`, `lint`, `degraded`), `counters` (4 bộ đếm), `phases` (`startedAt`/`endedAt`), `verdictSummary`, `journalTail`. |
| `/api/capacity` | `GET` | IK-25a | Số đo tài nguyên thực tế: `slice` (`name`, `status: active\|none`, `memoryCurrentBytes`, `memoryHighBytes`, `memoryMaxBytes`, `cpuQuotaPct`, `warnLevel`), `cpuBudget` (`used`, `total`), `slots` (`worker`, `previewBuild`, `tester`), `disk` (`dockerRootDir`, `freeGb`, `buildCacheGb`, `floorGb`, `perTodoDelta`), `containers` (mẫu cuối + max từ ring 10 phút; chết trả `null`). |
| `/api/state` | `GET` | Hiện có + 25a | Giữ nguyên mọi trường cũ, bổ sung `schemaVersion: "1"` ở gốc và thông tin preview/capacity tương thích ngược. |
| `/api/state.md`, `/api/todos/<id>.md` | `GET` | Hiện có | Giữ nguyên hợp đồng Markdown, cập nhật thông tin preview tương thích snapshot. |
| `/api/events` | `GET` (SSE) | Hiện có + 25a/25b | Đẩy sự kiện cập nhật vòng đời, hàng đợi, và tài nguyên theo thời gian thực tới Kanban/Queue/Capacity; client tự reconnect & đồng bộ lại khi đứt kết nối. |
| Hành động hiện có (`approve`, `cancel`, `retry`, `send`) | `POST` | Hiện có + 25a | Mở rộng ghi `preview-journal.jsonl` kèm `actor`; `cancel` hỗ trợ mọi state trừ `merged` và kill build ≤ 30s; `retry` hỗ trợ `blocked → queued`. |
| Xem build log theo `todo id` (`R-D26`) | `GET` | IK-25a | `[GAP-13]` Phục vụ log build đã redact (tail ≤ 2 MB) theo `:id` trong phiên đã đăng nhập; từ chối path tuỳ ý. *Đề xuất:* `GET /api/todos/:id/preview-log?round=<n>`. |
| Lấy credential "Mở preview" (`R-PV-05`) | `GET`/`POST` | IK-25a | `[GAP-13]` Đọc file `0600` phía server trả credential cho phiên Dashboard đã đăng nhập (401 nếu chưa đăng nhập). *Đề xuất:* `POST /api/todos/:id/preview-access`. |
| Hành động Queue mới (`pause`, `resume`, `priority`) (`R-V17`) | `POST` | IK-25b (hoặc API ở 25a) | `[GAP-13]` Pause/resume (toàn cục hoặc `project`), đổi ưu tiên todo; không check role, ghi journal kèm `actor`. *Đề xuất:* `POST /api/queue/pause`, `POST /api/queue/resume`, `POST /api/todos/:id/priority`. |

> **[GAP-13]** v5 mô tả hành vi cho 3 nhóm endpoint phụ (xem log theo `todo id` — `R-D26`, lấy credential nút "Mở preview" — `R-PV-05`, và `pause`/`resume`/`priority` — `R-V17`) cũng như yêu cầu tài liệu hóa "shape lỗi" ở §15.5, nhưng chưa chốt đường dẫn cụ thể và schema JSON lỗi chuẩn.
> **Đề xuất:** Chốt 5 route như bảng trên và chuẩn hóa error shape:
> ```json
> {
>   "schemaVersion": "1",
>   "error": {
>     "code": "INVALID_TRANSITION | UNAUTHORIZED | NOT_FOUND | BAD_REQUEST | CONFLICT | INTERNAL_ERROR",
>     "message": "Mô tả lỗi rõ ràng cho người/agent",
>     "details": {}
>   }
> }
> ```
> với HTTP status tương ứng (`400`, `401`, `404`, `409`, `500`).

---

## 6. Hợp đồng Verify (Verify Contract)

### 6.1 Khai báo khối YAML `verify:` trong Brief (`R-V23`, §15.2 #2)
- Mọi tiêu chí nghiệm thu của todo phải được khai báo trong **cùng file brief** dưới dạng một khối YAML `verify:`.
- File brief được lưu nguyên văn vào bản ghi todo để Worker và AI Tester đọc cùng một nguồn duy nhất.
- **Quy tắc kiểm tra trước khi chạy:**
  - Nếu thiếu khối `verify:`, YAML không parse được, có AC thiếu `id`, thiếu `type`, hoặc `type` nằm ngoài tập `{api, ui}` ⇒ xếp **`inconclusive` + `blocked · verify-spec`**, **0 vòng**, **không gọi `docker build`**.
  - Tiêu chí không khai báo kiểu verify **tuyệt đối không được tính PASS**.

#### Schema khối YAML `verify:`
- `verify` *(mảng đối tượng, bắt buộc ≥ 1 phần tử)*:
  - `id` *(string, bắt buộc, duy nhất trong brief)*: mã tiêu chí (vd `AC-1`).
  - `type` *(enum `"api" | "ui"`, bắt buộc)*.
  - Khi `type: api`:
    - `method` *(string, bắt buộc)*: `GET | POST | PUT | PATCH | DELETE`.
    - `path` *(string, bắt buộc)*: đường dẫn tương đối trên preview URL (bắt đầu bằng `/`).
    - `expectStatus` *(number, bắt buộc)*: mã HTTP kỳ vọng.
    - `jsonPath` *(string hoặc mảng assertion, tuỳ chọn)*: biểu thức kiểm tra giá trị trường JSON trong response.
    - `request` *(object, tuỳ chọn)*: `headers`, `query`, `body`.
  - Khi `type: ui`:
    - `steps` *(mảng string/action, bắt buộc)*: các bước thao tác trình duyệt.
    - `expectText` *(string, bắt buộc nếu không có `selector`)* và/hoặc `selector` *(string, bắt buộc nếu không có `expectText`)*.
    - `screenshot` *(boolean, bắt buộc `true` cho kiểm chứng hình ảnh, đặc biệt với AC cần đăng nhập)*.

#### Ví dụ 1 — Tiêu chí `type: api`
```yaml
verify:
  - id: AC-API-01
    type: api
    method: GET
    path: /api/todos/116
    expectStatus: 200
    jsonPath: "$.data.lifecycleState == 'ready'"
```

#### Ví dụ 2 — Tiêu chí `type: ui`
```yaml
verify:
  - id: AC-UI-01
    type: ui
    steps:
      - "Mở trang /todos?view=kanban"
      - "Lọc theo project demo-web"
    selector: "[data-kanban-col='ready']"
    expectText: "dữ liệu test, không phải môi trường thật"
    screenshot: true
```

> **[GAP-14]** v5 chưa chốt 2 chi tiết kỹ thuật của khối `verify:`: (a) cú pháp nhúng trong file brief markdown (YAML frontmatter hay fenced block `` ```yaml verify ``) và (b) cơ chế xác thực ứng dụng cho `type: api` (ngoài basic auth của proxy, nếu endpoint app cần session/Bearer token thì khai ở đâu) và thành phần chạy `type: api` (AI tester theo `R-V24` hay queue chạy deterministic).
> **Đề xuất:** Dùng fenced block `` ```yaml verify `` trong brief (dễ tách bằng parser markdown mà không đụng frontmatter của brief); cho phép trường tuỳ chọn `auth: none | app-login` trong item `type: api`; giữ theo `R-V24` là tester thực thi cả hai kiểu `api`/`ui` (hoặc queue chạy `api` trước khi gọi tester nếu PO muốn tăng tốc).

### 6.2 Quy tắc Evidence theo từng kiểu (`R-V24`, `R-D36`)
Mở rộng cơ chế kiểm chứng bằng chứng hiện có:
- **Với `type: api`:** bằng chứng bắt buộc gồm **request/response tóm tắt** + **HTTP status code** + **hash của body** + **giá trị header `x-intec-image-digest`**.
- **Với `type: ui`:** bằng chứng bắt buộc gồm **file screenshot** (file phải tồn tại trên đĩa, `size > 0`, `mtime` nằm trong cửa sổ thời gian của vòng hiện tại; AC yêu cầu đăng nhập bắt buộc có ảnh chụp) + **bằng chứng DOM** (`selector`/`expectText`).
- **Quy tắc chặn gian lận/thiếu sót:** Nếu tester báo `PASS` nhưng thiếu bằng chứng đúng theo `type` của tiêu chí ⇒ hệ thống tự động hạ kết quả xuống **`FAIL`**.

### 6.3 Xác thực phiên bản đang chạy (`x-intec-image-digest` & `/healthz`) (`R-V25`, `R-D3`, `R-D41`)
1. **Header `x-intec-image-digest` cho MỌI preview (cả Web và API):**
   - Proxy Caddy đọc digest từ nhãn của container đích và tự động chèn header `x-intec-image-digest` vào mọi HTTP response trả ra.
   - Tester và agent đối chiếu giá trị header này với `image_digest` trong `verdict.md` / `/api/todos/:id`. Nếu **lệch** ⇒ kết quả **`inconclusive`** (hoặc proxy/verify báo lỗi `409` khi nhãn container lệch).
2. **Endpoint `/healthz` bắt buộc cho repo API-only:**
   - Dự án thuộc loại API-only bắt buộc cung cấp `GET /healthz` trả JSON gồm `{ commit, imageDigest, builtAt }`.
   - Nếu thiếu `/healthz` hoặc thiếu 3 trường này ⇒ **`blocked · preview-config`**, 0 vòng.
3. **Header bắt buộc trong `verdict.md` (`R-D3`, `R-D15`, `R-D37`, `R-D41`, `R-PV-09`, `R-PV-14`, §16.1):**
   - `image_digest`, `context_digest`, `env_fingerprint` (thiếu `image_digest` hoặc `context_digest` ⇒ `inconclusive`).
   - Bộ thông tin backend: `be_image_digest`, `be_sha`, `schema_fingerprint` (thiếu bất kỳ trường nào trong 3 trường backend ⇒ `inconclusive`; `schema_fingerprint` đổi giữa các vòng ⇒ `inconclusive`).
   - `base_sha` (SHA gốc sau rebase), `db_state: shared`, `tls: caddy-internal | ignored`, `lint: pass | none`, và `degraded` (nếu `capacity.slice: none`).

### 6.4 Công thức 3 bước cho Agent tự Verify (`R-V27`, §15.3)
Tài liệu (`README.md`, `docs/previews.md`) phải cung cấp mẫu lệnh copy-paste gồm đúng 3 bước:
1. **Kiểm tra live qua Proxy:** gọi `curl -u "<user>:<pass>" https://<preview-host>/<path-hoặc-healthz>` (kèm cờ `-i` để đọc header `x-intec-image-digest` và kiểm tra status/body).
2. **Đọc kết quả từ Intec:** gọi `GET /api/todos/:id` (hoặc chạy `intec todo show <id> --json`) và/hoặc đọc `verdict.md`.
3. **Đối chiếu tính toàn vẹn:** so sánh `x-intec-image-digest` ở bước 1 với `image_digest` ở bước 2, kiểm tra `lifecycleState` và danh sách evidence của từng AC trong `verify:`.

---

## 7. Mô hình dữ liệu (Data Model)

### 7.1 `todos.yaml` (Nguồn sự thật duy nhất)
Ghi bằng cơ chế **atomic (`tmp + rename`)** (`R-D24`). Cấu trúc liên quan đến todo/preview:

```yaml
# Lưu tại ~/.config/intec/todos.yaml (trích các trường liên quan IK-25)
todos:
  - id: 116
    title: "IK-25 Docker preview"
    project: "demo-web"
    state: "running"                  # queued | running | blocked | done | cancelled
    priority: 0                       # [GAP-09]
    brief: |                          # lưu nguyên văn kèm block YAML verify:
      ...
    run:
      phase: "testing"                # worker | linting | fixing | building | starting | testing | reviewing | pr_open | ready | merged
      agent: "codex"
      model: "..."
      blocked_reason: null            # enum 15 mã tại mục 9
      blocked_message: null
      counters:
        test: 1                       # trần 3
        review: 0                     # trần 4
        lint: 0                       # trần 5
        ci: 0                         # trần 4
      preview:
        round: 1
        preview_url: "https://..."    # đổi từ deploymentUrl
        image_tag: "intec-preview/demo-web:t116-r1-a1b2c3d4e5f6"
        image_digest: "sha256:..."    # đổi từ deploymentUuid
        context_digest: "sha256:..."
        env_fingerprint: "sha256:..."
        be_image_digest: "sha256:..."
        be_sha: "..."
        schema_fingerprint: "sha256:..."
        base_sha: "..."
        tls: "caddy-internal"         # caddy-internal | ignored
        lint: "pass"                  # pass | none
        slice_status: "active"        # active | none (degraded)
        keep_until: null              # ISO-8601 (now + 4h khi blocked)
        phases:
          queue:   { startedAt: "...", endedAt: "..." }
          lint:    { startedAt: "...", endedAt: "..." }
          build:   { startedAt: "...", endedAt: "..." }
          start:   { startedAt: "...", endedAt: "..." }
          test:    { startedAt: "...", endedAt: "..." }
          fix:     { startedAt: "...", endedAt: "..." }
          review:  { startedAt: "...", endedAt: "..." }
          ci:      { startedAt: "...", endedAt: "..." }
```

- **Trường bị bỏ hoàn toàn:** `deploymentUuid`, `beDeploymentUuid`, `deploymentUrl`, phase `pr-draft`, và không lưu `containerId` trong `todos.yaml` (container được nhận diện qua nhãn Docker).

### 7.2 `preview-journal.jsonl` (Audit Log Append-Only)
- **Thay thế:** `coolify-events.json` (xoá hẳn, không migrate).
- **Định dạng:** JSON Lines, mỗi dòng một sự kiện chuyển trạng thái hoặc hành động queue:
```json
{"todo":116,"from":"building","to":"starting","at":"2026-12-09T02:15:00.000Z","actor":"queue","reason":"image_built","round":1}
```
- **Khoá chống trùng lặp (dedupe):** `(todo, from, to, round, actor)` — chuyển lặp liền kề không tạo bản ghi mới (`R-V2`).
- **Enum `actor`:** `queue | cli | dashboard | bot:<name>`.
- **Xoay vòng (rotation):** giữ tối đa **30 ngày hoặc 20 MB**, điều kiện nào đạt trước thì xoay (`R-V4`, §15.3).

### 7.3 Nhãn Docker (`Docker Labels`)
Mọi container và image do provider Docker preview tạo ra phải gắn nhãn:

| Nhãn | Giá trị | Mục đích |
|---|---|---|
| `intec.preview` | `"1"` | Đánh dấu tài nguyên thuộc preview (tách với nhãn QA `QA_LABEL`), là điều kiện bắt buộc để `planReap`/`stack reap` được phép xoá (`R-D17`, `R-D40`, `R-V10`). |
| `intec.todo` | `"<id>"` | Gắn với todo sở hữu để reconcile sau restart và cô lập dọn dẹp theo todo (`R-D17`, `R-D18`). |
| `intec.round` | `"<n>"` | Phân biệt container/image giữa các vòng build của cùng một todo (`R-PV-02`). |
| `intec.image_digest` `[GAP-15]` | `"sha256:..."` | Nhãn để proxy Caddy đọc và chèn vào header `x-intec-image-digest` (`R-V25`). |

> **[GAP-15]** §15.2 #3 nêu proxy đọc digest từ "nhãn container" để chèn `x-intec-image-digest`, nhưng v5 mới định nghĩa tên 3 nhãn `intec.preview`, `intec.todo`, `intec.round`, chưa đặt tên nhãn thứ tư.
> **Đề xuất:** Chuẩn hóa tên nhãn thứ tư là `intec.image_digest` (gắn cùng 3 nhãn bắt buộc lúc `docker run`).

### 7.4 Đường dẫn tệp tin & Quyền truy cập (`0600`)

| Đường dẫn | Quyền | Nội dung & Vòng đời |
|---|---|---|
| `~/.config/intec/preview.json` | `0600` | Cấu hình global của preview & proxy (thay `coolify.json`, không migrate — §14.3 #7). |
| `~/.config/intec/preview-logs/<todo>-r<vòng>.log` | `0600` | Log build Docker nằm **ngoài worktree**, redact trước khi hiển thị, tail tối đa 2 MB, xoá cùng lúc dọn preview (`R-D25`). |
| File mật khẩu basic auth proxy | `0600` | Lưu thông tin đăng nhập basic auth dùng chung cho proxy Caddy; chỉ đọc phía server cho nút "Mở preview" (`R-D16`, `R-PV-05`). |
| File `--env-file` khi `docker run` | `0600` | Biến môi trường nhạy cảm của container preview; thiếu quyền `0600` ⇒ từ chối chạy (`R-D7`, DM4). |
| File tài khoản test (`QA_USERNAME`/`QA_PASSWORD`) | `0600` | Giữ nguyên theo cơ chế PR #34; truyền cho tester qua env (`R-D16`, §1). |
| `~/.config/intec/stacks/` | hạn chế đọc | Chứa giá trị cấu hình thật của stack/compose/network; template không chứa secret commit trong repo (`R-D33`). |
| `/etc/systemd/system/intec-preview.slice` | `0644` (root) | Unit systemd áp trần `MemoryHigh=9G`, `MemoryMax=10G`, `MemorySwapMax=0`, `CPUQuota=300%`, `TasksMax=2048` (§16.1). |

### 7.5 Cấu hình dự án `preview:` (thay `coolify:`)
- `previewBaseDomain`: domain gốc cho hostname preview (mặc định `sslip.io` + IP LAN hiện tại, cho phép cấu hình DNS ổn định — `R-D14`).
- `proxyPort`: cổng duy nhất container proxy publish ra host (mặc định `9543`, thay `httpsPort: 9443` — `R-D9`, §14.5).
- `backendNetwork`: tên mạng Docker chứa backend (vd `demo-be:50051` — `R-D10`).
- `previewTimeoutMin`: mặc định `40` phút (`R-D6`).
- `previewKeepHours`: mặc định `4` giờ cho preview ở `blocked` (`R-D21`).
- `maxTestRounds`: mặc định `3` (§1).
- `build`: `{ cpu: 2, memoryGb: 3 }` (`R-D5`, `R-V6`).
- `run`: `{ cpu: 1.5, memoryGb: 2 }` (`R-V6`).
- `testBackend`: tên slot tester dùng riêng (`R-D35`).
- `tlsFallbackInsecure` *(tuỳ chọn, mặc định `false`)*: chỉ bật `-k` theo từng dự án (`R-D15`).
- `apiOnly` *(tuỳ chọn)*: bật bắt buộc kiểm tra `/healthz` (`R-V25`).
- **Bị xoá/từ chối:** khối `coolify:` (báo lỗi kèm hướng dẫn chuyển sang `preview:`), `appUuid`, `fallbackPollMin`, `previewHostTemplate`, `httpsPort` (`R-D42`, §14.5).

---

## 8. Bảng chuyển trạng thái (State Transition Table)

Nguyên tắc kiểm soát (`R-V2`): mọi chuyển trạng thái không có trong bảng dưới đây bị **từ chối kèm lý do** (`INVALID_TRANSITION`); chuyển lặp cùng `(todo, from, to, round, actor)` là idempotent và không ghi thêm dòng vào journal.

| Từ (`from`) | Đến (`to`) | Điều kiện kích hoạt | Thành phần ghi (`actor`) | Tiêu vòng? |
|---|---|---|---|---|
| `[*]` | `queued` | Tạo todo mới cho dự án có `preview:` | `cli` / `dashboard` / `bot:<name>` | Không |
| `queued` | `running` | Có slot `worker` trống (và queue không `paused`) | `queue` | Không |
| `running` | `linting` | Worker commit xong; worktree sạch (`R-D1`) & `verify:` hợp lệ (`R-V23`) | `queue` | Không |
| `running` | `blocked` | Worktree bẩn (`preview-config`) hoặc `verify:` thiếu/hỏng (`verify-spec`) | `queue` | Không |
| `linting` | `fixing` | Lint/typecheck fail và số lần sửa lint `< 5` (`R-V20`) | `queue` | **Có — bộ đếm Lint (+1)** (0 vòng test) |
| `linting` | `blocked` | Đạt trần 5 lần sửa lint, hoặc quá 10 phút (`lint`), hoặc `git diff` bẩn sau lint (`inconclusive` xử lý dừng) | `queue` | Không (đã hết trần hoặc lỗi gate) |
| `linting` | `building` | Lint/typecheck pass (hoặc repo không có script ⇒ `lint: none`), `--after <backend>` đã up, preflight đĩa đạt, và lấy được `slots.previewBuild` + `cpu_budget` | `queue` | Không (reset bộ đếm Lint khi pass) |
| `linting` | `blocked` | Preflight đĩa dưới ngưỡng kể cả sau prune cache (`disk`) | `queue` | Không |
| `fixing` | `linting` | Worker sửa xong lỗi lint và commit mới | `queue` | Không |
| `fixing` | `building` | Worker sửa xong lỗi test / review / CI và commit mới (chạy qua lint nếu đổi code — xem lưu ý bên dưới) | `queue` | Không |
| `building` | `starting` | `docker buildx` thành công, sinh `image_digest` & `context_digest` | `queue` | Không |
| `building` | `blocked` | Build fail / timeout 40' / stall 10' / lỗi daemon (`infrastructure`), hoặc đĩa đầy (`disk`) | `queue` | Không |
| `starting` | `testing` | Container up, proxy route OK, resolve backend + tenant OK, `/healthz` OK (nếu API-only), seed OK, smoke OK, lấy được slot `testBackend` | `queue` | Không |
| `starting` | `fixing` `[GAP-04]` | Container exit ≠ 0 trong 60s đầu (lỗi code, không phải OOM/daemon) và vòng test `< 3` (`R-D12`) | `queue` | **Có — bộ đếm Test (+1)** |
| `starting` | `blocked` | OOMKilled / lỗi Docker daemon (`infrastructure`); exit ≠ 0 ở vòng 3 (`test-fail`); proxy chết (`proxy`); sai backend/tenant/seed/thiếu `/healthz` (`preview-config`) | `queue` | Không (trừ exit ≠ 0 vòng 3) |
| `testing` | `fixing` | AI Tester trả `FAIL` (hoặc `PASS` thiếu evidence ⇒ hạ `FAIL`) và vòng test `< 3` | `queue` | **Có — bộ đếm Test (+1)** |
| `testing` | `blocked` | AI Tester trả `FAIL` ở vòng 3 (`test-fail`), hoặc lỗi hạ tầng/proxy không hồi phục | `queue` | Có (vòng 3 chạm trần) / Không (hạ tầng) |
| `testing` | `reviewing` | AI Tester trả `PASS` hợp lệ (đủ evidence, khớp `x-intec-image-digest`, đủ header verdict) | `queue` | Không |
| `reviewing` | `fixing` | Review 2 phiên có findings và số vòng review `< 4` | `queue` | **Có — bộ đếm Review (+1)** |
| `reviewing` | `blocked` | Review 2 phiên chạm trần 4 vòng (`review`) | `queue` | Có (chạm trần Review) |
| `reviewing` | `pr_open` | Review 2 phiên đạt, rebase lên `dev` sạch (+ smoke nếu có đổi), pass `pr-in-use`, push thành công, mở/cập nhật PR Ready | `queue` | Không |
| `reviewing` | `blocked` | Rebase conflict (`rebase`), trùng nhánh/PR (`pr-in-use`), push lỗi (`push`), hoặc PR cũ đã bị đóng (`pr-closed`) | `queue` | Không |
| `pr_open` | `fixing` | CI đỏ do lỗi code và số vòng CI `< 4` (`R-D30`) | `queue` | **Có — bộ đếm CI (+1)** (0 vòng test) |
| `pr_open` | `blocked` | Chạm trần 4 vòng CI đỏ (`ci`), hoặc PR bị đóng giữa chừng (`pr-closed`) | `queue` | Có (chạm trần CI) / Không (`pr-closed`) |
| `pr_open` | `ready` | Toàn bộ check CI xanh | `queue` | Không |
| `ready` | `merged` | PO merge PR trên GitHub (`[GAP-02]` phát hiện qua poll) | `queue` / `dashboard` | Không (dọn preview) |
| `ready` | `blocked` | PR bị đóng mà không merge (`pr-closed`, dọn container ngay — `R-D31`) | `queue` | Không |
| `blocked` | `queued` | Người dùng / agent kích hoạt `retry` / `unblock` (§15.2 #1) | `cli` / `dashboard` / `bot:<name>` | Không (xoá `blocked_reason`) |
| *Mọi state trừ `merged`* | `cancelled` | Người dùng / agent kích hoạt `cancel` (nếu đang build thì kill ≤ 30s & nhả slot — `R-D20`) | `cli` / `dashboard` / `bot:<name>` | Không (dọn tài nguyên) |
| *Bất kỳ state preview* | `blocked` | Restart reconcile phát hiện lệch không tự dung hoà được giữa journal/state và nhãn Docker (`reconcile` — `R-V5`) | `queue` | Không |
| `merged` | `[*]` | Trạng thái kết thúc sau khi giải phóng tài nguyên (`R-V4`) | `queue` | Không |

*Lưu ý về nhánh `fixing → linting` vs `fixing → building`:* Sơ đồ §12.1 tách `fixing → linting` (khi sửa từ `linting`) và `fixing → building` (khi sửa từ `testing`/`reviewing`/`pr_open`), nhưng nguyên tắc `R-V20` nêu "trước build, chạy lint/typecheck của repo đích". Khuyến nghị cho mọi lần worker commit mới từ `fixing` đều đi qua `linting` trước `building` để đảm bảo commit sửa test/review/CI không bỏ sót lỗi lint.

---

## 9. Bảng lý do `blocked` (15 mã chuẩn)

| # | Mã `blocked_reason` | Nguyên nhân kích hoạt | Tài nguyên khi `blocked` | Cách thoát (`retry`/`unblock`) | Tiêu vòng? |
|---|---|---|---|---|---|
| 1 | `preview-config` | Worktree bẩn (`R-D1`), không resolve được backend/tenant (`R-D10`), thiếu credential Mongo read-only (`R-D11`), seed thất bại (`R-PV-08`), API-only thiếu `/healthz` (`R-V25`), cấu hình `preview:` lỗi (`R-D42`). | Giữ preview (nếu có) 4h (`previewKeepHours`), giữ log 0600. | Sửa cấu hình / dọn worktree / bổ sung `/healthz` rồi `retry` (`blocked → queued`). | **Không (0 vòng)** |
| 2 | `infrastructure` | Docker build fail, timeout build 40'/stall 10' (`R-D6`), container `OOMKilled` (exit 137 do slice 10 GB hoặc run cap), lỗi Docker daemon (`R-D12`, §16.1), lỗi runner/mạng. | Giữ container (nếu còn) + log 0600 trong 4h; nhả `slots.previewBuild`. | Kiểm tra hạ tầng/log đã redact rồi `retry`. | **Không (0 vòng)** |
| 3 | `proxy` | Container proxy Caddy chết / fail healthcheck (`R-D13`), lỗi reload route proxy. | Giữ container preview + log trong 4h; không làm sập route host khác. | Khởi động lại / sửa proxy Caddy rồi `retry`. | **Không (0 vòng)** |
| 4 | `lint` | Đạt trần **5 lần sửa lint** liên tiếp (`R-V20`), hoặc lint chạy quá **10 phút** (`R-V22`). | Chưa tạo container/image mới; giữ log lint. | Sửa lỗi lint/script hoặc kiểm tra vòng lặp lint rồi `retry`. | **Chỉ bộ đếm Lint** (không tiêu test/review/CI) |
| 5 | `push` | `git push` thất bại do auth, mạng, hoặc protected branch (`R-PV-12`). | Giữ container preview + build log + seed (`R-PV-12`). | Khắc phục quyền/mạng/branch protection rồi `retry`. | **Không (0 vòng)** |
| 6 | `rebase` | `git rebase` lên `dev` xảy ra merge conflict (`R-D29`, §14.2). | Giữ container + log 4h; cần người giải quyết conflict. | Giải quyết conflict trên nhánh rồi `retry`. | **Không (0 vòng)** |
| 7 | `ci` | CI trên PR đỏ quá trần **4 vòng** (do lỗi code; lỗi hạ tầng CI không tiêu vòng — `R-D30`, §15.4). | Giữ container + log 4h. | Can thiệp sửa nguyên nhân CI rồi `retry`. | **Chỉ bộ đếm CI** (không tiêu test/review/lint) |
| 8 | `test-fail` | AI Tester trả `FAIL` ở vòng **3/3** (hoặc `PASS` thiếu evidence bị hạ `FAIL` ở vòng 3; hoặc container exit ≠ 0 trong 60s đầu ở vòng 3 — `R-D12`, `R-V24`). | Giữ container + log + `verdict.md` + `evidence/` trong 4h để PO/Dev điều tra. | PO/Dev kiểm tra `verdict.md`, cập nhật brief/code rồi `retry`. | **Chỉ bộ đếm Test** (đã chạm trần 3) |
| 9 | `review` | Review 2 phiên không đạt sau trần **4 vòng** (§15.4). | Giữ container + log 4h. | PO/Dev xử lý review findings rồi `retry`. | **Chỉ bộ đếm Review** (đã chạm trần 4) |
| 10 | `pr-closed` | PR đã mở trước đó bị đóng giữa 2 vòng hoặc trước khi merge (`R-D31`). | **Dọn container ngay** (`R-D31`), gỡ route proxy. | Mở lại PR hoặc tạo todo/nhánh mới. | **Không (0 vòng)** |
| 11 | `pr-in-use` | Tại thời điểm push phát hiện nhánh/PR đang thuộc sở hữu một todo khác (vi phạm 1 todo ↔ 1 nhánh ↔ 1 PR — `R-D38`). | Giữ container + log 4h; không push đè. | Giải phóng todo cũ hoặc tách nhánh mới rồi `retry`. | **Không (0 vòng)** |
| 12 | `capacity` | Hệ thống không thể cấp phát tài nguyên theo ràng buộc `capacity` (ví dụ cấu hình vượt `cpu_budget`/slice không thể thoả mãn hoặc bị chặn ngưỡng tài nguyên `[GAP-16]`). | Nhả slot, không gọi build mới. | Giải phóng tải / điều chỉnh cấu hình `capacity` rồi `retry`. | **Không (0 vòng)** |
| 13 | `disk` | Dung lượng trống trên `DockerRootDir` dưới ngưỡng preflight kể cả sau khi đã prune build cache có điều kiện (`R-D22`, `R-D23`, `R-V8`). | **0 lệnh `docker build`** được chạy; giữ nguyên trạng thái cũ. | Dọn dung lượng trên `DockerRootDir` (≥ 25 GB) rồi `retry`. | **Không (0 vòng)** |
| 14 | `verify-spec` | Khối YAML `verify:` trong brief bị thiếu, sai cú pháp, thiếu `id`/`type`, hoặc `type` lạ (`R-V23`, §15.2 #2). | **0 lệnh `docker build`** được chạy. | Cập nhật brief đủ schema `verify:` rồi `retry`. | **Không (0 vòng)** |
| 15 | `reconcile` | Sau restart phát hiện trạng thái trong `todos.yaml`/journal lệch không tự dung hoà được với nhãn Docker trên host (`R-V5`). | **Chỉ ghi log, tuyệt đối không tự xoá** container/image. | Người vận hành kiểm tra `intec todo stack list`, xử lý thủ công rồi `retry`/`reap`. | **Không (0 vòng)** |

> **[GAP-16]** Hai điểm nhỏ trong bảng `blocked_reason`:
> 1. §14.5 đề cập đổi tên lý do `auth → proxy-auth` (giữ `auth` cho login app), nhưng danh sách 15 mã chuẩn không có `proxy-auth` hay `auth`. **Đề xuất:** Gộp lỗi xác thực proxy vào `proxy` và lỗi đăng nhập app test vào `preview-config` (hoặc bổ sung rõ `proxy-auth` nếu cần tách khi debug).
> 2. v5 liệt kê mã `capacity` trong danh sách `blocked_reason`, nhưng `R-V9` chốt thiếu `cpu_budget` thì xếp hàng FIFO chờ chứ không block. **Đề xuất:** Chỉ dùng `blocked · capacity` khi yêu cầu của một job tự thân vượt trần cấu hình (ví dụ `preview.build.cpu > capacity.cpu_budget`) hoặc chờ capacity quá giới hạn timeout hàng đợi (nếu có theo `[GAP-08]`).

---

## 10. Bảng truy vết đầy đủ (Full Traceability Matrix — 83 mã)

### 10.1 Nhóm R-D (42 mã: `R-D1` … `R-D42`)

| Mã | Tóm tắt yêu cầu | Phân kỳ | Mục SRS | Mã AC | Kiểm chứng / Test |
|---|---|---|---|---|---|
| `R-D1` | Build từ `git archive <head-sha>`; worktree bẩn ⇒ `blocked · preview-config`, 0 vòng | IK-25a | §3.1.3, §8, §9 | `AC-01` | Unit test worktree bẩn + fake runner (DM3) |
| `R-D2` | Build context không chứa `.git`, host `node_modules`, `evidence/`, log, `.env*` | IK-25a | §3.1.3 | `AC-02` | Unit test assert danh sách file trong thư mục context (DM3) |
| `R-D3` | Tag `intec-preview/<alias>:t<todo>-r<vòng>-<sha12>`; `image_digest` + `context_digest` trong verdict | IK-25a | §3.1.3, §6.3, §7.1 | `AC-03` | Unit test đổi SHA + thiếu digest ⇒ `inconclusive` (DM12) |
| `R-D4` | 1 build/lúc (`slots.previewBuild`), FIFO; chờ slot quá ngưỡng `[GAP-08]` | IK-25a | §3.2.1, §3.4 | `AC-04`, `[GAP-08]` | Test 2 todo cùng lúc: 2 khoảng `[start,end]` không giao nhau (DM10) |
| `R-D5` | Build dùng chung `capacity.cpu_budget = 3`; buildx cap 2 CPU / 3 GB | IK-25a | §3.2.1 | `AC-05` | Assert argv buildx `--cpu-quota`/`--memory` & token budget |
| `R-D6` | `previewTimeoutMin = 40'`, stall 10' không log/layer mới; chờ slot không tính timeout | IK-25a | §3.1.3, §3.4, §4.1 | `AC-06`, `[GAP-08]` | Fake clock: chờ slot 40' không timeout; stall 10' ⇒ dừng |
| `R-D7` | Secret chỉ qua `--env-file` 0600 lúc run; `--build-arg` chỉ `NEXT_PUBLIC_*` | IK-25a | §3.1.3, §4.3 | `AC-07` | Assert argv + grep `docker history` token giả rỗng + quyền 0600 (DM4) |
| `R-D8` | Container hardening: `--cap-drop ALL`, `no-new-privileges`, `--read-only` + tmpfs, non-root, pids/nofile; cấm privileged/bind/host-net | IK-25a | §3.2.1, §4.3 | `AC-08` | Assert argv + `docker inspect` fixture (DM5) |
| `R-D9` | Không container preview nào publish cổng; chỉ proxy publish 1 cổng (`proxyPort` 9543) | IK-25a | §3.2.2, §4.3 | `AC-09` | Assert argv `-p` rỗng trên preview, chỉ có trên proxy (DM5) |
| `R-D10` | Nối `backendNetwork`, xác minh resolve backend & tenant host; sai ⇒ `blocked · preview-config`, 0 vòng | IK-25a | §3.1.3, §9 | `AC-10` | Unit test DNS/tenant probe fail ⇒ 0 vòng |
| `R-D11` | Bắt buộc credential Mongo read-only (validate onboarding ở 25a; probe thật ở IK-26) | IK-25a (+IK-26) | §2.3, §4.3, §5.1 | `AC-11` | Test validate refuse config + fixture probe mạng/DB (DM17) |
| `R-D12` | Exit ≠ 0 trong 60s đầu = lỗi code (tính vòng); `OOMKilled`/daemon = `blocked · infrastructure` (0 vòng) | IK-25a | §3.1.3, §8, §9 | `AC-12`, `[GAP-04]` | Fake runner 3 nhánh: exit 1 <60s, exit 137 OOM, daemon err |
| `R-D13` | 1 container proxy Caddy `tls internal` + healthcheck; proxy chết ⇒ `blocked · proxy`, cô lập host lỗi | IK-25a | §3.1.3, §4.4 | `AC-13` | Test route theo host, host lạ 404, 1 host lỗi không ảnh hưởng host khác (DM13) |
| `R-D14` | Hostname theo `previewBaseDomain` (mặc định `sslip.io` + IP LAN), giữ `X-Forwarded-Host/Proto` | IK-25a | §3.1.3, §7.5 | `AC-14`, `[GAP-03]` | Unit test sinh hostname + header proxy |
| `R-D15` | Tester tin CA nội bộ Caddy; chỉ fallback `-k` per-project; verdict ghi `tls:` | IK-25a | §3.1.3, §4.3, §6.3 | `AC-15` | Fixture Docker thật HTTPS qua Caddy CA + grep `verdict.md` (DM15) |
| `R-D16` | Basic auth trên proxy (1 tài khoản chung, file 0600); 401 khi thiếu; notify không chứa `user:pass`; tester qua env | IK-25a | §2.1, §4.3 | `AC-16` | Fixture Docker thật 401/200 + grep notify (DM16) |
| `R-D17` | Nhãn `intec.preview=1`, `intec.todo`, `intec.round`; mở rộng `planReap`/`stack list\|reap`; từ chối thiếu nhãn | IK-25a | §3.2.5, §5.1, §7.3 | `AC-18` | Test dọn A không đụng B, thiếu nhãn bị từ chối, idempotent (DM6) |
| `R-D18` | Restart reconcile theo nhãn: adopt / `rm -f` + xoá image cũ / không chạm + log | IK-25a | §3.1.3, §4.4 | `AC-19` | Test 3 nhánh reconcile sau restart (DM7) |
| `R-D19` | Rebuild vòng 2/3: `docker rm -f` container cũ trước khi run container mới, tag mới | IK-25a | §3.1.3 | `AC-20` | Fake runner assert thứ tự lệnh `rm -f` trước `run` |
| `R-D20` | Cancel khi đang build ⇒ kill tiến trình build ≤ 30s và nhả slot | IK-25a | §3.4, §4.1, §8 | `AC-21` | Fake runner có timestamp đo thời gian kill & giải phóng slot (DM8) |
| `R-D21` | Giữ image vòng hiện tại + trước; `blocked` giữ `previewKeepHours` (4h); sau approve giữ tới merge/PR đóng | IK-25a | §3.1.2, §4.2 | `AC-20`, `AC-22` | Fake clock kiểm tra giữ/dọn image & container theo TTL |
| `R-D22` | Cấm prune khi có build/verify chạy; chỉ prune build cache khi dưới ngưỡng & idle; vẫn thiếu ⇒ `blocked · disk` | IK-25a | §3.2.3, §9 | `AC-29` | Assert danh sách lệnh runner giả: không prune image/volume (DM9) |
| `R-D23` | Ngưỡng đĩa dùng chung `capacity.disk_floor_gb = 25` trên `DockerRootDir`; gate fail ⇒ 0 lệnh `docker build` | IK-25a | §3.2.3 | `AC-29`, `[GAP-06]` | Fake runner đĩa dưới ngưỡng ⇒ 0 lệnh `docker build` (DM9) |
| `R-D24` | Ghi `todos.yaml` atomic (`tmp + rename`); test lỗi ghi/ENOSPC không hỏng queue | IK-25a | §4.4, §7.1 | `AC-30` | Unit test mô phỏng ENOSPC giữa lúc ghi: file cũ còn nguyên (DM11) |
| `R-D25` | Log build ở `~/.config/intec/preview-logs/<todo>-r<vòng>.log`, 0600, redact, tail 2 MB, xoá cùng preview | IK-25a | §4.2, §4.3, §7.4 | `AC-31`, `[GAP-11]` | Test quyền 0600, redact token giả, cắt 2 MB, xoá khi reap |
| `R-D26` | Dashboard phục vụ log theo `todo id` trong phiên đăng nhập, chống directory traversal | IK-25a | §4.3, §5.2.2 | `AC-32`, `[GAP-13]` | Test HTTP 401 chưa login, 400/403 với `../`, 200 với id hợp lệ |
| `R-D27` | Notify nêu rõ vòng hiện tại và thời lượng build (≈20–30 phút) | IK-25a | §4.1 | `AC-33` | Snapshot nội dung notify lúc bắt đầu build |
| `R-D28` | Review 2 phiên đọc diff trên worktree (chưa PR); bỏ `gh pr ready` và `pr-draft` | IK-25a | §3.1.3, §8 | `AC-44` | Fake runner flow: review chạy trước push/PR; grep không còn `pr-draft` (DM2) |
| `R-D29` | Rebase lên `dev` trước push: không đổi ⇒ bỏ test; có đổi ⇒ smoke; conflict ⇒ `blocked · rebase` | IK-25a | §3.1.3, §8, §9 | `AC-45` | Unit test 3 nhánh rebase (no-op, changed, conflict) |
| `R-D30` | CI đỏ sau mở PR ⇒ quay worker bằng ngân sách riêng 4 vòng, không tiêu vòng test AI; lỗi hạ tầng 0 vòng | IK-25a | §3.1.3, §3.5, §9 | `AC-47`, `[GAP-10]` | Test 4 vòng CI đỏ không trừ `counters.test` |
| `R-D31` | PR bị đóng giữa 2 vòng ⇒ `blocked · pr-closed` và dọn container ngay | IK-25a | §3.1.3, §8, §9 | `AC-47` | Fake `gh` trả state `CLOSED` ⇒ dọn container + `blocked · pr-closed` |
| `R-D32` | Đổi skill `ik-coolify-onboarding` → `ik-preview-onboarding`; `intec preview plan <repo>` in kế hoạch & chờ xác nhận | IK-25a | §5.1, §12.3 | `AC-48`, `AC-50` | Test CLI `preview plan` dry-run + kiểm tra `kit.manifest.json` |
| `R-D33` | Template compose/network không chứa secret (commit repo); giá trị thật ở `~/.config/intec/stacks/` | IK-25a | §4.3, §7.4 | `AC-48` | Grep secret trong template + test đọc config từ `stacks/` |
| `R-D34` | Cập nhật `docs/previews.md`, README, DESIGN, `--help`; ghi rõ "dữ liệu test, không phải môi trường thật" | IK-25a | §1.5, §12.3 | `AC-50` | Checklist docs + grep 6 vị trí cảnh báo |
| `R-D35` | Slot tester (`testBackend`) riêng biệt; chờ slot tester không tính vào `previewTimeoutMin` | IK-25a | §3.1.3, §3.4 | `AC-34` | Fake clock: chờ 40' ở hàng đợi tester ⇒ không `blocked` |
| `R-D36` | Evidence enforcement: file tồn tại, `size > 0`, `mtime` trong vòng; AC cần đăng nhập phải có ảnh chụp | IK-25a | §6.2 | `AC-38` | Fixture verdict thiếu ảnh / file 0 byte / mtime cũ ⇒ `FAIL` |
| `R-D37` | Tiền tố dữ liệu test `ik<todo>r<vòng>-`; verdict ghi `db_state: shared` | IK-25a | §3.1.3, §6.3 | `AC-35` | Grep `verdict.md` + kiểm tra bản ghi sinh ra bởi seed |
| `R-D38` | Kiểm tra `pr-in-use` (1 todo ↔ 1 nhánh ↔ 1 PR) lúc push, không phải lúc build | IK-25a | §3.1.3, §8, §9 | `AC-45` | Test 2 todo cùng nhánh ⇒ todo thứ 2 `blocked · pr-in-use` tại bước push |
| `R-D39` | `--after <backend>` chờ backend up trước khi build/smoke | IK-25a | §3.1.3, §3.4 | `AC-10` | Fake runner: backend chưa up ⇒ 0 lệnh `docker build` |
| `R-D40` | Dọn dẹp chỉ đụng tài nguyên đúng nhãn preview; tài nguyên lạ bỏ qua + ghi log, không xoá | IK-25a | §3.2.5 | `AC-18` | Test container không nhãn nằm cạnh container preview khi `reap` (DM6) |
| `R-D41` | Verdict đổi `deployment_uuid` → `image_digest` và giữ đủ `be_image_digest`, `be_sha`, `schema_fingerprint` | IK-25a | §6.3, §7.1 | `AC-36` | Test verdict thiếu 1 trong 3 trường backend ⇒ `inconclusive` |
| `R-D42` | Xoá field webhook khỏi type; từ chối `coolify:` kèm hướng dẫn chuyển `preview:` | IK-25a | §4.4, §7.5 | `AC-49` | Unit test parse `coolify:` ⇒ `PreviewConfigError` có hướng dẫn; `rg -i coolify` rỗng (DM1) |

### 10.2 Nhóm R-V (27 mã: `R-V1` … `R-V27`)

| Mã | Tóm tắt yêu cầu | Phân kỳ | Mục SRS | Mã AC | Kiểm chứng / Test |
|---|---|---|---|---|---|
| `R-V1` | 1 module `preview-lifecycle` là projection từ `todos.yaml`, journal là audit; thêm `blocked → queued` & `cancel` trừ `merged`; tolerant read | IK-25a | §3.1.1, §8 | `AC-23`, `[GAP-01]` | Sửa/xoá journal ⇒ state vẫn đúng; test từng cặp chuyển (DM20) |
| `R-V2` | Chuyển sai thứ tự bị từ chối kèm lý do; dedupe `(todo,from,to,round,actor)` không ghi trùng | IK-25a | §3.1.1, §7.2, §8 | `AC-24` | Test chuyển sai trả lỗi; ghi lặp 100 lần ⇒ 1 bản ghi (DM20) |
| `R-V3` | Lưu `startedAt`/`endedAt` từng pha trong `run.preview`, tính thời lượng từng pha | IK-25a | §3.1.1, §7.1 | `AC-25` | Unit test hiệu số từng pha (queue/build/test/fix/review/ci) |
| `R-V4` | Giữ preview 4h khi `blocked`, đến merge/PR đóng khi `ready`; kết thúc giải phóng tài nguyên; journal xoay 30 ngày / 20 MB | IK-25a | §3.1.2, §4.2, §7.2 | `AC-22`, `AC-24`, `[GAP-02]` | Test rotation theo kích thước 20 MB & tuổi 30 ngày + TTL 4h |
| `R-V5` | Restart dựng lại trạng thái không nhân đôi vòng; journal thắng audit, nhãn Docker thắng tồn tại; lệch ⇒ `blocked · reconcile` | IK-25a | §3.1.3, §4.4, §9 | `AC-19` | Test restart ở 5 pha + ca lệch journal ≠ Docker (DM21) |
| `R-V6` | Mô hình `capacity` 1 mối, 4 tầng (`intec-preview.slice` 10 GB → `cpu_budget` 3 → `build` 2C/3G → `run` 1.5C/2G); `port_band` chỉ cho verify | IK-25a | §3.2.1, §3.2.2 | `AC-05`, `AC-09`, `AC-26`, `[GAP-05]` | `docker inspect` có `CgroupParent=/intec-preview.slice`; 3 preview + 1 verify (DM24) |
| `R-V7` | Lấy mẫu `docker stats` 15s (ring 10'/todo) + `memory.current` slice; trả cuối + max; container chết ⇒ `null`; cảnh báo 75%/90% | IK-25a (+UI 25b) | §3.2.4 | `AC-27` | Test container exit giữa lúc lấy mẫu ⇒ `null`; mock 75%/90% (DM24) |
| `R-V8` | Dung lượng theo `DockerRootDir`: trống, cache, disk delta = `docker ps -s` + image size; preflight + prune build cache | IK-25a | §3.2.3 | `AC-27`, `AC-29` | Fixture biết trước container/image size + test preflight đĩa (DM9, DM24) |
| `R-V9` | Build & verify chia sẻ `cpu_budget`: chỉ 1 hành vi là **chờ** FIFO (không cap động) | IK-25a | §3.2.1 | `AC-28` | Test verify đang chiếm budget ⇒ build chờ FIFO cho đến khi đủ token |
| `R-V10` | Không tài nguyên mồ côi: `intec.preview=1`; `stack list` hiện preview + QA + container lạ; `reap` tách preview/QA, bỏ qua lạ | IK-25a | §3.2.5, §5.1 | `AC-18` | Test 3 nhóm container trong `stack list` & `stack reap` (DM6) |
| `R-V11` | Kanban 7 cột map từ 13 state; thẻ đủ thông tin (kèm username basic auth, không mật khẩu, badge phụ Queue) | IK-25b | §3.3 | `AC-52`, `[GAP-07]` | Snapshot render 13 state → 7 cột; grep không có password (DM23) |
| `R-V12` | Kanban chỉ đọc (trừ approve/cancel/retry/send có xác nhận); pause/priority chỉ ở màn Queue | IK-25b | §3.3 | `AC-52` | UI test: không có nút pause/priority trên thẻ Kanban |
| `R-V13` | Kanban dùng được ở viewport 360 px: cột cuộn ngang trong khung, thẻ xếp dọc, không tràn trang | IK-25b | §3.3 | `AC-53` | Playwright/DOM test tại 360 px: `scrollWidth <= clientWidth` (DM23) |
| `R-V14` | Cập nhật Kanban qua SSE không reload trang; mất kết nối tự reconnect & đồng bộ lại | IK-25b | §3.3, §5.2.2 | `AC-53` | Test đóng/mở luồng SSE → UI tự đồng bộ lại (DM23) |
| `R-V15` | Bộ lọc Kanban theo `project`, `trạng thái`, `agent` (bỏ "chỉ của tôi") | IK-25b | §3.3 | `AC-53` | UI test 3 bộ lọc & xác nhận không có tùy chọn "chỉ của tôi" |
| `R-V16` | Màn Queue: vị trí chờ, chờ từ khi nào, slot worker/build, build FIFO, ETA = p50 của 20 build gần nhất (<5 mẫu ⇒ `—`) | IK-25b | §3.4 | `AC-54` | Test tính ETA với 0, 5, 25 mẫu + hiển thị vị trí chờ (DM25) |
| `R-V17` | Hành động Queue: `pause`/`resume` (global/project), `cancel`, `retry`, `priority` (không role, ghi journal kèm `actor`) | IK-25b | §2.1, §3.4 | `AC-55`, `[GAP-09]`, `[GAP-13]` | Test gọi pause bằng session thường → thành công + journal ghi `actor: dashboard` (DM25) |
| `R-V18` | API ngang quyền UI: `GET /api/queue`, `/api/todos`, `/api/todos/:id`, `/api/capacity` có `schemaVersion: "1"`, additive-only | IK-25a | §5.2 | `AC-51`, `[GAP-12]` | Contract test 4 endpoint + kiểm tra `schemaVersion: "1"` (DM22) |
| `R-V19` | Chờ slot build không tính vào `previewTimeoutMin`; UI hiện "đang chờ slot build" | IK-25b (+25a logic) | §3.3, §3.4 | `AC-06`, `AC-54`, `[GAP-08]` | Fake clock chờ slot + UI snapshot nhãn "đang chờ slot build" (DM25) |
| `R-V20` | Lint/typecheck repo đích trước build sau cài deps lockfile; không `--fix` (`git diff` rỗng); fail ⇒ 0 build, trần 5; không script ⇒ `lint: none` | IK-25a | §3.5 | `AC-42`, `AC-43` | Test repo không deps, tool tự sửa, 5 lần fail, 0 lệnh build (DM26) |
| `R-V21` | `intec-kit` tự có lint + `npm run lint` + bước CI + baseline chỉ-báo cho code cũ | **IK-28 (Ngoài IK-25a/25b)** | §1.2, §1.3, §3.5 | *(Tách sang IK-28)* | Chuyển toàn bộ sang ticket IK-28 theo §15.2 #4 (không chặn 25a/25b) |
| `R-V22` | Lint chạy trong giới hạn tài nguyên, không gọi mạng, quá 10 phút ⇒ `blocked · lint` | IK-25a | §3.5, §9 | `AC-43` | Fake clock vượt 10' ⇒ kill lint + `blocked · lint` |
| `R-V23` | Khai báo YAML `verify:` (`api`/`ui`) trong brief; thiếu/sai cú pháp/không khai kiểu ⇒ `inconclusive` + `blocked · verify-spec`, 0 vòng, 0 build | IK-25a | §6.1, §9 | `AC-37`, `[GAP-14]` | Test 4 kiểu sai (thiếu block, YAML hỏng, type lạ, thiếu id) ⇒ 0 lệnh build (DM27) |
| `R-V24` | Evidence đúng theo `type` (`api`: status + body hash + digest header; `ui`: screenshot + DOM); PASS thiếu evidence ⇒ `FAIL` | IK-25a | §6.2 | `AC-38` | Fixture HTTP thật + verdict thiếu response evidence ⇒ `FAIL` (DM27) |
| `R-V25` | Proxy chèn `x-intec-image-digest` cho mọi preview (lệch ⇒ `inconclusive`/409); API-only bắt buộc `/healthz` (thiếu ⇒ `blocked · preview-config`) | IK-25a | §6.3 | `AC-39`, `[GAP-15]` | Test 3 preview (web, api, api thiếu `/healthz`) + sửa nhãn ⇒ 409 |
| `R-V26` | `intec todo show <id> --json` dùng chung 1 hàm serialize với `GET /api/todos/:id`; khớp `state.md` | IK-25a | §5.1, §5.2 | `AC-40` | Test so sánh key-by-key CLI `--json` vs API + snapshot `state.md` (DM22) |
| `R-V27` | Docs có công thức 3 bước verify cho agent (`curl -u` → `verdict.md`/API → so digest) | IK-25a | §6.4, §12.3 | `AC-41` | Review README + `docs/previews.md` đủ 3 bước copy-paste |

### 10.3 Nhóm R-PV (14 mã: `R-PV-01` … `R-PV-14`)

| Mã | Tóm tắt yêu cầu | Phân kỳ | Mục SRS | Mã AC | Kiểm chứng / Test |
|---|---|---|---|---|---|
| `R-PV-01` | Có bảng Trạng thái × Tài nguyên trong docs và code khớp từng ô | IK-25a | §3.1.2 | `AC-22` | Test assert tài nguyên còn/mất tại từng state + docs review |
| `R-PV-02` | Nhãn tài nguyên mang đủ vòng: `intec.preview=1`, `intec.todo=<id>`, `intec.round=<n>` | IK-25a | §3.2.5, §7.3 | `AC-18` | `docker inspect` 2 vòng liên tiếp ⇒ 2 giá trị `intec.round` khác nhau |
| `R-PV-03` | Cùng todo nhiều vòng ⇒ một route duy nhất, proxy thay route cũ (không tạo host thứ 2) | IK-25a | §3.1.3 | `AC-14`, `[GAP-03]` | Chạy 2 vòng liên tiếp ⇒ đếm số route trên proxy = 1 |
| `R-PV-04` | Người xem link: PO, tester, worker; access log ghi user nhưng không ghi header `Authorization` | IK-25a | §4.3 | `AC-16` | Test 401/200 + grep access log không có `Authorization` / mật khẩu |
| `R-PV-05` | PO mở link qua nút "Mở preview" trên Dashboard (API đã đăng nhập đọc file 0600 server); notify không có `user:pass` | IK-25a | §4.3, §5.2.2 | `AC-17`, `[GAP-13]` | Gọi API không đăng nhập ⇒ 401, không trả credential |
| `R-PV-06` | Xoay mật khẩu basic auth mỗi 30 ngày và khi offboard; credential cũ trả 401 ngay | IK-25a | §4.3 | `AC-17` | Đổi file 0600 + reload proxy + `curl` mật khẩu cũ ⇒ 401, mới ⇒ 200 |
| `R-PV-07` | Build fail ⇒ notify có exit code + 100 dòng cuối đã redact | IK-25a | §3.1.3, §4.3 | `AC-33`, `[GAP-11]` | Fixture build fail chứa token giả ⇒ notify có exit code, không lộ token |
| `R-PV-08` | Seed chạy sau container up, trước smoke; seed fail ⇒ `blocked · preview-config`, 0 vòng | IK-25a | §3.1.3, §9 | `AC-35` | Fake runner assert thứ tự `run → up → seed → smoke`; seed exit 1 ⇒ 0 vòng |
| `R-PV-09` | Mỗi vòng ghi `schema_fingerprint`; đổi giữa các vòng ⇒ `inconclusive` | IK-25a | §6.3, §7.1 | `AC-36` | Test giả lập đổi `schema_fingerprint` ở vòng 2 ⇒ `inconclusive` |
| `R-PV-10` | Dữ liệu seed giữ tới khi dọn preview (kể cả sau PASS), không xoá ngay | IK-25a | §3.1.2, §4.2 | `AC-35` | Kiểm tra bản ghi seed vẫn tồn tại sau `PASS` / `approve` |
| `R-PV-11` | Seed tuyệt đối không `UPDATE`/`DELETE` ngoài prefix (mọi SQL có `WHERE` prefix) | IK-25a | §3.1.3, §4.3 | `AC-35` | Test static check & chạy seed không chạm bản ghi ngoài prefix |
| `R-PV-12` | Push fail ⇒ `blocked · push`, giữ container + log, không tiêu vòng test | IK-25a | §3.1.3, §8, §9 | `AC-46` | Fake `git push` exit 1 ⇒ `blocked · push`, container/log còn nguyên, `test` không tăng |
| `R-PV-13` | PR chỉ tạo 1 lần; vòng review-fix/CI-fix sau dùng lại PR đó | IK-25a | §3.1.3 | `AC-46` | Fake `gh`: 2 lần pass review ⇒ đúng 1 lần gọi `gh pr create` |
| `R-PV-14` | Verdict ghi `base_sha` sau rebase | IK-25a | §3.1.3, §6.3 | `AC-36` | Assert header `base_sha` có mặt và khớp `git rev-parse` sau rebase |

*Kiểm đếm truy vết:* **42 (`R-D`) + 27 (`R-V`) + 14 (`R-PV`) = 83/83 mã** (trong đó `R-V21` ghi nhận tường minh đã tách sang IK-28; 82 mã còn lại đều có mục SRS và AC kiểm được).

---

## 11. Tiêu chí nghiệm thu (AC) chi tiết theo mã

### Nhóm A — Build & nguồn gốc image
- **`AC-01` (`R-D1`):** Given một worktree có file chưa commit (`git status --porcelain` khác rỗng); When queue chuẩn bị bước vào pha build; Then queue từ chối build với `0` lệnh `docker build`, chuyển todo sang `blocked` với `blocked_reason = preview-config`, và không tăng bộ đếm vòng nào. Khi worktree sạch, nguồn build phải được xuất bằng `git archive <head-sha>` ra thư mục tạm.
- **`AC-02` (`R-D2`):** Given một repo chứa `.git`, `node_modules`, `evidence/`, file `*.log`, và `.env.local` trong worktree; When tạo thư mục build context từ `git archive`; Then danh sách file trong build context không chứa bất kỳ mục nào thuộc `.git`, host `node_modules`, `evidence/`, file log build, hay `.env*`.
- **`AC-03` (`R-D3`):** Given todo `#116` vòng `2` ở commit `sha12`; When build thành công; Then image có tag đúng mẫu `intec-preview/<alias>:t116-r2-<sha12>`, và header `verdict.md` chứa đủ `image_digest` và `context_digest`; nếu đổi SHA thì sinh tag và `image_digest` mới; nếu thiếu một trong hai digest trong verdict thì kết quả xếp `inconclusive`.
- **`AC-04` (`R-D4`):** Given 2 todo A (vào preview trước) và B (vào preview sau) cùng sẵn sàng build; When chạy trên fake runner ghi timestamp `[start, end]`; Then `[start_A, end_A]` và `[start_B, end_B]` không giao nhau và A hoàn thành trước khi B bắt đầu build (FIFO).
- **`AC-05` (`R-D5`, `R-V6`):** Given cấu hình mặc định `capacity.cpu_budget = 3` và `preview.build = { cpu: 2, memoryGb: 3 }`; When buildx được gọi; Then lệnh `docker buildx` chứa đúng cờ giới hạn CPU (2 CPU) và RAM (3 GB), đồng thời lượng token tiêu thụ trừ trực tiếp vào `capacity.cpu_budget`.
- **`AC-06` (`R-D6`, `R-V19`):** Given `previewTimeoutMin = 40`; (a) When todo chờ slot `previewBuild` đủ 40 phút trên fake clock; Then todo không bị timeout; (b) When build đang chạy nhưng log không dài thêm và không có layer mới trong 10 phút liên tiếp; Then tiến trình build bị dừng và chuyển `blocked · infrastructure`.
- **`AC-07` (`R-D7`):** Given cấu hình chứa biến bí mật `DB_PASSWORD=fake_secret_123` và biến công khai `NEXT_PUBLIC_API=https://x`; When build và run container; Then argv `docker buildx` không chứa `DB_PASSWORD` (chỉ được chứa `NEXT_PUBLIC_*`), `docker history` grep `fake_secret_123` trả rỗng, argv `docker run` không chứa `-e KEY=VAL` bí mật, file `--env-file` có quyền `0600` (nếu quyền rộng hơn `0600` thì từ chối chạy).

### Nhóm B — Container hardening, mạng & DB
- **`AC-08` (`R-D8`):** Given lệnh `docker run` sinh ra cho container preview (và `docker inspect` trên fixture thật); When kiểm tra cờ và cấu hình container; Then có đủ `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` (kèm tmpfs nếu cần), user non-root, `--pids-limit`, `--ulimit nofile`, và tuyệt đối không có `--privileged`, không `-v`/bind-mount host, không `--network host`.
- **`AC-09` (`R-D9`, `R-V6`):** Given 3 preview và 1 tác vụ `verify` chạy đồng thời; When kiểm tra argv và phân bổ cổng; Then không container preview nào có cờ `-p` hay lấy cổng từ `port_band` `[3100, 3999]`, chỉ container proxy Caddy publish đúng 1 cổng `proxyPort` (mặc định `9543`).
- **`AC-10` (`R-D10`, `R-D39`):** (a) Given todo khai `--after <backend>` nhưng backend chưa up; When tới lượt build; Then có `0` lệnh `docker build` được gọi; (b) Given container preview không resolve được `backendNetwork` target hoặc tenant host trỏ sai container; When chạy pre-test probe; Then todo chuyển `blocked · preview-config` và không tiêu vòng test.
- **`AC-11` (`R-D11`):** (a) Given dự án khai báo Mongo nhưng thiếu credential read-only; When chạy onboarding/parse config; Then hệ thống từ chối lưu cấu hình; (b) Given fixture container preview chạy thật (DM17 / IK-26); When chạy probe mạng/DB từ trong container; Then ghi nhận đầy đủ đích chạm được, và test trả **đỏ** nếu cấu hình cho phép ghi vào Mongo.
- **`AC-12` (`R-D12`):** Given container preview khởi động thất bại trên fake runner; (a) When exit ≠ 0 trong 60s đầu (không phải OOM/daemon); Then xếp lỗi code và tăng bộ đếm vòng test; (b) When trạng thái là `OOMKilled` (exit 137) hoặc lỗi Docker daemon; Then chuyển `blocked · infrastructure` và không tiêu vòng nào.

### Nhóm C — Proxy, TLS & quyền xem link
- **`AC-13` (`R-D13`):** Given proxy Caddy phục vụ 2 host preview A và B; When gửi request tới host lạ ⇒ trả HTTP `404`; When container A lỗi/chết ⇒ host B vẫn trả HTTP `200`; When container proxy chết/fail healthcheck ⇒ todo chuyển `blocked · proxy` (không tính test fail).
- **`AC-14` (`R-D14`, `R-PV-03`):** Given cấu hình `previewBaseDomain` và todo `#116` chạy 2 vòng liên tiếp; When kiểm tra cấu hình proxy và header upstream; Then chỉ tồn tại đúng **1 route** cho todo `#116` (route mới thay thế route cũ), và request tới container giữ nguyên `X-Forwarded-Host` và `X-Forwarded-Proto`.
- **`AC-15` (`R-D15`):** Given fixture chạy Docker thật qua proxy Caddy `tls internal`; When tester gọi HTTPS bằng CA nội bộ của Caddy; Then nhận HTTP `200` không cần tắt kiểm TLS toàn cục và `verdict.md` ghi `tls: caddy-internal`; chỉ khi dự án bật fallback riêng mới dùng `-k` và ghi `tls: ignored`.
- **`AC-16` (`R-D16`, `R-PV-04`):** Given fixture chạy Docker thật qua proxy Caddy có basic auth (mật khẩu lưu file `0600`); When gọi không credential ⇒ HTTP `401`; When gọi đủ credential ⇒ HTTP `200`; access log proxy chứa username nhưng grep header `Authorization` và mật khẩu trả rỗng; nội dung notify gửi PO không chứa chuỗi `user:pass`.
- **`AC-17` (`R-PV-05`, `R-PV-06`):** (a) When gọi endpoint nút "Mở preview" chưa đăng nhập Dashboard ⇒ HTTP `401`, không trả credential; When đã đăng nhập ⇒ trả credential đọc từ file `0600` server; (b) When xoay mật khẩu basic auth và reload proxy ⇒ `curl` bằng mật khẩu cũ trả ngay `401`, mật khẩu mới trả `200`.

### Nhóm D — Vòng đời, nhãn, dọn dẹp & restart
- **`AC-18` (`R-D17`, `R-D40`, `R-V10`, `R-PV-02`):** Given 2 todo preview A (vòng 1 và vòng 2), B, 1 container QA và 1 container không nhãn chạy cạnh nhau; When chạy `intec todo stack list` ⇒ hiện đủ 3 nhóm và `docker inspect` thấy `intec.preview=1`, `intec.todo`, `intec.round` khác nhau giữa 2 vòng; When chạy `reap` cho A ⇒ chỉ xoá tài nguyên của A, không chạm B/QA/container không nhãn (container lạ chỉ ghi log), gọi `reap` lần 2 vẫn thoát mã `0`.
- **`AC-19` (`R-D18`, `R-V5`):** Given `intec` restart ở từng pha (`queued`, `building`, `testing`, `reviewing`, `pr_open`); When lần `todo run` đầu tiên chạy reconcile; Then todo đang ở substate preview được adopt đúng trạng thái và giữ nguyên số vòng (không nhân đôi), container của todo đã kết thúc bị `rm -f` + xoá image cũ, container nhãn lạ không bị chạm (chỉ log), và nếu nhãn Docker lệch không dung hoà được với journal/state ⇒ chuyển `blocked · reconcile`, chỉ log, không xoá.
- **`AC-20` (`R-D19`, `R-D21`):** Given todo ở vòng 2 đang chuẩn bị rebuild sang vòng 3; When thực hiện rebuild và dọn; Then `docker rm -f` container vòng 2 được gọi **trước** `docker run` container vòng 3; image vòng 3 và vòng 2 được giữ lại, image vòng 1 bị xoá.
- **`AC-21` (`R-D20`):** Given todo đang ở pha `building` trên fake runner có timestamp; When kích hoạt `cancel`; Then tiến trình build nhận tín hiệu kết thúc trong `≤ 30` giây và `slots.previewBuild` được giải phóng ngay sau đó.
- **`AC-22` (`R-D21`, `R-V4`, `R-PV-01`):** Given fake clock kiểm tra vòng đời từng trạng thái; (a) When todo ở `blocked` quá `previewKeepHours` (4 giờ) ⇒ tài nguyên preview được dọn; (b) When todo ở `ready` ⇒ giữ tài nguyên cho tới khi `merged` hoặc `pr-closed` mới dọn; (c) Tại mỗi state trong bảng §3.1.2, tập tài nguyên tồn tại trên hệ thống khớp từng ô của bảng.
- **`AC-23` (`R-V1`):** Given `todos.yaml` đang có todo ở các trạng thái hợp lệ; (a) When sửa tay hoặc xoá file `preview-journal.jsonl` ⇒ API và CLI vẫn trả đúng trạng thái vòng đời dẫn xuất từ `todos.yaml`; (b) When `todos.yaml` chứa một tên state lạ ⇒ parser đọc tolerant, không crash và không làm mất todo; (c) Thực hiện được `blocked → queued` khi retry và `<mọi state trừ merged> → cancelled`.
- **`AC-24` (`R-V2`, `R-V4`):** (a) When gọi chuyển trạng thái sai thứ tự (vd `queued → ready`) ⇒ bị từ chối với mã lỗi rõ ràng và state không đổi; (b) When gọi chuyển lặp 100 lần cùng `(todo, from, to, round, actor)` ⇒ `preview-journal.jsonl` chỉ ghi đúng `1` dòng; (c) When journal đạt 30 ngày tuổi hoặc dung lượng `> 20 MB` ⇒ tự động xoay vòng file.
- **`AC-25` (`R-V3`):** Given todo đi qua các pha `queue`, `lint`, `build`, `start`, `test`, `fix`, `review`, `ci`; When hoàn tất mỗi pha; Then `run.preview.phases.<phase>` có đủ `startedAt` và `endedAt` hợp lệ và API trả thời lượng bằng `endedAt - startedAt`.

### Nhóm E — Tài nguyên 4 tầng, đĩa & an toàn queue
- **`AC-26` (`R-V6`, §16):** (a) Given máy Ubuntu dùng systemd cgroup driver đã cài `intec-preview.slice`; When chạy container preview và builder ⇒ `docker inspect` có `CgroupParent=/intec-preview.slice`, `systemctl show intec-preview.slice -p MemoryMax` trả `10G`, và container preview nhận đúng cap `1.5 CPU / 2 GB`; (b) Given daemon không dùng systemd cgroup driver; When chạy preview ⇒ API báo `capacity.slice: none` và `verdict.md` ghi `degraded`.
- **`AC-27` (`R-V7`, `R-V8`):** Given container preview đang chạy và fixture biết trước `containerSize` + `imageSize`; When bộ thu thập mẫu 15s hoạt động; Then ring buffer giữ tối đa 10 phút/todo, `/api/capacity` trả mẫu cuối + max CPU/RAM, `memory.current` của `intec-preview.slice`, và `diskDelta = containerSize + imageSize`; bật cờ cảnh báo ở `≥ 75%` và `≥ 90%`; khi container exit giữa lúc lấy mẫu ⇒ trả `null` không phát sinh HTTP 500.
- **`AC-28` (`R-V9`):** Given `capacity.cpu_budget = 3` và một tác vụ `verify` đang chiếm budget; When một todo preview cần build; Then build xếp hàng FIFO chờ đủ token (không giảm cap CPU buildx để chen vào), và chỉ khởi động khi có đủ cả `slots.previewBuild` lẫn token `cpu_budget`.
- **`AC-29` (`R-D22`, `R-D23`, `R-V8`):** Given `DockerRootDir` có dung lượng trống dưới ngưỡng preflight; (a) When có build hoặc verify đang chạy ⇒ **không** chạy lệnh `prune` nào; (b) When hệ thống rảnh ⇒ chỉ chạy `docker builder prune` (không `image prune`, không `volume prune`), sau đó kiểm lại; (c) When sau prune vẫn dưới ngưỡng ⇒ trả `blocked · disk` và khẳng định có `0` lệnh `docker build`.
- **`AC-30` (`R-D24`):** Given `todos.yaml` hợp lệ trên đĩa; When mô phỏng lỗi `ENOSPC`/I/O error giữa quá trình ghi file tạm; Then file `todos.yaml` gốc vẫn giữ nguyên nội dung cũ, đọc/parse lại thành công không mất todo nào của mọi dự án.

### Nhóm F — Log, hiển thị & thông báo
- **`AC-31` (`R-D25`):** Given quá trình build sinh log > 2 MB có chứa chuỗi secret mẫu; When lưu và truy xuất log; Then file nằm tại `~/.config/intec/preview-logs/<todo>-r<vòng>.log` (ngoài worktree) với quyền `0600`, đầu ra hiển thị bị cắt tail tối đa 2 MB và đã redact toàn bộ secret, và file bị xoá ngay khi dọn preview.
- **`AC-32` (`R-D26`):** Given endpoint xem log trên Dashboard; When gọi khi chưa đăng nhập ⇒ HTTP `401`; When truyền tham số chứa `../` hoặc đường dẫn tuyệt đối ⇒ bị từ chối (`400`/`403`); When truyền `todo id` hợp lệ trong phiên đã đăng nhập ⇒ trả log đã redact của đúng todo đó.
- **`AC-33` (`R-D27`, `R-PV-07`):** (a) When todo bắt đầu pha build ⇒ thông báo gửi PO chứa số vòng hiện tại và thời lượng dự kiến (`20–30 phút`); (b) When build fail trên fixture có token giả ⇒ thông báo gửi PO chứa exit code và tối đa 100 dòng cuối đã redact (không chứa token giả).

### Nhóm G — Seed, Tester, Evidence & Hợp đồng Verify
- **`AC-34` (`R-D35`):** Given 1 tester đang bận trên cùng `testBackend`; When todo thứ 2 chờ slot tester trong 40 phút trên fake clock; Then todo thứ 2 không bị chuyển `blocked` do `previewTimeoutMin`.
- **`AC-35` (`R-D37`, `R-PV-08`, `R-PV-10`, `R-PV-11`):** Given dự án có bước seed; (a) Fake runner khẳng định thứ tự `container up → seed → smoke`; (b) Nếu seed fail ⇒ `blocked · preview-config`, `0` vòng; (c) Mọi bản ghi seed mang tiền tố `ik<todo>r<vòng>-`, mọi câu `UPDATE`/`DELETE` trong seed đều có `WHERE` theo tiền tố (không đụng bản ghi ngoài prefix); (d) `verdict.md` ghi `db_state: shared` và dữ liệu seed vẫn còn sau `PASS`/`approve` cho tới khi dọn preview.
- **`AC-36` (`R-D41`, `R-PV-09`, `R-PV-14`):** Given `verdict.md` của một vòng test; (a) Thiếu `be_image_digest`, `be_sha` hoặc `schema_fingerprint` ⇒ kết quả `inconclusive`; (b) Giả lập `schema_fingerprint` vòng 2 khác vòng 1 ⇒ kết quả `inconclusive` (0 vòng); (c) Sau rebase, `verdict.md` bắt buộc có `base_sha` khớp commit base mới.
- **`AC-37` (`R-V23`):** Given 4 trường hợp brief lỗi: (1) thiếu khối `verify:`, (2) YAML hỏng cú pháp, (3) `type` lạ ngoài `api|ui`, (4) AC thiếu `id`/thiếu `type`; When queue xử lý todo; Then cả 4 trường hợp đều trả `inconclusive` + `blocked · verify-spec`, `0` vòng test và `0` lệnh `docker build`.
- **`AC-38` (`R-D36`, `R-V24`):** Given fixture có cả tiêu chí `type: api` (chạy HTTP thật) và `type: ui`; (a) When tester trả `PASS` cho `type: api` nhưng thiếu status/body hash/`x-intec-image-digest` ⇒ hệ thống hạ xuống `FAIL`; (b) When tester trả `PASS` cho `type: ui` (hoặc AC cần đăng nhập) nhưng thiếu screenshot, file `size == 0`, hoặc `mtime` ngoài cửa sổ vòng ⇒ hệ thống hạ xuống `FAIL`; (c) Đủ bằng chứng đúng loại ⇒ chấp nhận `PASS`.
- **`AC-39` (`R-V25`):** Given 3 fixture preview: (1) web app, (2) API-only có `/healthz`, (3) API-only thiếu `/healthz`; When chạy qua proxy Caddy; Then (1) và (2) mọi response đều có header `x-intec-image-digest` khớp nhãn container; sửa nhãn lệch verdict ⇒ trả `inconclusive` / `409`; (3) chuyển `blocked · preview-config` (0 vòng).
- **`AC-40` (`R-V26`):** Given todo `#116` đang tồn tại trong `todos.yaml`; When gọi `intec todo show 116 --json` và `GET /api/todos/116`; Then hai payload JSON bằng nhau theo từng khoá (dùng chung 1 hàm serialize) và nhất quán dữ liệu với `/api/todos/116.md` / `/api/state.md`.
- **`AC-41` (`R-V27`):** Given tài liệu `README.md` và `docs/previews.md`; When rà soát mục "Verify a task yourself (agent recipe)"; Then có đủ 3 bước copy-paste được (`curl -u` preview → đọc `verdict.md` hoặc `/api/todos/:id` / `todo show --json` → so sánh `x-intec-image-digest` với `image_digest`).

### Nhóm H — Lint gate
- **`AC-42` (`R-V20`):** (a) Given repo đích có script `lint`/`typecheck` và worktree chưa có `node_modules`; When chạy lint gate ⇒ cài deps theo lockfile rồi chạy lint trên host không có cờ `--fix`; (b) Given tool lint tự sửa file làm `git diff` không rỗng ⇒ chuyển `inconclusive` (không sang build); (c) Given repo không có script `lint`/`typecheck` ⇒ bỏ qua cổng lint và ghi `lint: none` vào `verdict.md`.
- **`AC-43` (`R-V20`, `R-V22`):** (a) Given repo đích có lỗi lint; When chạy lint gate ⇒ `0` lệnh `docker build` được gọi, trả worker kèm N lỗi đầu tiên, không tăng `counters.test`; thất bại 5 lần liên tiếp ⇒ `blocked · lint`; (b) When lệnh lint chạy quá 10 phút trên fake clock ⇒ tiến trình bị dừng và chuyển `blocked · lint` (không phải `infrastructure`).

### Nhóm I — Review, Rebase, Push, PR & CI
- **`AC-44` (`R-D28`):** Given AI Tester trả `PASS` trên fake runner; When sang pha review; Then review 2 phiên đọc diff trực tiếp trên worktree trước khi gọi `git push`/`gh pr create`, không tồn tại trạng thái `pr-draft` hay lệnh `gh pr ready`; hết 4 vòng review ⇒ `blocked · review`.
- **`AC-45` (`R-D29`, `R-D38`):** Given review đạt và bước chuẩn bị push; (a) Rebase lên `dev` không đổi diff ⇒ bỏ qua smoke/test; (b) Rebase đổi diff ⇒ chạy lại smoke (không chạy full test); (c) Rebase conflict ⇒ `blocked · rebase` (0 vòng); (d) Có todo khác đang sở hữu cùng nhánh/PR tại thời điểm push ⇒ `blocked · pr-in-use` (0 vòng).
- **`AC-46` (`R-PV-12`, `R-PV-13`):** (a) Given `git push` trả exit code `1`; Then chuyển `blocked · push`, giữ nguyên container preview và build log, `counters.test` không đổi; (b) Given todo đã mở PR Ready rồi quay lại vòng review-fix và đạt lại lần 2; Then tổng số lần gọi `gh pr create` bằng `1` (tái sử dụng PR cũ).
- **`AC-47` (`R-D30`, `R-D31`):** (a) Given PR đang ở `pr_open` gặp CI đỏ do code; Then quay về worker dùng `counters.ci` (trần 4), `counters.test` không đổi; chạm trần 4 ⇒ `blocked · ci`; lỗi hạ tầng CI không tăng `counters.ci`; (b) Given PR bị đóng giữa 2 vòng ⇒ chuyển `blocked · pr-closed` và dọn container preview ngay.

### Nhóm J — Onboarding, Tương thích ngược & Tài liệu
- **`AC-48` (`R-D32`, `R-D33`, §16.1):** Given lệnh `intec preview plan <repo>`; When chạy lần đầu; Then in ra đầy đủ kế hoạch (port, env, submodule, DB test, tài khoản test, network backend, kiểm tra `intec-preview.slice` — thiếu thì in unit file yêu cầu cài root, không tự `sudo`) và không ghi file cho tới khi người duyệt xác nhận; mọi template compose/network trong repo không chứa secret, giá trị thật nằm ở `~/.config/intec/stacks/`.
- **`AC-49` (`R-D42`, DM1, DM14):** (a) Chạy `rg -i coolify src web docs skills --glob '!**/dist/**'` trả rỗng; (b) Parse cấu hình có khoá `coolify:` trả lỗi `PreviewConfigError` có hướng dẫn chuyển sang `preview:`, và các field `appUuid`/`fallbackPollMin` bị xoá khỏi TypeScript type; (c) Dự án không khai `preview:` có snapshot chuỗi lệnh giống hệt trước khi thay đổi.
- **`AC-50` (`R-D32`, `R-D34`, §14.4, §15.5):** Given PR hoàn tất (25a và 25b); When kiểm tra bộ tài liệu theo danh sách §12.3; Then có đủ 18 mục trong `docs/previews.md`, `docs/api.md`, `docs/kanban.md`, cập nhật `README.md`, `DESIGN.md`, `--help`, skill `ik-preview-onboarding` + `kit.manifest.json`, `CHANGELOG`, và xuất hiện đủ 6 vị trí cảnh báo "dữ liệu test, không phải môi trường thật".

### Nhóm K — HTTP API, Kanban & Queue
- **`AC-51` (`R-V18`, DM22):** Given các endpoint `GET /api/queue`, `GET /api/todos`, `GET /api/todos/:id`, `GET /api/capacity`, `GET /api/state`; When gọi bằng phiên hợp lệ; Then tất cả trả `schemaVersion: "1"` và đủ trường tối thiểu quy định tại §5.2.2, không xoá/đổi kiểu bất kỳ trường cũ nào của `/api/state` và `/api/state.md`.
- **`AC-52` (`R-V11`, `R-V12`, DM23):** Given Dashboard mở view Kanban (IK-25b); When render đủ 13 state; Then hiển thị đúng 7 cột (`Queue`, `Running`, `Build/Test`, `Fixing`, `Review`, `Ready`, `Blocked`), thẻ hiển thị đủ id/tiêu đề/project/agent-model/vòng `n/3`/username basic auth (tuyệt đối không có mật khẩu trong DOM/JSON)/badge dữ liệu test/thời lượng pha/chip tài nguyên/lý do chặn; cột Queue có badge phân biệt "chờ worker slot" vs "chờ build slot"; trên thẻ không có nút `pause`/`priority`.
- **`AC-53` (`R-V13`, `R-V14`, `R-V15`, DM23):** Given view Kanban; (a) Ở viewport `360 px` ⇒ cột cuộn ngang trong container, thẻ xếp dọc, trang không tràn ngang (`scrollWidth <= clientWidth`); (b) Khi đẩy sự kiện qua SSE `/api/events` ⇒ UI cập nhật không reload trang; ngắt kết nối SSE rồi nối lại ⇒ UI tự đồng bộ lại; (c) Bộ lọc hoạt động với `project`, `trạng thái`, `agent` và không tồn tại tùy chọn "chỉ của tôi".
- **`AC-54` (`R-V16`, `R-V19`, DM25):** Given màn Queue (IK-25b); When hiển thị các todo đang chờ; Then thể hiện đúng vị trí chờ, thời điểm bắt đầu chờ, slot worker (`N/M`) và build (`0/1`), nhãn "đang chờ slot build" khi chờ `slots.previewBuild`, và ETA = p50 của 20 lần build gần nhất theo project (kiểm chứng với 0 mẫu ⇒ `—`, 4 mẫu ⇒ `—`, 5 mẫu và 25 mẫu ⇒ đúng trung vị của 5/20 mẫu gần nhất).
- **`AC-55` (`R-V17`, DM25):** Given phiên Dashboard đăng nhập bằng mật khẩu chung (không có role); When gọi `pause` (toàn cục hoặc theo project) trong lúc có 1 build đang chạy ⇒ todo/build mới không khởi động nhưng build đang chạy tiếp tục tới khi xong, `preview-journal.jsonl` ghi `actor: dashboard`; When gọi `resume` ⇒ không nhân đôi vòng; When gọi `priority` / `cancel` / `retry` ⇒ thao tác thành công và ghi đủ journal.

---

## 12. Thuật ngữ, bảng ánh xạ tên cũ → mới, tài liệu phải sửa & câu hỏi còn mở

### 12.1 Thuật ngữ thống nhất
- **`PreviewState`:** Tập 13 trạng thái vòng đời chuẩn (`queued`, `running`, `linting`, `fixing`, `building`, `starting`, `testing`, `reviewing`, `pr_open`, `ready`, `blocked`, `merged`, `cancelled`).
- **`slots.previewBuild` vs `building`:** `slots.previewBuild` là tài nguyên slot đồng thời duy nhất (tối đa 1) dùng để cấp phép build; `building` là một trạng thái pha trong `PreviewState`.
- **`verify` (IK-9) vs `lint` (IK-25):** `verify` là kiểm tra lớp 1 trước push (chạy trong `port_band`); `lint` là cổng chạy lint/typecheck repo đích trước khi `docker build`. Không gọi lint là verify.
- **4 tầng tài nguyên:** `preview.slice` (`intec-preview.slice`, 10 GB / 300% CPU) → `capacity.cpu_budget` (3) → `preview.build` (2 CPU / 3 GB) → `preview.run` (1,5 CPU / 2 GB).
- **`actor`:** Nhãn truy vết trong journal (`queue | cli | dashboard | bot:<name>`), không phải danh tính phân quyền.
- **`verdict.md`:** Hồ sơ kết quả kiểm thử do AI Tester sinh ra, mang đầy đủ danh tính bản dựng (`image_digest`, `context_digest`, `env_fingerprint`, 3 trường backend, `base_sha`, `tls`, `lint`, `db_state`).

### 12.2 Bảng ánh xạ tên cũ → mới (§14.5 & §4 bản phân tích)

| Tên cũ (PR #34 / v3) | Tên mới chốt (v5) | Hành động / Ghi chú |
|---|---|---|
| `coolify:` (khoá config) | `preview:` | Từ chối `coolify:` kèm thông báo hướng dẫn (không auto-migrate) |
| `CoolifyProjectConfig` | `PreviewProjectConfig` | Đổi tên type |
| `parseCoolifyConfig` | `parsePreviewConfig` | Đổi tên hàm |
| `CoolifyConfigError` | `PreviewConfigError` | Đổi tên lớp lỗi |
| `COOLIFY_*` | `PREVIEW_*` | Đổi prefix biến/hằng số |
| `src/coolify.ts` | `src/preview-config.ts` + `src/docker-preview.ts` | Xoá `src/coolify.ts`, giữ `src/preview.ts` làm flow |
| `~/.config/intec/coolify.json` | `~/.config/intec/preview.json` | Xoá file cũ, không migrate |
| `coolify-events.json` | `preview-journal.jsonl` | Xoá file cũ; chuyển sang JSONL append-only |
| `deployment_uuid` / `deploymentUuid` | `image_digest` | Đổi trong `todos.yaml`, `verdict.md`, API |
| `beDeploymentUuid` | `be_image_digest` (kèm `be_sha`, `schema_fingerprint`) | Đổi trong `verdict.md` |
| `deploymentUrl` | `preview_url` | Không lưu `containerId` trong state |
| `httpsPort: 9443` | `proxyPort: 9543` | Chỉ container proxy publish cổng này |
| `pr-draft`, `gh pr ready` | *(bỏ hẳn)* | Chỉ mở PR Ready sau test + review đạt (Q1) |
| `pr-draft`, `preview-building`, `ai-testing`, `pr-ready` (substate cũ) | 13 state `PreviewState` | Migrate khi đọc nếu gặp: `pr-draft→building`, `preview-building→building`, `ai-testing→testing`, `pr-ready→ready` |
| `appUuid`, `fallbackPollMin`, `previewHostTemplate` | *(bỏ hẳn)* / `previewBaseDomain` | Xoá khỏi type, không parse im lặng |
| `POST /hooks/coolify/<token>` | *(bỏ hẳn)* | Gỡ route webhook |
| `blocked · coolify-config` | `blocked · preview-config` | Đổi mã lý do |
| `blocked · auth` (proxy) | `blocked · proxy` hoặc `proxy-auth` `[GAP-16]` | Giữ rõ phân biệt với login app |
| `docs/coolify-previews.md` | `docs/previews.md` | Xoá file cũ |
| Skill `ik-coolify-onboarding` | Skill `ik-preview-onboarding` | Đổi thư mục + cập nhật `kit.manifest.json` |
| Route `/todos` | Giữ `/todos`, thêm view `?view=kanban` | Không phá route cũ |

### 12.3 Tài liệu & thành phần phải sửa trong cùng PR

#### Trong PR **IK-25a** (`feat/ik-25a-docker-preview`)
1. **`docs/previews.md`** (xoá `docs/coolify-previews.md`) — đủ **18 mục**:
   - Mục 1–13 (§14.4): cảnh báo "dữ liệu test, không phải môi trường thật"; what changed; block `preview:` + bảng đầy đủ field (và field bị bỏ); yêu cầu máy; kiến trúc + ranh giới tin cậy (code worker untrusted); bảng vòng đời × tài nguyên + nhãn + reconcile sau restart; quyền xem & bảo mật (basic auth, file 0600, nút "Mở preview", rotation 30 ngày, redact); luồng queue + bảng 15 lý do `blocked`; tester contract (`QA_BASE_URL`, `QA_USERNAME/PASSWORD`, CA, prefix, bảng trường verdict, evidence); build log (path, retention, route, redact); onboarding/offboarding (`intec preview plan`, refusal, seed-only, `~/.config/intec/stacks/`, **bước dừng & xoá `coolify-proxy`/`coolify-sentinel` + network của chúng không xoá dữ liệu Coolify**); backward compat từ chối `coolify:`; known limitations + troubleshooting.
   - Mục 14–18 (§15.5 & §16.3):
     - **14. Lifecycle:** 13 state, bảng state × tài nguyên, journal + dedupe + retention 30d/20MB, precedence journal vs Docker.
     - **15. Capacity:** bảng **4 tầng** (`intec-preview.slice` 10 GB → `cpu_budget` 3 → `build` 2C/3G → `run` 1.5C/2G), file unit systemd, điều kiện `--cgroup-parent`, hành vi `degraded`, ring `docker stats`, công thức disk delta, `port_band` không dùng cho preview.
     - **16. Queue:** vị trí chờ, 2 loại chờ, pause/resume/priority, `actor`, công thức ETA p50.
     - **17. Lint gate:** thứ tự `worker → lint → build → start → seed → smoke → test → review → rebase → push/PR → CI`; phân biệt `verify:` (IK-9) vs `lint`; bảng 4 bộ đếm.
     - **18. Verify contract:** schema YAML `verify:`, 2 ví dụ `api`/`ui`, evidence theo type, `x-intec-image-digest`, `/healthz` cho API-only, công thức 3 bước cho agent.
2. **`docs/api.md` (trang mới):** `schemaVersion: "1"`, envelope/payload, 4 endpoint (`/api/queue`, `/api/todos`, `/api/todos/:id`, `/api/capacity`) + `/api/state` với trường bắt buộc & ví dụ JSON, quy tắc additive-only, shape lỗi, auth session hiện có, hợp đồng `state.md`.
3. **Skill `ik-preview-onboarding`** (đổi tên từ `ik-coolify-onboarding`, sửa `kit.manifest.json`): thêm Step 2b (ghi `verify:` cho từng AC, kiểm `/healthz`, phát hiện script lint, đo build, seed), refusal mới (thiếu Mongo read-only, AC không khai kiểu), và offboarding (không drop DB khi chưa xác nhận; bước dừng/xoá `coolify-proxy`, `coolify-sentinel` và network của chúng).
4. **`README.md`, `DESIGN.md`, CLI `--help`:** bỏ Coolify/webhook/Settings; thêm prerequisite host (`intec-preview.slice`), mục "Verify a task yourself (agent recipe)" copy-paste 3 bước, mục "Lifecycle and capacity" trong `DESIGN.md`; thêm `intec preview plan`, `todo show <id> --json` trong `--help` (chưa thêm `intec lint`).
5. **`web/` (phần 25a):** xoá section Settings Coolify; thêm route xem log theo `todo id` và nút "Mở preview".
6. **`CHANGELOG`:** thêm mục *"replaced Coolify provider with local Docker preview"*.

#### Trong PR **IK-25b** (`feat/ik-25b-kanban-queue`, xếp tầng trên 25a)
1. **`docs/kanban.md` (trang mới):** 7 cột, bảng map 13→7, responsive 360 px, SSE, bộ lọc (không có "chỉ của tôi").
2. **`web/` (phần 25b):** view Kanban 7 cột (kèm badge "dữ liệu test, không phải môi trường thật"), màn Queue, panel Capacity (gồm mức dùng RAM `intec-preview.slice`).

#### Trong **IK-28** (tách riêng, ngoài IK-25a/25b)
- Thiết lập linter, script `npm run lint`, bước lint CI, baseline chỉ-báo cho code cũ của chính `intec-kit`, và bổ sung `intec lint` vào `--help`.

### 12.4 Danh sách toàn bộ `[GAP]` và câu hỏi còn mở (xếp theo mức độ chặn)

| Mức chặn | Mã GAP | Nội dung thiếu / mâu thuẫn trong v5 | Đề xuất xử lý để chốt |
|---|---|---|---|
| **Chặn IK-25a (Cao)** | `GAP-10` | **Lỗi logic điều kiện reset 3/4 bộ đếm (§15.4):** `Vòng review` reset khi "worker sửa xong findings" và `Vòng CI đỏ` reset khi "push commit mới" sẽ làm bộ đếm quay về 0 ở mỗi vòng (vòng lặp vô hạn); `Vòng test` reset khi "push commit mới" trái Q1 (chưa push khi test). | Chốt: Test AI & Review chỉ reset khi PO `retry` thủ công; Lint reset khi `lint pass`; CI đỏ reset khi `CI xanh` hoặc `retry` thủ công. |
| **Chặn IK-25a (Cao)** | `GAP-01` | **Thiếu bảng ánh xạ projection `(state, run.phase, preview)` → 13 `PreviewState`:** chưa chốt tổ hợp field trong `todos.yaml` nào cho ra `linting`, `building`, `starting`, `testing`, `fixing`, `reviewing`, `pr_open`, `ready`, `merged`. | Chốt enum `run.phase` khớp 1-1 với các pha và ghi rõ hàm dẫn xuất trong `src/preview-lifecycle.ts`. |
| **Chặn IK-25a (Cao)** | `GAP-12` | **Lệch cấu trúc JSON envelope giữa §15.2 #3 và §15.5:** §15.2 #3 thêm `schemaVersion: "1"` ở gốc `/api/state` (additive-only), trong khi §15.5 ghi envelope `{schemaVersion, generatedAt, data}` (gây breaking change nếu bọc `/api/state`). | Chốt phẳng + `schemaVersion`/`generatedAt` ở gốc cho `/api/state`; thống nhất phẳng hay `{schemaVersion, generatedAt, data}` cho 4 endpoint mới. |
| **Chặn IK-25a (Cao)** | `GAP-03` | **Mâu thuẫn `R-D14` vs `R-PV-03`:** `R-D14` đưa `-r<vòng>` vào hostname preview, trái `R-PV-03` ("cùng todo nhiều vòng ⇒ 1 route duy nhất, không tạo host thứ hai"). | Bỏ `-r<vòng>` khỏi hostname thành `<tenantHostPrefix>.t<todo>.<previewBaseDomain>`; giữ `-r<vòng>` ở image tag, nhãn Docker và tên file log. |
| **Chặn IK-25a (Cao)** | `GAP-08` | **Mâu thuẫn `R-D4` vs `R-D6`/`R-V19`:** `R-D4` nói chờ slot quá `previewTimeoutMin` ⇒ `blocked · infrastructure`, nhưng `R-D6` & `R-V19` khẳng định chờ slot không tính vào `previewTimeoutMin`. | Bỏ ngưỡng `previewTimeoutMin` cho hàng đợi slot ở `R-D4`; nếu cần giới hạn chờ thì tách tham số riêng `previewBuildQueueTimeoutMin`. |
| **Chặn IK-25a (TB)** | `GAP-13` | Thiếu path/method/schema chuẩn cho 3 nhóm endpoint mới (`preview-log`, `preview-access`, `queue pause/resume/priority`) và JSON error shape. | Chốt 5 route và JSON error shape như đề xuất tại §5.2.2. |
| **Chặn IK-25a (TB)** | `GAP-14` | Chưa chốt cú pháp nhúng `verify:` trong markdown brief, cách truyền auth ứng dụng cho `type: api`, và ai chạy `type: api` (tester vs queue). | Dùng fenced block `` ```yaml verify ``; thêm trường tuỳ chọn `auth`; giữ tester thực thi theo `R-V24`. |
| **Chặn IK-25a (TB)** | `GAP-04` | Mâu thuẫn `R-D12` vs sơ đồ §12.1: container `exit ≠ 0` trong 60s đầu có chuyển `starting → fixing` (khi vòng < 3) hay vào thẳng `blocked`? | Chốt: `starting → fixing` (tăng vòng test) khi vòng < 3; chỉ `blocked · test-fail` ở vòng 3. |
| **Chặn IK-25a (TB)** | `GAP-06` | Mâu thuẫn `R-D23` vs §14.3 #1: đã bỏ `preview.diskFloorGb = 30` để dùng chung `disk_floor_gb = 25`, nhưng công thức `max(30, imageSize×3)` vẫn giữ số `30`. | Đổi công thức thành `max(capacity.disk_floor_gb, imageSize×3)`. |
| **Chặn IK-25a (TB)** | `GAP-02` | Chưa có cơ chế phát hiện `ready → merged` và `pr-closed` sau khi bỏ webhook. | Poll `gh pr view --json state,mergedAt` mỗi 5 phút; lỗi 3 lượt liên tiếp ⇒ giữ nguyên + cảnh báo, không dọn. |
| **Chặn IK-25a (Thấp)** | `GAP-11` | Chưa chốt tập mẫu regex redact secret cho log và notify 100 dòng cuối. | Áp dụng danh sách regex mặc định đề xuất ở §4.3. |
| **Chặn IK-25a (Thấp)** | `GAP-15` | Chưa đặt tên nhãn Docker chứa image digest để proxy đọc chèn `x-intec-image-digest`. | Dùng tên nhãn `intec.image_digest`. |
| **Chặn IK-25a (Thấp)** | `GAP-16` | Mã `proxy-auth`/`auth` (§14.5) không nằm trong danh sách 15 `blocked_reason`; điều kiện kích hoạt `blocked · capacity` chưa rõ. | Gộp `proxy-auth` vào `proxy`, `auth` vào `preview-config`; `capacity` chỉ kích hoạt khi yêu cầu job vượt trần tĩnh của hệ thống. |
| **Chặn IK-25b (TB)** | `GAP-07` | Chưa chốt vị trí trên Kanban 7 cột cho `linting`, `pr_open`, `merged`, `cancelled`. | Chốt theo bảng §3.3 (`linting → Running`, `pr_open → Review`, `merged`/`cancelled` ngoài 7 cột active, mở qua bộ lọc). |
| **Chặn IK-25b (TB)** | `GAP-09` | Chưa chốt kiểu dữ liệu `priority`, phạm vi tác động (chỉ worker slot hay chen ngang FIFO build), và nơi lưu trạng thái `paused` qua restart. | `priority: number` chỉ áp cho hàng đợi `queued`; lưu `paused` trong `todos.yaml`. |
| **Chặn IK-26 (TB)** | `GAP-05` | Lệch dự toán RAM §16.2 (`4 × 1,5 GB`) so với trần `preview.run = 2 GB` (`4 × 2 + 3 + 0,5 = 11,5 GB > 10 GB` slice `MemoryMax`). | Giới hạn mềm `maxRunningPreviews = 3` (tổng 9,5 GB < 10 GB) hoặc hạ `preview.run.memoryGb` về `1.5`. |
