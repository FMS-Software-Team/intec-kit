---
name: advise-dispatch
description: "Biến một ý tưởng/yêu cầu thô thành ticket đã chốt rồi xếp brief vào hàng đợi todo per-máy để agent worker nhận qua Orca khi còn slot: chạy quy trình ak-advise (scout, phỏng vấn từng câu, chốt reframing + preview), sinh handoff brief, khai báo phụ thuộc giữa các todo; cờ --now giao ngay, không chờ kết quả. Dùng khi người dùng gõ /advise-dispatch, hoặc nói 'chốt yêu cầu rồi giao cho worker', 'advise dispatch'. Không tự implement code."
user-invocable: true
argument-hint: "<yêu cầu | URL> [--project <name[,name]>] [--agent <id>] [--name <tên-worktree>] [--now]"
metadata:
  version: "1.3.0"
---

# Advise Dispatch

Chốt yêu cầu với người dùng tới khi rõ ràng, rồi bàn giao trọn việc cho hàng đợi todo per-máy: brief đã chốt nằm trong `~/.config/intec/todos.yaml`, và `intec web` tự chạy `intec todo run` mỗi 90 giây để tạo worktree Orca + giao brief khi còn slot. Skill này dừng ngay khi brief đã vào queue hoặc đã tới agent; người dùng tự theo dõi và điều khiển tiếp.

## Tham số

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `<yêu cầu \| URL>` | bắt buộc | Ý tưởng, mô tả lỗi, ticket Jira/GitLab hoặc URL |
| `--project` | suy từ yêu cầu | Alias dự án trong registry, nhiều alias cách bằng dấu phẩy; alias đầu là repo chính |
| `--agent` | `defaults.agent` trong `~/.config/intec/todos.yaml` (chỉ `pi`) | Runner; không truyền thì lấy mặc định đã đặt ở `intec web` → Cài đặt |
| `--model` / `--effort` | — | **Không còn dùng được ở `intec todo add`** (lệnh từ chối và exit ≠ 0). Model/effort của worker khai trong `runner:` của dự án ở `~/.config/intec/projects.yaml`, hoặc `defaults` cấp máy. intec không còn review hai phiên: worker tự review bằng skill rồi mở PR |
| `--name` | slug kebab-case suy từ yêu cầu | Tên worktree và nhánh |
| `--now` | tắt | Giao ngay mục vừa thêm, bỏ qua giới hạn slot (`intec todo add --now`) |

Người dùng không truyền gì thì dùng mặc định, không hỏi lại. Model/effort **không** còn là cờ của
`intec todo add`: mỗi lần giao việc, queue đọc lại `~/.config/intec/projects.yaml` (khối `runner:` cho
worker, `review:` cho reviewer) rồi mới tới khối `defaults` của `~/.config/intec/todos.yaml` (sửa ở
`intec web` → Cài đặt). Vì vậy đổi model của một dự án chỉ cần sửa registry, không phải tạo lại todo.

```yaml
# ~/.config/intec/projects.yaml
sessions:
  - name: fms-be
    cwd: ~/tuan-vu/FMS.Application
    role: dev
    runner: { agent: pi, model: litellm/opencode_go/deepseek-v4.1-flash, effort: high }
    review: { agent: pi, model: devin/swe-2.1, effort: medium }   # tuỳ chọn
```

## Quy trình

### 0. Chọn dự án từ registry
Registry nằm ở `~/.config/intec/projects.yaml` (per-máy, không commit), quản lý bằng `intec project list|add|remove`:

```yaml
version: 1
sessions:
  - { name: fms-be,  cwd: ~/tuan-vu/FMS.Application, role: dev }
  - { name: fms-web, cwd: ~/tuan-vu/FMS.WebApp,      role: dev }
```

1. Chạy `intec project list --json` (không có `intec` trên PATH thì `node <intec-kit>/dist/cli.js`). Kết quả `[]` hoặc chưa có file thì bỏ qua bước này và dùng repo hiện tại như cũ.
2. Chỉ entry `role: dev` là đích dispatch. Có `--project` thì dùng đúng thứ tự đó. Không có thì suy từ yêu cầu; mơ hồ thì hỏi đúng một câu kèm danh sách alias.
3. Chạy `intec project resolve <a,b> --json` để lấy `cwd` tuyệt đối, `repoId` Orca và `baseRef` của từng dự án. Lệnh exit khác 0 (alias lạ, `cwd` không tồn tại, repo chưa đăng ký Orca) thì dừng, báo nguyên văn lỗi cho người dùng và không tạo worktree nào. Không tự `repo add`.
4. Dự án đầu là repo chính (có agent); các dự án còn lại là repo phụ ở bước 4.

### 1. ak-advise
Nạp skill `ak-advise` theo cơ chế của runtime đang chạy (Pi: đọc `~/.pi/agent/skills/ak-advise/SKILL.md`) và theo đúng quy trình của nó: phân tích đầu vào, scout codebase liên quan (dùng GitNexus nếu repo yêu cầu), tóm tắt phát hiện cho người dùng trước khi hỏi. Có dự án từ bước 0 thì scout trong `cwd` của từng dự án và đọc CLAUDE.md/AGENTS.md của chúng cho mục Constraints. Tái dùng các báo cáo scout/brainstorm đã có trong `plans/reports/` của phiên hiện tại thay vì scout lại.

### 2. Phỏng vấn để clear yêu cầu
- Hỏi qua công cụ hỏi người dùng (`AskUserQuestion`), mỗi lần đúng một câu, kèm phương án khuyến nghị.
- Chỉ hỏi câu làm thay đổi phạm vi, hành vi hoặc tiêu chí nghiệm thu. Câu nào scout trả lời được thì tự kiểm chứng, không hỏi.
- Khi câu trả lời mâu thuẫn với câu trước, hỏi lại đúng điểm mâu thuẫn; ưu tiên câu trả lời mới nhất và ghi rõ cái bị thay.
- Câu trả lời tự do khó hiểu (không khớp phương án) thì diễn giải lại thành 2–3 phương án cụ thể và hỏi xác nhận.

### 3. Chốt reframing
- Trình bày: Vấn đề, Yêu cầu (đánh số, kiểm chứng được), Done means (trạng thái quan sát được bằng lệnh/số/file), Ngoài phạm vi, Ràng buộc.
- Kèm preview: sơ đồ Mermaid và mockup dạng text (trước/sau, màn hình, input/output), ghi rõ là đề xuất.
- Hỏi một câu xác nhận. Chưa đúng thì quay lại bước 2 cho phần khác biệt.
- Sau khi xác nhận, đưa phần tư vấn ngắn gọn (nên làm, không nên làm, chưa kiểm chứng) và sinh handoff brief:

```text
Objective: ...
Workspace: ...
Đọc trước: ...
Cách làm đã chốt: ...
Done means: ...
Out of scope: ...
Constraints: ...
Stop and ask only if: ...
```

- Ghi brief chốt yêu cầu vào `plans/reports/brainstorm-<date>-<slug>.md` theo quy ước đặt tên của repo.

### 4. Ghi brief vào hàng đợi todo (không chờ)
1. Xác định executable Orca: dùng `$ORCA_CLI_COMMAND` nếu có; không thì `orca-ide` trên Linux ngoài terminal Orca. Không bao giờ chạy `orca` trần ngoài terminal Orca (đó là trình đọc màn hình GNOME). Kiểm tra agent có trong `ORCA agent installed --json`; model không chắc đúng id thì tra `pi --list-models` và chọn id khớp nhất, mơ hồ thì hỏi một câu. Đây chỉ là kiểm tra sớm: bước giao thật do queue làm sau.
2. **Phụ thuộc**: chạy `intec todo list --json` (không có file thì queue rỗng). Nếu có todo cùng dự án ở state `ready`, `running` hoặc `done`, hỏi đúng một câu: "Có cần chờ todo nào không?" kèm danh sách `#id — name (state)`. Người dùng chọn thì điền `--after <id[,id]>`; không chọn thì bỏ trống.
3. Ghi brief đã chốt (file trong `plans/reports/`, thường chưa commit nên dùng **đường dẫn tuyệt đối**) vào queue:
   `intec todo add --brief-file <đường dẫn brief> --project <a[,b]> [--agent <id>] [--name <tên>] [--after 1,2] [--notify-thread "$OMB_THREAD_ID"] [--skill "<tên> [--đối-số]"]`
   Không truyền `--model`, `--effort` hay bất kỳ cờ review nào: `intec todo add` từ chối chúng (intec không còn review hai phiên; worker tự review bằng skill rồi mở PR). Muốn đổi model thì sửa `runner:` trong `projects.yaml` rồi báo người dùng. Chỉ thêm `--skill` khi người dùng chốt một skill khác cho riêng việc này; bỏ trống thì worker chạy `runner.skill` của dự án → `defaults.skill` → `ak-vibe --beta`. Dự án chưa khai `runner.model` và `defaults.model` cũng trống thì todo sẽ `failed` với lỗi nêu tên dự án và khoá thiếu — báo người dùng cấu hình trước khi xếp việc.
   Không có `intec` trên PATH thì `node <intec-kit>/dist/cli.js todo add ...`. Alias đầu trong `--project` là repo chính (có agent); các alias sau là repo phụ, queue tạo worktree riêng cho chúng và nối đường dẫn vào prompt của agent.
   - Chạy trong bot openmausbot (biến `OMB_THREAD_ID` không rỗng) thì **luôn** thêm `--notify-thread "$OMB_THREAD_ID"`: queue tự gửi một tin gộp về thread đó khi todo xong, hỏng hoặc cần người trả lời. Vì vậy bot **không** tự gọi `intec todo wait` hay `intec todo list` để theo dõi — chỉ chờ tin báo.
4. **Giao ngay** khi người dùng yêu cầu: thêm `--now` vào đúng lệnh trên. Nó thêm todo rồi giao ngay mục đó, bỏ qua giới hạn slot, dùng chung một đường giao với queue — skill không tự gọi `worktree create` nữa.
5. Trong brief, mục Workspace ghi **alias dự án** thay vì đường dẫn worktree (worktree chưa tồn tại lúc chốt); queue nối thêm đường dẫn worktree thật khi giao. Dặn agent chỉ sửa trong worktree đó, không sửa checkout chính của người dùng; báo cáo chưa commit thì dùng đường dẫn tuyệt đối tới checkout chính.
6. Đọc id todo vừa tạo để báo cáo. **Không chờ** agent hoàn thành, không `orchestration check --wait`, không tạo task orchestration.

## Báo cáo cuối

Bảng ngắn gồm: alias dự án (nếu có), id todo + state, tên worktree, **model/effort hiệu lực** (đọc từ `intec todo show <id>` hoặc `intec todo list --json` với khối `runner`/`reviewer`), `--after` nếu có, đường dẫn file brief. Kèm câu nhắc: model/effort giờ khai trong `projects.yaml`, không truyền cờ khi thêm todo. Kèm một dòng slot: lấy từ `intec todo list` (dòng `slots x/y`) hoặc `intec todo list --json`.

Nhắc người dùng: `intec todo run` giao ngay khi muốn không chờ lượt 90 giây; `intec todo approve <id>` sau khi review và merge để mở khoá các todo phụ thuộc; `intec setup` nếu máy chưa có web service (service chạy chu kỳ 90 giây, không còn timer systemd riêng); xem tiến độ bằng `intec todo list` hoặc `ORCA agent list --json`; agent hỏi lại thì xem bằng `intec todo ask` và trả lời bằng `intec todo reply <id> "<câu trả lời>"` (skill `todo-inbox` hướng dẫn trọn quy trình); xoá worktree khi xong.

## Ràng buộc

- Không tự implement code hay sửa file ngoài báo cáo trong `plans/reports/` và file brief trong scratchpad.
- Brief luôn mang các ràng buộc của repo (CLAUDE.md/AGENTS.md): ngôn ngữ, quy tắc comment, GitNexus impact/detect-changes, không dùng production, commit nhưng không push/tạo MR trừ khi người dùng yêu cầu.
- Không đưa secret, token hay dữ liệu cá nhân vào brief.
- Trả lời người dùng bằng tiếng Việt có dấu.
