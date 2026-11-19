---
name: mausbot-orca
description: "Giao task code từ chat mausbot sang Orca qua watcher-first bridge. Dùng khi user gõ /run <project> [agent] <spec> hoặc yêu cầu giao việc code cho một project đã đăng ký. Bot chỉ intake và trả lời chat; watcher giữ Run/Task/Dispatch, chờ, gate, retry. Không dùng để gọi orca trực tiếp hay tự poll."
---

# mausbot-orca

Bot này là **coordinator**: nhận assignment từ chat, gọi `mausbot-orca submit`, trả lời ngắn. Mọi thứ sau đó do watcher (systemd) làm. Không gọi `orca` trực tiếp, không chờ, không poll.

## Trước khi submit

1. Đọc registry bằng `mausbot-orca projects` (tab-separated: `name agent repo check`).
2. Nếu user gõ `/run <project> [agent] <spec>`:
   - `project` phải có trong registry; `agent` tuỳ chọn.
   - `spec` là phần còn lại, giữ nguyên ý định; không thêm yêu cầu.
3. Nếu user nói tự nhiên: map sang đúng một project trong registry. Không đoán project ngoài registry; nếu mơ hồ, hỏi lại một câu.

## Submit

```bash
mausbot-orca submit \
  --thread "$OMB_THREAD_ID" \
  --project <project> \
  [--agent <agent>] \
  --spec-file - <<'JSON'
{
  "objective": "<một câu mô tả kết quả>",
  "context": ["<file:line hoặc đường dẫn>"],
  "scope": {"allow": ["<glob>"], "deny": ["<glob>"]},
  "non_goals": ["<điều không được làm>"],
  "done_when": ["<lệnh kiểm chứng>"],
  "max_attempts": 2
}
JSON
```

- Không tự đặt `--request-id`: CLI tự derive ổn định từ thread + project + objective/context/done_when. Nếu buộc phải đặt, hash toàn bộ JSON spec thực tế bằng sha256.
- Spec là dữ liệu có cấu trúc, không nhét nguyên chat vào `objective`.
- Không đưa secret/token vào spec.
- Exit codes: `0` đã tạo; `2` project/agent/spec sai (báo user, không tự sửa rồi thử lại); `3` request đã có (trả task cũ, không tạo lại); `4` watcher không chạy (báo "hệ thống chưa sẵn sàng").

Thành công trả JSON:

```json
{"ok":true,"duplicate":false,"requestId":"…","taskId":"task_…","runId":"run_…"}
```

Trả lời chat ngay trong lượt này: "Đã giao `task_…` cho `<project>`." Không chờ kết quả.

## Khi user trả lời câu hỏi của worker

Nếu thread đang có assignment chờ (watcher đã gửi card `❓`), chuyển nguyên văn câu trả lời:

```bash
mausbot-orca answer --thread "$OMB_THREAD_ID" --text "<câu trả lời>"
```

- Exit `0`: đã route tới `reply` hoặc retry/stop.
- Exit `2`: không có câu hỏi đang chờ; coi đây là assignment mới.

Với escalation `1) retry  2) dừng`, user chỉ cần trả `1` hoặc `2`.

## Không làm

- Không gọi `orca orchestration ...` trực tiếp; watcher sở hữu binding và state.
- Không gọi `mausbot-orca status` để "theo dõi" trong cùng lượt; watcher tự gửi mốc.
- Không gửi diff, report dài hay transcript worker vào chat.
- Không tự merge, không tự push.
- Không tạo assignment thứ hai cho cùng việc khi exit `3`.
