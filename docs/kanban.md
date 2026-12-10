# Kanban, Hàng đợi & Capacity Control Room (`IK-25b`)

Tài liệu mô tả kiến trúc và hợp đồng vận hành của giao diện Kanban 7 cột, màn hình Hàng đợi (Queue) và bảng Tài nguyên (`Capacity`) trong `intec web`.

## 1. Bảng Kanban 7 cột (`?view=kanban`)

Trên trang **Todos**, người dùng có thể chuyển đổi giữa chế độ **Bảng** (giữ nguyên mặc định `?view=todos`) và **Kanban** (`?view=kanban` hoặc nút gạt `Bảng | Kanban`).

### Ánh xạ 13 trạng thái vòng đời -> 7 cột hiển thị

| Trạng thái (`PreviewState`) | Cột Kanban (`KanbanColumn`) | Ghi chú |
|---|---|---|
| `queued` | `Queue` | Đang chờ worker slot hoặc backend dependency |
| `running`, `linting` | `Running` | Agent đang code hoặc chạy pre-build lint |
| `building`, `starting`, `testing` | `Build/Test` | Build image, khởi chạy container, hoặc AI tester kiểm tra |
| `fixing` | `Fixing` | Worker sửa lỗi dựa trên `verdict.md` hoặc phản hồi review |
| `reviewing`, `pr_open` | `Review` | Đang chạy vòng review chéo hoặc PR đang mở |
| `ready` | `Ready` | Preview đạt kiểm tra, sẵn sàng duyệt / merge |
| `blocked` | `Blocked` | Dừng kèm `blockedReason` (cần người hoặc lệnh `intec todo unblock`) |
| `merged`, `cancelled` | `Archived` | Đã đóng; không nằm trên 7 cột Kanban đang hoạt động |

Quy tắc ánh xạ nằm đồng nhất tại `kanbanColumnOf()` ở cả backend ([`src/preview-view.ts`](../src/preview-view.ts)) và frontend ([`web/src/lib/kanban.ts`](../web/src/lib/kanban.ts)), được kiểm chứng bởi `tests/web-ax-parity.test.ts`.

### Responsive, ranh giới bảo mật & thao tác đọc-chính

- **Responsive 360px / 768px / 1440px:** Bảng Kanban bọc trong container `.kanban-scroll` (`overflow-x-auto`, snap từng cột) nên toàn trang giữ `scrollWidth <= clientWidth` trên màn hình hẹp 360px và thẻ xếp dọc bên trong mỗi cột.
- **Không lộ mật khẩu trong DOM / HTML / JSON:** Thẻ Kanban chỉ hiển thị nút **Mở preview** (đã loại bỏ `user:pass@` khỏi URL qua `stripUrlCredentials()`) và `basicAuthUser` nếu có. Mật khẩu chỉ cấp theo yêu cầu qua `POST /api/todos/:id/preview-access` trong drawer chi tiết.
- **Cảnh báo dữ liệu dùng chung:** Khi `dbState === 'shared'`, thẻ hiển thị nhãn `dữ liệu test, không phải môi trường thật`.
- **Thao tác trên thẻ:** Nhấn thẻ mở drawer chi tiết; thẻ chỉ có các nút `Duyệt`, `Retry`, `Huỷ` (đều mở hộp thoại xác nhận trước khi gọi API) và `Gửi`. Các nút tạm dừng/ưu tiên hàng đợi nằm tập trung tại màn hình Hàng đợi.
- **Bộ lọc:** Hỗ trợ lọc theo `project`, `state` (bucket), `agent` và từ khoá `q` (không có bộ lọc "chỉ của tôi").

## 2. Màn hình Hàng đợi (`?view=queue`)

Nguồn dữ liệu từ `GET /api/queue`:

- **Thứ tự FIFO & Priority:** Các item chờ slot được sắp theo `priority` giảm dần (với `worker-slot`) rồi `waitingSince` tăng dần, `id` làm tie-breaker.
- **ETA p50:** Backend tính median (`p50`) từ tối đa 20 lần build gần nhất theo từng dự án. Khi số mẫu `< 5`, backend trả `etaSec: null` và giao diện hiển thị `"—"` (em-dash duy nhất dành cho ô ETA chưa đủ mẫu).
- **Slot gauges:** Hiển thị tỷ lệ sử dụng `worker`, `previewBuild`, `runningPreviews`, `cpuBudget` và trạng thái `intec-preview.slice`.
- **Điều khiển:** Tạm dừng / tiếp tục hàng đợi toàn cục (`POST /api/queue/pause`, `POST /api/queue/resume`), tạm dừng theo dự án (`{ project }`), chỉnh độ ưu tiên (`POST /api/todos/:id/priority`), và `retry` / `huỷ` có hộp thoại xác nhận.

## 3. Bảng Tài nguyên (`?view=capacity`)

Nguồn dữ liệu từ `GET /api/capacity` và SSE event `capacity` trên `/api/events`:

- **`intec-preview.slice`:** Hiển thị thanh RAM hiện tại so với `memoryMaxBytes` (10 GB), ngưỡng cảnh báo vàng tại `>= 75%` (`warn75`) và đỏ tại `>= 90%` (`warn90`). Khi host chưa cài unit slice, giao diện hiện banner chế độ `degraded` nhưng container vẫn bị giới hạn RAM riêng lẻ.
- **Ổ đĩa Docker:** Hiển thị dung lượng trống của `DockerRootDir`, kích thước build cache, ngưỡng sàn (`floorGb`) và phần disk delta theo từng todo.
- **Container & Agent budget:** Hiển thị CPU/RAM/disk delta live + max 10 phút gần nhất cho mỗi container preview (an toàn `null` khi container đã dừng) cùng bảng ước lượng RAM cho từng agent.

## 4. AX Parity (Markdown / JSON cho Agent)

Mọi góc nhìn đều có bản đồng nhất phục vụ agent đọc trực tiếp qua HTTP:

- `/?view=kanban&format=md` hoặc `/?view=kanban&format=json`
- `/?view=queue&format=md` hoặc `/?view=queue&format=json`
- `/?view=capacity&format=md` hoặc `/?view=capacity&format=json`
- `GET /api/todos`, `GET /api/queue`, `GET /api/capacity`, `GET /api/todos/<id>.md`
