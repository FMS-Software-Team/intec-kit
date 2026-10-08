---
name: glab-task
description: Đọc task/issue trên GitLab qua glab CLI, trích xuất yêu cầu và phân tích chi tiết kỹ thuật đối chiếu codebase, sau đó sinh file task tài liệu tại docs/tasks/. Use this skill whenever the user muốn đọc task GitLab, lấy yêu cầu từ issue, phân tích ticket, tạo tài liệu task trong docs/tasks/, hoặc chuẩn bị trước khi implement feature/fix từ GitLab issue.
metadata:
  version: "1.0.0"
---

# GitLab Task Analysis

Khai thác và phân tích chi tiết issue từ GitLab thông qua công cụ dòng lệnh `glab`, trích xuất toàn bộ yêu cầu nghiệp vụ và kỹ thuật, đối chiếu với hiện trạng codebase, rồi sinh file tài liệu đặc tả task hoàn chỉnh tại thư mục `docs/tasks/`.

## When to use

- Người dùng cung cấp đường dẫn GitLab issue, mã issue (ví dụ `#1`, `1`) hoặc mã STT tính năng (ví dụ `STT 3`, `STT 24`).
- Người dùng yêu cầu "đọc task", "phân tích issue", "lấy yêu cầu ticket", hoặc muốn tạo tài liệu chuẩn bị trước khi viết code.
- Khởi động phiên làm việc mới trên một branch hoặc workspace gắn liền với một issue cụ thể cần nắm rõ phạm vi nghiệp vụ.
- Không dùng cho việc triển khai code trực tiếp: sau khi có tài liệu phân tích trong `docs/tasks/`, chuyển sang các workflow lập kế hoạch hoặc triển khai (`ak:plan`, `ak:cook`).
- Không dùng cho việc quản lý commit, push branch hoặc tạo Merge Request: chuyển sang kỹ năng `vif-git` vì đó là công cụ chuyên biệt quản lý luồng git.
- Không dùng cho ticket Jira: dùng `vt-jira` khi làm việc với Jira qua MCP.

## How to work

### Bước 1 — Tiếp nhận và xác định Issue ID

Xác định issue cần đọc từ các nguồn đầu vào theo thứ tự ưu tiên:

1. **Người dùng truyền trực tiếp:**
   - Số issue hoặc ký hiệu: `1`, `#1`, `20`.
   - Đường dẫn URL GitLab: ví dụ `https://git.vietinfo.tech:8443/dtc/iam-service/-/issues/1` -> bóc tách ra số IID là `1`.
   - Mã STT tính năng: ví dụ `STT 3` -> dùng lệnh `glab issue list --search "STT 3"` để tìm issue IID tương ứng.
2. **Tự động nhận diện từ ngữ cảnh làm việc khi người dùng không chỉ định:**
   - Kiểm tra tên thư mục workspace hiện tại (ví dụ: `stt-3-thi-t-l-p-ch-nh-s-ch-m-t-kh-u` chứa tiền tố `stt-3` -> tìm issue liên quan đến STT 3).
   - Kiểm tra tên git branch hiện tại qua `git branch --show-current` (ví dụ: `feat/issue-1-password-policy` -> trích xuất issue `#1`).
   - Nếu vẫn không xác định được, chạy `glab issue list` để hiển thị danh sách các issue đang mở và xác nhận lại với người dùng.

### Bước 2 — Thu thập dữ liệu từ GitLab qua `glab`

Kiểm tra trạng thái xác thực bằng `glab auth status` trước khi gọi dữ liệu vì các lệnh sau sẽ thất bại nếu token chưa đăng nhập hoặc hết hạn.

Truy xuất nội dung chi tiết của issue bằng các lệnh:

```bash
# Đọc nội dung mô tả đầy đủ dạng văn bản
glab issue view <issue-id>

# Đọc các thảo luận, bình luận bổ sung từ Product Owner và thành viên nhóm
glab issue view <issue-id> --comments

# Trích xuất dữ liệu có cấu trúc dạng JSON để lấy chính xác các trường
glab issue view <issue-id> -F json
```

Ghi nhận các trường dữ liệu cốt lõi:
- `iid`, `title`, `description`, `state`.
- `author`, `assignees`, `labels`, `milestone`.
- `created_at`, `updated_at`, `web_url`.
- Nội dung các bình luận (`notes`) để không bỏ sót các quyết định hoặc làm rõ nghiệp vụ được thảo luận sau khi issue được tạo.

Nếu issue không tồn tại hoặc tài khoản không có quyền truy cập, thông báo rõ nguyên nhân cho người dùng thay vì suy đoán thông tin.

### Bước 3 — Phân tích yêu cầu và đối chiếu với Codebase

Kết hợp thông tin bóc tách từ issue với kiến trúc của repository hiện tại (tham chiếu `CLAUDE.md`, tài liệu kiến trúc trong `docs/rules/`, và cấu trúc thư mục thực tế):

1. **Bóc tách nghiệp vụ:**
   - Xác định rõ tác nhân (Actors) và mục tiêu cốt lõi của tính năng.
   - Liệt kê chi tiết các bước trong từng giao dịch nghiệp vụ (Business Transactions).
   - Xác định các tiêu chí nghiệm thu (Acceptance Criteria) bắt buộc phải thỏa mãn.
2. **Phân tích hiện trạng và lỗ hổng (Gap Analysis):**
   - Rà soát các file nguồn hiện có trong dự án xem đã có sẵn những gì (Entities, DbContext, Helpers, Middleware, Endpoints liên quan).
   - Chỉ ra cụ thể những thành phần còn thiếu cần xây dựng mới: bảng dữ liệu, Migration, Feature Slices (Endpoint, Request, Response, Validator), Business Services.
3. **Đánh giá rủi ro kỹ thuật và phụ thuộc:**
   - Nhận diện các điểm nhạy cảm: bảo mật mật khẩu, mã hóa, cơ chế khóa tài khoản, phân quyền, giao dịch cơ sở dữ liệu.
   - Liệt kê các tính năng hoặc task khác phụ thuộc hoặc bị phụ thuộc.
   - Nêu các câu hỏi mở nếu mô tả trong issue còn điểm mơ hồ cần người dùng hoặc Product Owner làm rõ thêm.

### Bước 4 — Sinh tài liệu đặc tả tại `docs/tasks/`

Đảm bảo thư mục `docs/tasks/` đã được khởi tạo:

```bash
mkdir -p docs/tasks
```

Quy tắc đặt tên file:
- Với issue có mã STT: `docs/tasks/stt-<num>-<slug>.md` (ví dụ: `docs/tasks/stt-03-thiet-lap-chinh-sach-mat-khau.md`).
- Với issue thông thường: `docs/tasks/issue-<id>-<slug>.md` (ví dụ: `docs/tasks/issue-15-quan-ly-api.md`).
- Phần `<slug>` là tiếng Việt không dấu, chữ thường, nối với nhau bằng dấu gạch ngang (kebab-case).

Nội dung file được soạn thảo đầy đủ, mạch lạc theo cấu trúc định nghĩa tại `references/task-template.md`. Điền chi tiết các mục phân tích kỹ thuật, không để trống hoặc dùng nội dung giữ chỗ chung chung.

### Bước 5 — Báo cáo kết quả

Sau khi ghi file, tóm tắt kết quả cho người dùng gồm:
- Đường dẫn file tài liệu đã sinh trong `docs/tasks/`.
- Tóm tắt mục tiêu chính và các giao dịch nghiệp vụ của task.
- Danh sách các công việc kỹ thuật trọng tâm cần thực hiện tiếp theo.

## Scope & Security

- Kỹ năng này chỉ thực hiện việc đọc dữ liệu từ GitLab, phân tích yêu cầu kỹ thuật và ghi tài liệu vào `docs/tasks/`.
- Không tự ý sửa đổi trạng thái issue, không đóng issue, và không thay đổi người thực hiện trên GitLab.
- Không tự ý viết mã nguồn triển khai hay thay đổi logic nghiệp vụ trong dự án; việc triển khai được thực hiện bởi các bước tiếp theo.
- Không ghi các thông tin bảo mật nhạy cảm như mật khẩu, private token vào file tài liệu.

## Resources

- `references/task-template.md`: Mẫu tài liệu đặc tả chuẩn cho task lưu tại `docs/tasks/`.
- `references/glab-cheatsheet.md`: Danh mục các lệnh `glab` CLI thông dụng và cấu trúc dữ liệu JSON từ GitLab.
