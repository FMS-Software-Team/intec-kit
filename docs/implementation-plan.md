# Kế hoạch Triển khai `intec-kit` (Implementation Plan)

Tài liệu này cụ thể hóa [roadmap.md](roadmap.md) thành các **Work Packages (WP)** theo đúng thứ tự phụ thuộc trên codebase hiện tại.

> **Quy tắc thực thi:** Mỗi WP (hoặc ticket con) chạy theo nguyên tắc **1 WP ↔ 1 nhánh ↔ 1 PR base `dev`**. Mọi PR phải giữ xanh `npm run version:check`, `npm run build`, `npm test`, và `npm run eval:live` (khi chạm dashboard/web).

---

## Tổng quan chuỗi phụ thuộc

```mermaid
flowchart TB
    subgraph P0["Phase 0: Nền tảng & Hợp nhất Todo"]
        WP01["WP-0.1: Tách src/todos.ts"]
        WP02["WP-0.2: Tách src/dashboard/server.ts"]
        WP03["WP-0.3: Cổng Lint & Format CI"]
        WP04["WP-0.4: Hợp nhất mausbot-orca -> intec todo"]
    end

    subgraph P1["Phase 1: Verify Khép Kín & Control Room"]
        WP11["WP-1.1 (IK-25a): Docker Preview Core"]
        WP12["WP-1.2 (IK-26): Thí điểm tms-web"]
        WP13["WP-1.3 (IK-25b): Kanban & Queue UI"]
        WP14["WP-1.4: PR Evidence Bundle"]
    end

    subgraph P2["Phase 2: Vận hành Tin cậy & Giảm Phụ thuộc"]
        WP21["WP-2.1: ExecutionDriver Seam (giảm lệ thuộc orca-ide)"]
        WP22["WP-2.2: Notify Adapter & Web Inbox"]
        WP23["WP-2.3: intec doctor & Operational Hardening"]
        WP24["WP-2.4: Telemetry & Bounded Self-Healing CI"]
    end

    subgraph P3["Phase 3: Tối ưu Dài hạn (Theo nhu cầu)"]
        WP31["WP-3.1: Pin & Kiểm tra tương thích piPackages"]
        WP32["WP-3.2: Model Routing theo pha & Budget Cap"]
        WP33["WP-3.3: Runner mở rộng / MicroVM (khi có nhu cầu)"]
    end

    WP01 --> WP11
    WP02 --> WP13
    WP03 --> WP11
    WP04 --> WP21
    WP11 --> WP12 --> WP13 --> WP14
    WP11 --> WP21
    WP14 --> WP24
    WP21 --> WP23
    WP22 --> WP23
    WP23 --> WP31
    WP24 --> WP32 --> WP33
```

---

## Phase 0 — Nền tảng kỹ thuật & Hợp nhất luồng Todo (Làm trước `IK-25a`)

### WP-0.1: Tách module `src/todos.ts` (Behavior-preserving)
- **Phụ thuộc:** Không.
- **Phạm vi:** [src/todos.ts](../src/todos.ts) (5.952 dòng) và các test liên quan trong [tests/](../tests/).
- **Công việc:**
  - Tách theo ranh giới chức năng vào `src/todos/`: `types.ts` (schema & constants), `store.ts` (đọc/ghi YAML + lock), `dispatch.ts` (slot, admission RAM/CPU, Orca launch), `reconcile.ts` (đồng bộ trạng thái + `verify:` + `stopAfterDone`), `review.ts` (hội thoại 2 phiên & mail), `lifecycle.ts` (`send`, `reply`, `retry`, `approve`, `cancel`, `unblock`), `notify.ts` (openmausbot + footer prompt).
  - Giữ [src/todos.ts](../src/todos.ts) làm barrel re-export toàn bộ public symbols để không làm gãy import từ `commands.ts`, `dashboard/`, `capacity.ts`, `tests/`.
- **Tiêu chí nghiệm thu (DoD):** Không thay đổi hành vi CLI/API; mọi test hiện tại (`npm test`) xanh không phải sửa assertion; không file con nào vượt quá 1.000 dòng.
- **Rủi ro & kiểm soát:** Dễ sót circular import giữa `reconcile` và `review`/`notify` — quy ước một chiều phụ thuộc (`types` → `store` → `notify`/`review` → `dispatch`/`reconcile`).

### WP-0.2: Tách module `src/dashboard/server.ts`
- **Phụ thuộc:** Không (chạy song song được với `WP-0.1`).
- **Phạm vi:** [src/dashboard/server.ts](../src/dashboard/server.ts) (1.513 dòng) và [src/dashboard/ax.ts](../src/dashboard/ax.ts).
- **Công việc:**
  - Tách phần dựng snapshot (`snapshot.ts`), định tuyến HTTP theo nhóm (`routes/todos.ts`, `routes/projects.ts`, `routes/settings.ts`, `routes/ax-routes.ts`), và lớp khởi tạo server/SSE (`server.ts`).
  - Chuẩn bị sẵn seam định tuyến sạch để `WP-1.1` (route log preview) và `WP-1.3` (API Kanban/Queue) cắm vào mà không phình lại `server.ts`.
- **Tiêu chí nghiệm thu (DoD):** Toàn bộ `tests/web-*.test.ts` (gồm `web-auth`, `web-ax-parity`, `web-sse`, `web-server`) và `npm run eval:live` đạt 100%.

### WP-0.3: Cổng Lint & Format nội bộ trên CI
- **Phụ thuộc:** Nên hợp nhất ngay sau hoặc cùng `WP-0.1`/`WP-0.2` để tránh xung đột diff format trên file lớn.
- **Phạm vi:** [package.json](../package.json), cấu hình linter ở root, [.github/workflows/ci.yml](../.github/workflows/ci.yml).
- **Công việc:**
  - Thêm script `lint` kiểm tra `src/`, `web/src/`, `extensions/`, `tests/` (không kéo phụ thuộc nặng không cần thiết).
  - Gắn bước `npm run lint` vào job `build` của CI trước `npm test`.
- **Tiêu chí nghiệm thu (DoD):** `npm run lint` pass trên toàn repo; CI chặn PR nếu vi phạm lint.

### WP-0.4: Hợp nhất `packages/mausbot-orca/` về `intec todo`
- **Phụ thuộc:** Không.
- **Phạm vi:** [packages/mausbot-orca/](../packages/mausbot-orca/), [skills/mausbot-orca/](../skills/mausbot-orca/), [scripts/install-mausbot-orca.sh](../scripts/install-mausbot-orca.sh), [package.json](../package.json).
- **Công việc:**
  - Đối chiếu các lệnh hiện có của `mausbot-orca` (`submit`, `answer`, `watch`, `status`, `projects`) với `intec todo` (`add`, `reply`, `run`, `show`, `project list`) để xác nhận không mất năng lực đang dùng (đặc biệt luồng nhận TaskSpec JSON/YAML từ chat và reply theo thread).
  - Chuyển `mausbot-orca` thành adapter mỏng gọi `intec todo` (hoặc gỡ engine riêng khi toàn bộ coordinator bot đã chuyển sang `intec todo` + `todo-inbox`), loại bỏ hoàn toàn state machine Orca trùng lặp.
- **Tiêu chí nghiệm thu (DoD):** Chỉ còn **một** nơi duy nhất tạo/theo dõi Orca Run/Task/Dispatch là `intec todo`; tài liệu và skill `mausbot-orca` phản ánh đúng luồng thống nhất.

---

## Phase 1 — Verify khép kín & Control Room (Không phụ thuộc Coolify)

### WP-1.1 (`IK-25a`): Docker Preview Core
- **Phụ thuộc:** `WP-0.1`, `WP-0.3`.
- **Đặc tả gốc:** [docs/specs/ik-25-preview/srs-v5.md](specs/ik-25-preview/srs-v5.md) (mục `IK-25a`).
- **Phạm vi:** Module preview mới (tách biệt theo cấu trúc sau `WP-0.1`), `src/verify.ts`, `src/dashboard/`, `skills/` onboarding preview, tài liệu `docs/previews.md` & `docs/api.md` (theo SRS v5).
- **Công việc chính:**
  - Gỡ hoàn toàn provider/adapter/route/Settings Coolify trên PR #34.
  - Build image từ `git archive <head-sha>` (slot `previewBuild` tuần tự, chặn worktree bẩn), chạy container hardened (`--cap-drop ALL`, `--read-only`, non-root, `--cgroup-parent=intec-preview.slice` trần 10 GB RAM).
  - Proxy Caddy HTTPS (`tls internal`) + basic auth lưu `0600` (link gửi PO/notify không lộ `user:pass`).
  - AI tester verify UI/API, đối chiếu `x-intec-image-digest`, xuất `verdict.md` và thông điệp cảnh báo dữ liệu test tại 6 vị trí quy định.
- **Tiêu chí nghiệm thu (DoD):** Đạt 100% các AC thuộc phạm vi `IK-25a` trong SRS v5; unit/integration test mới cho Docker provider xanh toàn bộ.

### WP-1.2 (`IK-26`): Thí điểm thực tế trên `tms-web`
- **Phụ thuộc:** `WP-1.1`.
- **Công việc chính:**
  - Cấu hình `preview:` cho `tms-web`, cấu hình credential Mongo read-only thật và chạy probe từ trong container preview (chạm được quyền ghi ⇒ dừng và sửa ngay).
  - Đo thời gian build thật, mức tiêu thụ RAM/đĩa của `intec-preview.slice` và điều chỉnh thông số ngưỡng trước khi nhân rộng.
- **Tiêu chí nghiệm thu (DoD):** Có báo cáo số liệu đo đạc thật và ít nhất 1 vòng todo trên `tms-web` tự verify UI/API thành công từ đầu đến cuối.

### WP-1.3 (`IK-25b`): Kanban & Queue Dashboard
- **Phụ thuộc:** `WP-0.2`, `WP-1.1`, `WP-1.2`.
- **Đặc tả gốc:** [docs/specs/ik-25-preview/srs-v5.md](specs/ik-25-preview/srs-v5.md) (mục `IK-25b`).
- **Phạm vi:** `web/src/` (theo [DESIGN.md](../DESIGN.md)), `src/dashboard/` (API + AX parity).
- **Công việc chính:** Bảng Kanban 7 cột cập nhật SSE, màn Queue (vị trí chờ, slot, ETA, pause/resume/cancel/retry/priority) và panel Capacity hiển thị mức tiêu thụ của `intec-preview.slice`.
- **Tiêu chí nghiệm thu (DoD):** Đạt đầy đủ AC của `IK-25b` (gồm AX parity Markdown/JSON và responsive mobile/tablet/desktop).

### WP-1.4: PR Evidence Bundle tự động
- **Phụ thuộc:** `WP-1.1`, `WP-1.3`.
- **Phạm vi:** `src/todos/` (`notify.ts`, `review.ts`), `src/dashboard/ax.ts`.
- **Công việc chính:**
  - Khi todo đạt `done` hoặc `review-agreed`, tự động xuất gói tóm tắt bằng chứng (link preview không kèm credential, `image_digest`, kết quả `verify:`/`verdict.md`, tóm tắt các vòng review 2 phiên, danh sách file thay đổi) để master bot đính kèm thẳng vào PR description và tin nhắn báo PO.
- **Tiêu chí nghiệm thu (DoD):** PO có thể kiểm chứng và ra quyết định approve từ Evidence Bundle + link preview mà không cần mở worktree.

---

## Phase 2 — Vận hành tin cậy & Giảm phụ thuộc bên thứ 3

### WP-2.1: Execution & Worktree Driver Seam (Giảm lệ thuộc cứng vào `orca-ide`)
- **Phụ thuộc:** `WP-0.4`, `WP-1.1`.
- **Phạm vi:** `src/todos/dispatch.ts`, `src/todos/reconcile.ts`, `src/projects.ts`, `src/proc-tree.ts`.
- **Công việc chính:**
  - Định nghĩa interface `ExecutionDriver` (`createWorkspace`, `launchAgent`, `sendInput`, `listTerminals`, `stopWorkspace`, `reconcileStatus`) tách khỏi logic state machine hàng đợi.
  - Đóng gói mọi lời gọi `orca-ide` hiện tại vào `OrcaExecutionDriver` làm driver mặc định.
  - Xây dựng `LocalPtyDriver` tối giản (quản lý trực tiếp `git worktree` + tiến trình `pi` không qua `orca-ide`) làm phương án dự phòng/chuyển đổi khi `orca-ide` lỗi, chậm hoặc thay đổi CLI.
- **Tiêu chí nghiệm thu (DoD):** Toàn bộ state machine hàng đợi chạy qua `ExecutionDriver` (test được bằng mock driver không cần binary `orca-ide` thật); `LocalPtyDriver` chạy được vòng `add → run → send → stop` trên CI.

### WP-2.2: Notify Adapter & Control Room Inbox (Giảm lệ thuộc vào bot CLI ngoài)
- **Phụ thuộc:** `WP-0.1`.
- **Phạm vi:** `src/todos/notify.ts`, `src/dashboard/`, `web/src/`.
- **Công việc chính:**
  - Tách `openmausbot` CLI thành một `NotifyAdapter` bên cạnh adapter webhook HTTP chuẩn (có retry/dead-letter rõ ràng).
  - Bổ sung hộp thông báo & hàng đợi sự kiện (`needsInput`, `done`, `failed`, `blocked`) ngay trong `intec web` + API/AX để ngay cả khi `openmausbot` ngừng hoạt động, người vận hành vẫn nhận và trả lời/duyệt đầy đủ trên Control Room.
- **Tiêu chí nghiệm thu (DoD):** Lỗi ở kênh chat ngoài chỉ ghi cảnh báo trên kênh đó, không làm kẹt vòng đời todo và vẫn thao tác trọn vẹn trên `intec web` / CLI.

### WP-2.3: `intec doctor` & Operational Hardening
- **Phụ thuộc:** `WP-2.1`, `WP-2.2`.
- **Phạm vi:** `src/commands.ts`, `src/dashboard/daemon.ts`, `src/dashboard/service.ts`, `src/verify.ts`.
- **Công việc chính:**
  - Thêm lệnh `intec doctor [--fix]` kiểm tra: phiên bản Node/pi/Docker, trạng thái `intec-preview.slice`, dung lượng đĩa trống (`disk_floor_gb`), áp lực RAM/PSI, quyền `0600` của file nhạy cảm, orphan worktrees/QA stacks, lock chết và trạng thái service.
  - Thêm log rotation tự động cho `web.log`, review logs và verify logs; thêm lệnh `intec backup` / hướng dẫn sao lưu `~/.config/intec/`.
- **Tiêu chí nghiệm thu (DoD):** `intec doctor` chẩn đoán chính xác các lỗi môi trường thường gặp trong < 5 giây; log không phình vô hạn khi chạy daemon 24/7.

### WP-2.4: Operational Telemetry & Bounded Self-Healing CI
- **Phụ thuộc:** `WP-1.4`.
- **Phạm vi:** `src/todos/`, `src/dashboard/`, `web/src/`.
- **Công việc chính:**
  - Ghi nhận thời gian qua từng trạng thái (`ready`, `running`, `verify`, `review`, `done`), tổng token tiêu thụ và số lần retry/block theo từng todo và tổng hợp theo dự án (hiển thị trên `intec web` + `/api/state` + AX Markdown).
  - Triển khai bounded self-healing CI (khi PR bị CI đỏ, cho phép tự đẩy log lỗi về worker sửa tối đa 1–2 vòng theo ngân sách riêng trước khi `blocked` báo PO).
- **Tiêu chí nghiệm thu (DoD):** Dashboard trả lời được cycle-time trung bình và lượng token theo dự án; vòng tự sửa CI dừng đúng ngưỡng tối đa, không lặp vô hạn.

---

## Phase 3 — Tối ưu hóa dài hạn (Chỉ làm khi có nhu cầu thực tế)

### WP-3.1: Kiểm soát phiên bản & độ tin cậy gói kit (`piPackages`)
- **Phụ thuộc:** `WP-2.3`.
- **Công việc chính:** Pin version cho các gói trong `piPackages` của [kit.manifest.json](../kit.manifest.json) (tránh trôi breaking change từ gói npm bên thứ 3), thêm kiểm tra health/tương thích extension sau `intec update`.

### WP-3.2: Model Routing theo pha & Budget Cap
- **Phụ thuộc:** `WP-2.4`.
- **Công việc chính:** Mở rộng `projects.yaml` cho phép cấu hình model riêng cho pha verify/fix nhẹ so với pha review/lập kế hoạch, và đặt trần token/chi phí tối đa cho mỗi todo.

### WP-3.3: Mở rộng có điều kiện (Multi-runner hoặc MicroVM)
- **Phụ thuộc:** Chỉ kích hoạt khi phát sinh nhu cầu cụ thể từ dự án nội bộ.
- **Công việc chính:** Mở khóa runner ngoài `pi` trên `todos.yaml` (dựa trên `ExecutionDriver` của `WP-2.1`) hoặc bổ sung tùy chọn MicroVM sandbox nếu cần chạy mã từ repository bên ngoài không tin cậy.
