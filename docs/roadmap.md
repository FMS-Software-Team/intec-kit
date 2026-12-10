# Roadmap Phát triển `intec-kit` (Intent)

> **Lưu ý phân loại:** Tài liệu này ghi nhận **định hướng phát triển dự kiến (Intent)** đã được PO chốt ngày **2026-12-10**, không phải mô tả hành vi đã có trong code. Hiện trạng mã nguồn đang chạy được tài liệu hóa tại [project-overview.md](project-overview.md) và [architecture.md](architecture.md).

---

## 1. Tầm nhìn & 4 Quyết định chiến lược đã chốt (2026-12-10)

**Định vị:** `intec-kit` là **Local-first AI Engineering Control Room nội bộ** cho đội ngũ FMS — biến một brief đã chốt thành thay đổi mã nguồn đã kiểm chứng khép kín bằng UI/API và sẵn sàng duyệt PR trên máy host dùng chung.

| Hạng mục | Quyết định của PO | Hệ quả kiến trúc |
|---|---|---|
| **1. Định vị sản phẩm** | **Hướng nội bộ** | Tối ưu cho workflow team FMS (worktree, `pi`, `intec web`, `openmausbot`), không gánh độ phức tạp đa-tenant, RBAC hay đóng gói sản phẩm đại chúng. |
| **2. Hợp nhất `mausbot-orca`** | **"Nó chính là `todo`"** | Thu gọn về **một engine điều phối duy nhất là `intec todo`**, loại bỏ tình trạng duy trì song song hai state machine Orca. |
| **3. Kỷ luật Phase 0** | **Bắt buộc làm trước `IK-25a`** | Tách nhỏ các module phình to (`src/todos.ts`, `src/dashboard/server.ts`), gắn lint/format gate và dọn ranh giới `mausbot-orca` trước khi thêm Docker Preview. |
| **4. Ưu tiên sau `IK-25`** | **Vận hành tin cậy & Giảm phụ thuộc bên thứ 3** | Loại bỏ Coolify ở `IK-25a`; sau khi xong `IK-25`, tập trung vào tự chủ hạ tầng chạy, self-check/tự phục hồi, telemetry vận hành và giảm phụ thuộc cứng vào công cụ ngoài. |

---

## 2. Bức tranh lộ trình 4 Giai đoạn

```mermaid
flowchart LR
    P0["Phase 0 (2-3 tuần)<br/>Nền tảng & Hợp nhất Todo<br/>Tách todos.ts/server.ts + Lint + Hợp nhất mausbot-orca"]
    P1["Phase 1 (4-6 tuần)<br/>Verify Khép Kín (Không Coolify)<br/>IK-25a Docker Preview -> IK-26 tms-web -> IK-25b Kanban + Evidence"]
    P2["Phase 2 (4-6 tuần)<br/>Vận hành Tin cậy & Giảm Phụ thuộc<br/>Execution/Notify Seam + intec doctor + Telemetry + Bounded CI Fix"]
    P3["Phase 3 (Theo nhu cầu)<br/>Tối ưu hóa Dài hạn<br/>Pin piPackages/Offline, Model Routing, Multi-runner/MicroVM"]

    P0 --> P1 --> P2 --> P3
```

---

## 3. Chi tiết các Giai đoạn & Mục tiêu đo được

### Phase 0 — Nền tảng kỹ thuật & Hợp nhất luồng Todo (2–3 tuần, tiên quyết trước `IK-25a`)
- **Mục tiêu:** Giải phóng nút thắt hai file monolith ([src/todos.ts](../src/todos.ts) ~5.952 dòng và [src/dashboard/server.ts](../src/dashboard/server.ts) ~1.513 dòng), thiết lập cổng lint tự động trong CI và hợp nhất [packages/mausbot-orca/](../packages/mausbot-orca/) về một luồng `intec todo` duy nhất.
- **Kết quả đo được:**
  - Không còn file đơn lẻ nào trong `src/` vượt quá 1.000 dòng; hành vi và toàn bộ bộ test hiện tại bảo toàn 100%.
  - `npm run lint` chạy bắt buộc trong [.github/workflows/ci.yml](../.github/workflows/ci.yml).
  - Chỉ còn một state machine Orca duy nhất là `intec todo`.

### Phase 1 — Verify khép kín không phụ thuộc Coolify & Control Room (4–6 tuần)
- **Mục tiêu:** Hiện thực hóa chuỗi đặc tả đã hoạch định trong [docs/specs/README.md](specs/README.md): loại bỏ hoàn toàn Coolify, để AI tester và PO tự verify trực tiếp qua UI/API từ bản build Docker độc lập, đồng thời giảm thời gian PO đọc diff thủ công bằng gói bằng chứng tự động.
- **Phạm vi chính:**
  - **IK-25a:** Docker Preview tự build (`git archive`), giới hạn RAM qua `intec-preview.slice` (10 GB), proxy Caddy HTTPS + basic auth `0600`, AI tester + `verdict.md` + `x-intec-image-digest`.
  - **IK-26:** Thí điểm thực tế trên `tms-web` (đo thời gian build, đĩa, probe read-only DB).
  - **IK-25b:** Bảng Kanban 7 cột, màn Queue và panel Capacity hiển thị `intec-preview.slice` trên `intec web`.
  - **PR Evidence Bundle:** Tổng hợp link preview (không kèm credential), digest image, kết quả verify và tóm tắt review 2 phiên vào mỗi PR/thông báo duyệt.
- **Kết quả đo được:** Todo có giao diện/API hoàn thành trọn vòng `ready → running → preview → review agreed → PR Ready` mà PO chỉ cần đối chiếu Evidence Bundle và link preview một lần cuối; 0 phụ thuộc vào Coolify.

### Phase 2 — Vận hành tin cậy & Giảm phụ thuộc bên thứ 3 (4–6 tuần)
- **Mục tiêu:** Bảo đảm `intec-kit` chạy bền bỉ 24/7 trên máy host dùng chung, tự phát hiện và dọn lỗi vận hành, đồng thời tách rời sự phụ thuộc cứng vào từng công cụ bên thứ 3 (`orca-ide`, `openmausbot` CLI).
- **Phạm vi chính:**
  - **Execution & Worktree Driver Seam:** Tách logic điều phối hàng đợi khỏi CLI `orca-ide` qua interface `ExecutionDriver`, sẵn sàng cho driver thuần cục bộ (git worktree + PTY/tmux) dự phòng khi `orca-ide` gặp sự cố hoặc thay đổi hành vi.
  - **Notify Adapter & Control Room Inbox:** Tách `openmausbot` thành một adapter tùy chọn bên cạnh webhook HTTP chuẩn và hộp thư ngay trên `intec web`, không bị kẹt trạng thái khi bot chat ngoài mất kết nối.
  - **Operational Hardening (`intec doctor`):** Kiểm tra sức khỏe toàn diện (Node, Docker, cgroup slice, disk/RAM/PSI, orphan worktrees & QA stacks, quyền `0600`, daemon/service), xoay vòng log và sao lưu cấu hình `~/.config/intec/`.
  - **Operational Telemetry & Bounded Self-Healing CI:** Đo thời gian từng pha (`ready`, `running`, `verify`, `review`, `done`), lượng token và tỷ lệ block/retry theo dự án; tự sửa CI đỏ có giới hạn (tối đa 1–2 vòng).
- **Kết quả đo được:** Thời gian chẩn đoán sự cố máy host dưới 1 phút qua `intec doctor`; hàng đợi không mất trạng thái hoặc treo câm khi một dịch vụ bên ngoài (`orca-ide`, `openmausbot`) gián đoạn tạm thời.

### Phase 3 — Tối ưu hóa dài hạn (Chỉ kích hoạt khi có nhu cầu thực tế)
- **Mục tiêu:** Giảm rủi ro đứt gãy từ các gói bên thứ 3 và tối ưu chi phí/an toàn khi quy mô dự án nội bộ tăng.
- **Phạm vi dự kiến:**
  - Pin phiên bản chặt chẽ cho `piPackages` trong [kit.manifest.json](../kit.manifest.json) và hỗ trợ kiểm tra tương thích trước khi `intec update`.
  - **Model Routing theo pha** (model chi phí thấp cho kiểm tra/sửa nhỏ, model mạnh cho lập kế hoạch/review) và ngưỡng cắt lỗ ngân sách token trên từng todo.
  - Mở khóa runner ngoài `pi` hoặc tùy chọn MicroVM sandbox **chỉ khi** có yêu cầu thực tế từ một dự án nội bộ.

---

## 4. Nguyên tắc loại bỏ phạm vi (YAGNI Guardrails)

Trong suốt lộ trình trên, dự án **không** làm các hạng mục sau:
1. **Không tự xây LLM coding agent runtime** — giữ `intec-kit` ở vai trò Control Plane & Verification Harness.
2. **Không chuyển sang Kubernetes, cluster phân tán hoặc database ngoài** khi bài toán vẫn chạy cục bộ trên máy host dùng chung.
3. **Không xây RBAC đa người dùng sớm** — giữ mô hình single-operator với mật khẩu `0600` và HTTPS tunnel `--public-host`.
4. **Không tự động merge lên `dev`/`main`** — mọi thay đổi vẫn đi qua cổng duyệt cuối cùng của PO/master được ủy quyền.

---

## 5. Tài liệu liên quan

- **Kế hoạch triển khai chi tiết (Work Packages & DoD):** [implementation-plan.md](implementation-plan.md)
- **Đặc tả kỹ thuật hiện có (`IK-25`, `IK-28`):** [specs/README.md](specs/README.md)
- **Báo cáo nghiên cứu nền tảng (2026-12-10):** [../plans/reports/research-261210-intec-kit-product-direction.md](../plans/reports/research-261210-intec-kit-product-direction.md)
