---
name: advise-dispatch
description: "Biến một ý tưởng/yêu cầu thô thành ticket đã chốt rồi giao cho agent worker qua Orca: chạy quy trình ak-advise (scout, phỏng vấn từng câu, chốt reframing + preview), sinh handoff brief, tạo worktree và gửi brief cho agent bằng orca-cli, không chờ kết quả. Dùng khi người dùng gõ /advise-dispatch, hoặc nói 'chốt yêu cầu rồi giao cho worker', 'advise dispatch'. Không tự implement code."
user-invocable: true
argument-hint: "<yêu cầu | URL> [--project <name[,name]>] [--agent <id>] [--model <provider/id>] [--effort <level>] [--name <tên-worktree>]"
metadata:
  version: "1.1.0"
---

# Advise Dispatch

Chốt yêu cầu với người dùng tới khi rõ ràng, rồi bàn giao trọn việc cho một agent worker trong worktree Orca mới. Skill này dừng ngay khi brief đã tới agent; người dùng tự theo dõi và điều khiển tiếp.

## Tham số

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `<yêu cầu \| URL>` | bắt buộc | Ý tưởng, mô tả lỗi, ticket Jira/GitLab hoặc URL |
| `--project` | suy từ yêu cầu | Alias dự án trong registry, nhiều alias cách bằng dấu phẩy; alias đầu là repo chính |
| `--agent` | `pi` | Agent id, kiểm tra bằng `ORCA agent installed --json` |
| `--model` | `litellm/opencode_go/deepseek-v4.1-flash` | Model của agent (Pi dùng dạng `provider/id`) |
| `--effort` | `high` | Mức suy luận; luôn truyền kèm `--model` (Pi map sang `--thinking`) |
| `--name` | slug kebab-case suy từ yêu cầu | Tên worktree và nhánh |

Người dùng không truyền gì thì dùng mặc định, không hỏi lại.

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
4. Dự án đầu là repo chính (có agent); các dự án còn lại là repo phụ ở bước 4.3.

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
/ak-cook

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

### 4. Send với orca-cli (không chờ)
1. Xác định executable Orca: dùng `$ORCA_CLI_COMMAND` nếu có; không thì `orca-ide` trên Linux ngoài terminal Orca. Không bao giờ chạy `orca` trần ngoài terminal Orca (đó là trình đọc màn hình GNOME). Nạp hướng dẫn `ORCA skills get orca-cli` nếu chưa nạp trong phiên.
2. Kiểm tra agent có trong `ORCA agent installed --json`. Model không chắc đúng id thì tra `pi --list-models` (hoặc lệnh tương đương của agent) và chọn id khớp nhất; mơ hồ thì hỏi một câu.
3. **Việc chạm repo khác** (vd FE + BE): với mỗi repo phụ, lấy repo id từ `intec project resolve` ở bước 0 (không có registry thì tìm trong `ORCA repo list --json`) rồi tạo worktree không có agent:
   `ORCA worktree create --repo id:<repoId> --name <name> --no-parent --setup skip --json`.
   Ghi đường dẫn worktree đó vào mục Workspace của brief và dặn agent chỉ sửa ở đó, không sửa checkout chính của người dùng.
4. **Báo cáo chưa commit**: `plans/reports/` thường chưa commit nên worktree mới không có. Trong brief luôn dùng đường dẫn tuyệt đối tới checkout chính.
5. Ghép start prompt: dòng đầu luôn là `/ak-cook`, sau đó một dòng trống rồi tới toàn bộ handoff brief, để agent chạy brief bằng quy trình ak-cook ngay khi khởi động. Lưu bản sao start prompt vào scratchpad của phiên, rồi tạo worktree chính kèm agent:
   `ORCA worktree create --repo id:<repoId chính> --name <name> --no-parent --agent <agent> --model <model> --effort <effort> --prompt "/ak-cook\n\n<brief>" --json`.
   Dùng `--no-parent` và bỏ `--base-branch` để Orca lấy base mặc định của repo, trừ khi người dùng yêu cầu khác. Không truyền `--activate`.
6. Đọc `result.launch`: bàn giao xong khi `prompt.outcome` là `handed-to-terminal` hoặc `journaled`. Lỗi mất phản hồi thì retry đúng lệnh cũ với `--retry-launch <operationId>`, không launch mới.
7. **Không chờ** agent hoàn thành, không `orchestration check --wait`, không tạo task orchestration.

## Báo cáo cuối

Bảng ngắn gồm: alias dự án (nếu có), worktree chính (id, nhánh, base), các worktree phụ, handle của agent, agent + model, đường dẫn file brief. Nhắc người dùng cách xem tiến độ (`ORCA agent list --json` hoặc mở tab terminal trong Orca) và nhắc xóa các worktree khi xong.

## Ràng buộc

- Không tự implement code hay sửa file ngoài báo cáo trong `plans/reports/` và file brief trong scratchpad.
- Brief luôn mang các ràng buộc của repo (CLAUDE.md/AGENTS.md): ngôn ngữ, quy tắc comment, GitNexus impact/detect-changes, không dùng production, commit nhưng không push/tạo MR trừ khi người dùng yêu cầu.
- Không đưa secret, token hay dữ liệu cá nhân vào brief.
- Trả lời người dùng bằng tiếng Việt có dấu.
