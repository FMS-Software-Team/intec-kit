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

1. Kiểm tra `dist/cli.js`, `dist/web/index.html`, `orca-ide`, `pi`, rồi lấy lock
   `~/.local/state/intec/eval/live.lock` (một eval tại một thời điểm).
2. Cài tạm `extensions/intec-status` và `extensions/intec-guard` vào `~/.pi/agent/extensions`
   (giữ bản cũ để trả lại sau khi xong).
3. Dùng git repo fixture cố định ở `~/.local/state/intec/eval/fixture-repo` (tạo lần đầu, các lần
   sau tái sử dụng) và chỉ `orca repo add` khi Orca chưa biết đường dẫn đó.
4. Đặt mật khẩu dashboard tạm thời (`intec web passwd --password-stdin`, giữ `web.json` cũ để trả
   lại sau), chạy `intec web` trên port riêng rồi `POST /login` để lấy cookie phiên; mọi lệnh API
   sau đó gửi cookie này. Dashboard và agent pi phải nhìn cùng một home: pi do Orca khởi động luôn
   chạy dưới `$HOME` thật, nên extension chỉ tìm thấy queue ở đó.
5. Thêm dự án qua `POST /api/projects` (`mode: "path"`), rồi kiểm `intec project resolve`.
6. Sao lưu `~/.config/intec/todos.yaml` và `projects.yaml` (byte-for-byte) rồi xếp một todo bằng
   `intec todo add --now`; brief yêu cầu agent ghi file trong worktree, thử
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

**Giới hạn đã biết:** Orca CLI không có lệnh xoá repo khỏi danh sách (chỉ `repo hide`). Vì vậy eval
dùng repo fixture cố định và không tạo entry mới sau lần đầu. Nếu bạn từng chạy bản eval cũ (tạo
fixture trong /tmp), các entry chết đó vẫn nằm trong dữ liệu Orca; `orca repo hide` ẩn được nhưng
không xoá, phải xoá tay trong Orca nếu muốn sạch tuyệt đối.

## Khi nào một bước FAIL

## Vì sao dùng home thật

Extension `intec-status`/`intec-guard` chạy trong tiến trình pi mà Orca khởi động; tiến trình đó
không nhận được `--home` hay biến môi trường của eval, nên nó chỉ đọc được queue ở `$HOME` thật.
Vì vậy eval:

- **dừng ngay** nếu đang có `todos.lock` hoặc có todo ở trạng thái `running`/`dispatching` (không
  giẫm lên việc đang chạy),
- **dừng ngay** nếu `~/.local/state/intec/runs/<id kế tiếp>.json` đã tồn tại,
- sao lưu `todos.yaml` + `projects.yaml` trước khi ghi và **khôi phục nguyên bản** khi xong (kể cả
  khi FAIL), nên queue/registry của bạn không đổi,
- xoá `runs/<id>.json` của chính nó.

Trong lúc eval chạy (khoảng vài phút), systemd timer `intec todo run` nếu có sẽ thấy queue đang được
giữ bản sao lưu; todo thật của bạn không bị đụng nhưng có thể bị trễ một nhịp 90 giây.

- `the runs file to appear` quá hạn: pi không load extension. Kiểm `~/.pi/agent/extensions/intec-status/index.ts`
  có tồn tại trong lúc chạy, và pi có bật extension global không.
- `the guard to block the outside write`: agent không chạy đúng brief, hoặc guard không khớp được
  workspace (kiểm `workspace.worktreePath` trong runs file so với `ctx.cwd` thật của pi).
- `the end-of-run report`: agent không gọi `intec_report`; xem `reportMissing` trong runs file.