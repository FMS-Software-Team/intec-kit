# IK-26: Runbook thí điểm Docker preview trên `tms-web`

**WP-1.2** trong [implementation-plan.md](../implementation-plan.md). Phụ thuộc IK-25a (đã merge vào `dev`).

**DoD:** có báo cáo số đo thật, và ít nhất 1 vòng todo trên `tms-web` tự verify UI/API thành công từ đầu đến cuối.

Mọi bước dưới đây chạy trên **máy host** đang chạy `intec` (nơi có `~/tuan-vu/tms-web`, Docker và mạng `tms_application_default`). Không bước nào tự `sudo` hay xoá dữ liệu DB.

## 0. Chuẩn bị (một lần)

1. Cập nhật `intec` lên bản có lệnh `preview probe` / `preview pilot-report` (nhánh `dev`).
2. Tạo user Mongo **chỉ đọc** cho DB test của TMS. Người có quyền admin Mongo chạy:

   ```js
   db.getSiblingDB('<tms_db>').createUser({
     user: 'intec_preview_ro', pwd: '<mật khẩu mới>',
     roles: [{ role: 'read', db: '<tms_db>' }],
   })
   ```

3. Ghi credential vào envFile quyền `0600` (không commit):

   ```bash
   install -m 0600 /dev/null ~/.config/intec/stacks/tms-web.env
   # thêm dòng: MONGO_TEST_RO_URI=mongodb://intec_preview_ro:<pw>@<mongo-host>:27017/<tms_db>?authSource=<tms_db>
   ```

   Trong envFile không được có biến Mongo URI nào khác (`MONGO_URI`, `MONGODB_URI`…); config sẽ từ chối.

4. Cài `intec-preview.slice` (10 GB) theo [previews.md §15](../previews.md#15-capacity-4-tier-model--monitoring), rồi `sudo systemctl daemon-reload && sudo systemctl start intec-preview.slice`.
5. Dừng `coolify-proxy` / `coolify-sentinel` nếu còn chiếm cổng 80/443/9543 (không xoá dữ liệu).
6. Ghi khối `preview:` cho `tms-web`:

   ```bash
   intec preview plan ~/tuan-vu/tms-web --mongo-ro-env MONGO_TEST_RO_URI \
     --env-file ~/.config/intec/stacks/tms-web.env --network tms_application_default   # xem plan
   intec preview plan ~/tuan-vu/tms-web ... --apply                                    # ghi khi plan ok
   ```

## 1. Probe Mongo read-only (chặn cứng)

```bash
intec preview probe tms-web
```

- `pass`: insert vào `__intec_ro_probe` bị từ chối (thường code 13 Unauthorized) và user không có role ghi.
- `fail`: **dừng thí điểm ngay**, đổi user Mongo, chạy lại. Nếu insert lọt, probe tự xoá document vừa ghi.
- `error`: không kết nối được Mongo; xem danh sách "đích chạm được" để biết host nào không resolve/không mở cổng.

Sau khi có container preview đầu tiên (bước 2), chạy lại **từ trong network namespace của container preview** để khớp AC-11b:

```bash
intec preview probe tms-web --todo <id>
```

## 2. Chạy 1 todo thật trên `tms-web`

Chọn một thay đổi UI nhỏ, có tiêu chí kiểm được, và khai `verify:` trong brief (xem [previews.md §18](../previews.md#18-verify-contract-yaml-verify-evidence-healthz--agent-recipe)).

```bash
intec todo add --project tms-web --brief-file <brief.md> --review --verify
intec todo run
intec todo show <id>           # theo dõi linting → building → starting → testing (hoặc màn Kanban trên intec web)
```

Kỳ vọng: todo đi hết `ready → running → preview → review agreed → PR Ready`, `verdict.md` = pass, PR có Evidence Bundle. Ghi lại mọi lần bị `blocked · <reason>` và cách gỡ.

Lặp lại ít nhất **3 lần build** (cùng hoặc khác todo) để số đo build có ý nghĩa.

## 3. Lấy báo cáo số đo

```bash
intec preview pilot-report tms-web --out ~/ik26-tms-web-report.md
```

Báo cáo gồm: build p50/p90/max, kích thước image, đĩa trống và build cache, RAM hiện tại/đỉnh của `intec-preview.slice`, kết quả probe, số todo tự verify pass, và đề xuất ngưỡng:

| Ngưỡng | Công thức |
| --- | --- |
| `previewTimeoutMin` | `max(p90 × 1,5; max × 1,2)` làm tròn lên bội 5 phút |
| `capacity.disk_floor_gb` | `max(25; image × 3)` |
| `capacity.max_running_previews` | `floor((MemoryMax slice − build.memoryGb − 0,5) / run.memoryGb)` |

Phần **DoD** ở đầu báo cáo phải có đủ 3 dấu ✅ thì mới đóng IK-26.

## 4. Chốt và nhân rộng

1. Áp các ngưỡng đề xuất vào `~/.config/intec/projects.yaml`.
2. Đính báo cáo vào ticket IK-26 / PR đóng pilot.
3. Ghi lại các lần `blocked` và cách xử lý vào [previews.md §13 Troubleshooting](../previews.md#13-troubleshooting) nếu là lỗi chung.

## Đã kiểm trong môi trường dev

`intec preview probe` đã được chạy với Mongo 7 thật có bật auth: user `read` cho `pass` (Unauthorized, code 13), user `readWrite` cho `fail` và document thử bị xoá lại; chế độ `--todo` dùng đúng mạng `container:<preview>`. Chưa có số đo build thật của `tms-web`: phần đó chỉ lấy được trên máy host.
