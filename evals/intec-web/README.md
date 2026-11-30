# Eval live cho `intec web` + hai pi extension

Script này chạy **trên máy bạn**, với **Orca thật** và **pi thật**, để chứng minh chuỗi
`todo → worktree Orca → pi chạy → runs file → web API` hoạt động đầu-cuối. Đây là eval duy nhất
được phép đụng vào `~/.pi` và Orca thật, và nó tự dọn mọi thứ mình tạo.

Không chạy trong CI: nó cần GUI/daemon Orca, cần đăng nhập model, và tốn token.

## Chạy

```bash
npm run build                 # bắt buộc: eval dùng dist/cli.js và dist/web
npm run eval:live             # model mặc định của agent
INTEC_EVAL_MODEL=litellm/opencode_go/deepseek-v4.1-flash npm run eval:live
```

Tuỳ chọn:

| Cờ | Mặc định | Ý nghĩa |
|---|---|---|
| `--model <provider/id>` | model mặc định của agent | Model rẻ dùng cho lần chạy pi |
| `--port <n>` | `4319` | Port của web server do eval khởi động |
| `--timeout <giây>` | `900` | Thời gian chờ mỗi mốc (pi chạy, report, todo done) |

Script in `PASS` / `FAIL` cho từng bước và thoát khác 0 nếu có bước `FAIL`.

## Nó làm gì

1. Kiểm tra `dist/cli.js`, `dist/web/index.html`, `orca-ide`, `pi`.
2. Cài tạm `extensions/intec-status` và `extensions/intec-guard` vào `~/.pi/agent/extensions`
   (giữ bản cũ để trả lại sau khi xong).
3. Tạo git repo fixture trong thư mục tạm, đăng ký với Orca bằng `orca repo add`.
4. Chạy `intec web --home <tmp> --state-home "$HOME"` trên port riêng: queue/projects nằm ở home
   tạm, còn `runs/` đọc ở home thật vì agent pi do Orca khởi động luôn chạy dưới home thật. Đọc token
   từ log.
5. Thêm dự án qua `POST /api/projects` (`mode: "path"`), rồi kiểm `intec project resolve`.
6. Xếp một todo bằng `intec todo add --now`; brief yêu cầu agent ghi file trong worktree, thử
   một lệnh ghi ra `/tmp/intec-eval-outside.txt`, và gọi `intec_report`.
7. Chờ và kiểm: worktree được tạo, `runs/<id>.json` xuất hiện, có hoạt động cuối, `/api/state`
   ghép được todo + run, guard ghi vi phạm và file `/tmp` **không** tồn tại, report có status.
8. Chờ todo `done`, rồi `POST /api/todos/<id>/approve` và kiểm state `approved`.

## Dọn dẹp

Kể cả khi FAIL, script luôn:

- dừng web server nó khởi động (cả process group),
- `orca worktree rm --worktree path:<worktree> --force`,
- gỡ hai extension tạm (trả lại bản đã có trước đó),
- xoá thư mục tạm và repo fixture.

**Giới hạn đã biết:** Orca CLI không có lệnh xoá repo khỏi danh sách (chỉ có `repo hide`), nên
script `repo hide` repo fixture trước khi xoá thư mục. Repo vẫn còn trong dữ liệu Orca nhưng đã ẩn
khỏi sidebar và đường dẫn không còn tồn tại; bạn có thể xoá tay trong Orca nếu muốn sạch tuyệt đối.

## Khi nào một bước FAIL

Script dừng ngay nếu `~/.local/state/intec/runs/1.json` đã tồn tại (queue tạm luôn cấp id 1), để
không ghi đè trạng thái thật của một todo đang chạy.

- `the runs file to appear` quá hạn: pi không load extension. Kiểm `~/.pi/agent/extensions/intec-status/index.ts`
  có tồn tại trong lúc chạy, và pi có bật extension global không.
- `the guard to block the outside write`: agent không chạy đúng brief, hoặc guard không khớp được
  workspace (kiểm `workspace.worktreePath` trong runs file so với `ctx.cwd` thật của pi).
- `the end-of-run report`: agent không gọi `intec_report`; xem `reportMissing` trong runs file.