# GitLab CLI (glab) Cheatsheet & Patterns

Tài liệu hướng dẫn các lệnh `glab` thường dùng để tra cứu và phân tích issue trong quá trình xử lý task.

## 1. Kiểm tra trạng thái xác thực và cấu hình repo

```bash
# Kiểm tra phiên đăng nhập và token của GitLab
glab auth status

# Kiểm tra repository remote hiện tại
git remote get-url origin
```

Nếu phiên đăng nhập hết hạn hoặc chưa cấu hình:
- Chạy `glab auth login` để đăng nhập bằng token cá nhân (Personal Access Token có quyền `api`, `read_api`, `read_repository`).

## 2. Lệnh tra cứu Issue cơ bản

```bash
# Xem chi tiết một issue theo IID dạng văn bản
glab issue view <issue-id>

# Xem chi tiết kèm theo các bình luận và lịch sử thảo luận
glab issue view <issue-id> --comments

# Xem chi tiết issue dưới định dạng JSON để bóc tách trường dữ liệu
glab issue view <issue-id> -F json

# Xem issue từ một repository khác (nếu cần chỉ định rõ owner/repo)
glab issue view <issue-id> -R <group/repo>
```

## 3. Lệnh tìm kiếm và liệt kê Issue

```bash
# Liệt kê các issue đang mở trong repo hiện tại
glab issue list

# Liệt kê tất cả issue bao gồm cả đã đóng
glab issue list --all

# Tìm kiếm issue theo từ khóa trong tiêu đề hoặc mô tả
glab issue list --search "STT 3"

# Lọc issue theo nhãn (labels)
glab issue list -l "bmt:basic"

# Lọc issue được gán cho người dùng hiện tại
glab issue list --assignee=@me

# Xuất danh sách issue dạng JSON để xử lý tự động
glab issue list -O json
```

## 4. Cấu trúc dữ liệu JSON từ `glab issue view <id> -F json`

Các trường chính cần quan tâm khi đọc dữ liệu từ GitLab:
- `iid`: Số thứ tự của issue trong dự án (ví dụ: `1`).
- `title`: Tiêu đề issue (ví dụ: `[STT 3] Thiết lập chính sách mật khẩu`).
- `description`: Nội dung mô tả chi tiết bằng định dạng Markdown.
- `state`: Trạng thái (`opened`, `closed`).
- `labels`: Mảng các nhãn gắn kèm (ví dụ: `["bmt:basic", "scope:iam"]`).
- `author`: Thông tin người tạo (`username`, `name`).
- `assignees`: Mảng thông tin những người được gán thực hiện.
- `milestone`: Thông tin cột mốc hoặc phiên phát hành nếu có.
- `created_at` / `updated_at`: Thời điểm tạo và cập nhật gần nhất.
- `web_url`: Đường dẫn trực tiếp đến issue trên giao diện web GitLab.

## 5. Thêm ghi chú hoặc bình luận vào Issue

```bash
# Thêm ghi chú mới vào issue
glab issue note <issue-id> -m "Nội dung ghi chú"
```
