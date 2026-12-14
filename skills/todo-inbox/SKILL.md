---
name: todo-inbox
description: "Theo dõi và trả lời các agent worker do hàng đợi `intec todo` giao qua Orca khi chúng dừng lại hỏi người: tìm worker đang chờ (`intec todo ask`), đọc câu hỏi và ngữ cảnh, quyết định câu trả lời cùng người dùng, gửi bằng `intec todo reply`, kiểm chứng worker chạy tiếp; giao thêm việc cho worker đã xong bằng `intec todo send`; kèm vòng điều phối với `intec todo wait` (exit 4 = có worker chờ). Dùng khi người dùng gõ /todo-inbox, hoặc nói 'worker đang hỏi', 'agent cần tôi', 'trả lời worker', 'xem todo nào đang chờ', 'giao thêm việc cho worker đã xong', 'theo dõi todo tới khi xong'. Không dùng để chốt yêu cầu hay xếp việc mới (đó là advise-dispatch), không tự implement code thay worker."
user-invocable: true
argument-hint: "[<id[,id]>] [--watch] [--timeout <s>]"
metadata:
  version: "1.0.0"
---

<!-- skill-standard-exempt: Vietnamese headings (Khi dùng / Done khi) carry the activation boundary and done criteria -->

# Todo Inbox

Worker do `intec todo` giao chạy trong terminal Orca không có ai ngồi trước. Khi một worker dừng để hỏi,
Orca báo trạng thái `blocked` hoặc `waiting` cho agent đó, và `intec` chuyển thành "cần người":
`intec todo list` hiện `running (chờ bạn)`, `intec todo ask` in câu hỏi, `intec todo wait` thoát với
exit `4`. Skill này là phía người điều phối: tìm câu hỏi, chốt câu trả lời với người dùng, gõ câu
trả lời vào đúng terminal, rồi xác nhận worker đã chạy tiếp.

## Khi dùng

- Người dùng hỏi worker nào đang chờ, hoặc muốn trả lời một worker.
- Đang theo dõi một hay nhiều todo tới khi xong (`--watch`), để không bỏ sót câu hỏi giữa chừng.
- Tin `[intec todo] … cần trả lời` do queue gửi vào chat openmausbot (todo có `--notify-thread`) cũng
  là việc của skill này: đọc câu hỏi trong tin rồi xử lý bằng `intec todo reply <id>` theo quy trình dưới,
  không cần chạy `intec todo ask` trước.
- Không dùng cho: chốt yêu cầu và xếp brief mới (`advise-dispatch`), review/merge kết quả, hay làm hộ
  phần việc của worker trong worktree của nó.

## Tham số

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `<id[,id]>` | mọi todo đang `running` | Chỉ xét các todo này |
| `--watch` | tắt | Ở lại theo dõi bằng `intec todo wait` cho tới khi các todo xong, trả lời từng câu hỏi khi chúng xuất hiện |
| `--timeout <s>` | không giới hạn | Truyền thẳng cho `intec todo wait` khi `--watch` |

## Vòng đời một todo

```text
intec todo add ──► ready ──(intec web 90s / todo run / --now)──► running ──► done ──(duyệt PR + merge)──► approve
                                                                   │  ▲                      │
                                          agent dừng hỏi (blocked/ │  │ intec todo reply    │ intec todo send
                                          waiting trong Orca)      ▼  │ <id> "<trả lời>"      ▼ <id> "<yêu cầu>"
                                                          running (chờ bạn)              running (lượt tiếp)
```

- Lượt đồng bộ với Orca (`intec web` mỗi 90 giây, `todo run`, `todo wait`, `todo ask`) đặt hoặc xoá
  cờ "chờ bạn" theo trạng thái agent. `intec todo list` chỉ đọc file queue nên có thể trễ tới một lượt;
  `intec todo ask` luôn đồng bộ trước khi in.
- Trạng thái todo vẫn là `running` khi worker chờ: worker vẫn giữ slot, nên một worker hỏi mà không ai
  trả lời sẽ chặn hàng đợi.
- Mỗi worker nhận ghi chú "chạy không có người trông" ở đầu prompt (sau dòng `/skill:<skill>` của todo; lượt `todo send` dùng `/skill:ak-cook`): tự quyết những gì
  quyết được, ghi giả định vào báo cáo, chỉ hỏi khi thật sự bị chặn. Câu hỏi tới tay bạn vì vậy thường
  là thứ worker không thể tự suy ra.

### Giao tiếp sau khi xong

Một todo đã `done`, hoặc `failed` mà còn worktree, nhận thêm việc mà không cần tạo todo mới:
`intec todo send <id> "<yêu cầu>"` (hoặc `--text-file <f>|-`). Lệnh gõ yêu cầu vào terminal của chính
agent đó nếu phiên còn sống, không thì mở agent mới trong worktree đã có, rồi đưa todo về `running` và
ghi lần gửi vào `followUps`. Từ đó `intec todo wait`, `todo ask` và các bước 1–5 ở trên theo dõi tiếp
như một lượt chạy bình thường. Yêu cầu chỉnh sửa nhỏ sau review nên đi qua đường này, không dùng `retry`
(mất worktree) hay `todo add` (worktree mới). `send` từ chối todo đang `running` (dùng `reply`), todo
`approved` (dùng `todo add --after`) và todo `failed` không còn worktree (dùng `retry`).

## Quy trình

### 1. Tìm worker đang chờ

1. Chạy `intec todo ask --json` (không có `intec` trên PATH thì `node <intec-kit>/dist/cli.js todo ask --json`).
   Kết quả là `{items: [{id, name, question, worktreePath, orcaSessionId}]}`. Có tham số id thì chỉ giữ các id đó.
2. `items` rỗng thì báo "không có worker nào đang chờ" và dừng (trừ khi `--watch`, xem bước 5).
3. Dòng `could not sync with Orca` trên stderr nghĩa là danh sách lấy từ lượt đồng bộ trước: vẫn dùng
   được, nhưng báo cho người dùng biết dữ liệu có thể cũ.

### 2. Đọc đủ ngữ cảnh trước khi trả lời

`question` là tin nhắn cuối của agent; đôi khi nó cắt ngữ cảnh hoặc trống. Khi cần thêm:

- `ORCA agent read orca_session_id:<orcaSessionId> --limit 5` để đọc mấy lượt gần nhất của worker.
  `ORCA` là `$ORCA_CLI_COMMAND` nếu có, không thì `orca-ide` trên Linux ngoài terminal Orca.
  **Không** chạy `orca` trần ngoài terminal Orca (trên GNOME đó là trình đọc màn hình).
- Brief gốc nằm trong `intec todo list --json` (trường `brief` của todo) — đối chiếu với mục
  "Cách làm đã chốt", "Done means", "Out of scope".
- Cần xem code worker đang sửa thì đọc trong `worktreePath`; chỉ đọc, không sửa.

### 3. Chốt câu trả lời

- Câu trả lời đã có sẵn trong brief, trong quyết định người dùng vừa nói ở phiên này, hoặc kiểm chứng
  được từ repo thì soạn luôn, trích nguồn trong một dòng khi báo người dùng.
- Câu hỏi đụng tới phạm vi, hành vi, dữ liệu thật, chi phí, thao tác phá huỷ hoặc không đảo ngược được,
  hay bất cứ quyết định nào brief không nói tới: **hỏi người dùng**, mỗi lần một câu, qua công cụ hỏi
  người dùng của runtime (`AskUserQuestion` nếu có), kèm phương án khuyến nghị. Không tự quyết thay.
- Nhiều worker cùng chờ thì xử lý theo id tăng dần; câu hỏi giống nhau giữa các worker có thể gộp một lần
  hỏi, nhưng vẫn trả lời từng worker riêng.
- Câu trả lời phải tự đủ nghĩa: worker không thấy cuộc trò chuyện của bạn. Viết như
  "Dùng Postgres (theo brief mục Constraints). Không tạo migration mới; sửa migration 0042."
  thay vì "ok, cái thứ hai".

### 4. Gửi và kiểm chứng

1. Gửi: `intec todo reply <id> "<câu trả lời>"`. Câu trả lời nhiều dòng hoặc có ký tự đặc biệt thì ghi
   ra file trong scratchpad rồi `intec todo reply <id> --text-file <file>` (hoặc `--text-file -` qua stdin).
2. Lệnh in `replied to #<id> (<name>) via term_...` là đã gõ và submit vào terminal agent.
3. Kiểm chứng sau ~15–30 giây: `intec todo ask --json` không còn id đó, hoặc `ORCA agent read ... --limit 2`
   cho thấy lượt mới đã bắt đầu. Worker vẫn chờ thì đọc lại câu hỏi mới — thường là câu hỏi tiếp theo,
   không phải gửi hỏng; **không** gửi lại cùng câu trả lời.
4. Lỗi thường gặp của `reply`:

| Lỗi | Nghĩa | Xử lý |
|---|---|---|
| `only a running todo has an agent to answer` | Todo đã `done`/`failed`/... | Đọc `intec todo list`; không còn ai để trả lời |
| `no live terminal in <worktree>` | Workspace đang ngủ hoặc đã đóng trong Orca | Nhờ người dùng mở workspace trong Orca, rồi gửi lại |
| `<n> terminals ... could be the agent` | Có nhiều terminal agent trong worktree, không đoán được | Báo người dùng trả lời trực tiếp trong Orca, kèm câu trả lời đã soạn |
| `could not send the answer` | Orca từ chối hoặc mất kết nối | Báo nguyên văn lỗi; chỉ thử lại khi người dùng đồng ý |

### 5. Theo dõi tới khi xong (`--watch`)

Lặp:

```text
intec todo wait <id[,id]> --json [--timeout <s>]
  exit 0 → tất cả done/approved: báo kết quả, dừng
  exit 4 → có worker chờ: làm bước 1–4 cho các id có needsInput, rồi quay lại wait
  exit 2 → có todo failed/cancelled/blocked: báo nguyên văn error, dừng (không tự retry)
  exit 3 → hết --timeout: báo trạng thái hiện tại, dừng
```

`wait` chạy lâu: chạy nó ở chế độ chờ dài của runtime (timeout lệnh đủ lớn hoặc chạy nền rồi chờ kết
quả), không poll dày bằng vòng lặp tự viết. Không dùng `--ignore-input` trong vòng này — đó là cờ cho
bên điều phối không trả lời được, muốn chờ tới khi xong.

## Done khi

- Mọi worker chờ trong phạm vi đã được trả lời và kiểm chứng đã chạy tiếp, hoặc đã được báo rõ cho
  người dùng vì sao không trả lời được (cần người dùng quyết, terminal không mở, lỗi Orca).
- Với `--watch`: `intec todo wait` trả exit `0`, `2` hoặc `3` và kết quả đã được báo lại.

## Báo cáo cuối

Bảng ngắn: `#id — name`, câu hỏi (tóm một dòng), câu trả lời đã gửi, nguồn của câu trả lời (brief /
người dùng / repo), trạng thái sau khi gửi. Liệt kê riêng các câu hỏi còn chờ người dùng quyết.
Khi todo đã `done`, nhắc: review worktree, merge, rồi `intec todo approve <id>` để mở khoá todo phụ thuộc.

## Ràng buộc

- Không sửa file trong worktree của worker và không gõ gì khác vào terminal của nó ngoài câu trả lời
  (`intec todo reply` là đường duy nhất; không dùng `orca terminal send` tay với phím điều khiển).
- Không tự quyết thay người dùng những gì brief không nói tới; không gửi secret, token, mật khẩu qua `reply`.
- Không `cancel`/`retry`/`approve` todo trừ khi người dùng yêu cầu.
- Trả lời người dùng bằng tiếng Việt có dấu.
