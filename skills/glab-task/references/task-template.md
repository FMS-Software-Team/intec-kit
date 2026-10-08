# Template Tài Liệu Task — docs/tasks/

Tài liệu này là mẫu chuẩn hóa cho file task sinh ra từ GitLab issue, lưu tại thư mục `docs/tasks/<tên-file>.md`.

---

# [Mã STT / Issue ID] Tiêu Đề Task

> Ngày tạo: YYYY-MM-DD | Cập nhật lần cuối: YYYY-MM-DD
> Nguồn: GitLab Issue #<IID> (<Link GitLab Issue>)
> Trạng thái trên GitLab: <opened / closed / locked>

## 1. Thông Tin Chung

| Thuộc tính | Giá trị |
|---|---|
| Issue IID | #<IID> |
| Mã tính năng (STT) | <STT XX / Chưa gán> |
| Tác nhân chính (Actors) | <Quản trị viên / Người dùng / Hệ thống> |
| Phân loại BMT | <B (Bắt buộc) / N (Nâng cao) / Chưa phân loại> |
| Độ phức tạp | <Thấp / Trung bình / Cao> |
| Phân hệ phụ trách | <IAM.Service / DMS / Notification / ...> |
| Người tạo (Author) | @<username> |
| Người thực hiện (Assignees) | @<username> |
| Nhãn (Labels) | `<label-1>`, `<label-2>` |
| Milestone / Sprint | <Tên Milestone hoặc Không có> |

## 2. Tổng Quan Nghiệp Vụ

<Mô tả mục tiêu của tính năng, lý do cần triển khai, và giá trị mang lại cho người dùng hoặc hệ thống. Nêu rõ bối cảnh nghiệp vụ dựa trên nội dung issue gốc.>

### Các giao dịch nghiệp vụ (Business Transactions)
1. <Giao dịch 1: Tác nhân thực hiện hành động gì trên giao diện hoặc API>
2. <Giao dịch 2: Hệ thống tiếp nhận, xác thực và xử lý dữ liệu ra sao>
3. <Giao dịch 3: Kết quả phản hồi hoặc thay đổi trạng thái trong hệ thống>
4. <Giao dịch 4: Ghi nhận vết kiểm toán (audit log) hoặc sự kiện liên quan>

## 3. Hiện Trạng Codebase & Phân Tích Lỗ Hổng (Gap Analysis)

### 3.1 Những thành phần đã có sẵn
- **Kiến trúc / Domain:** <Các Entity, Value Object, Repository hoặc Domain Service liên quan đã có>
- **API / Endpoints:** <Các Endpoint hoặc Middleware hiện hữu có thể tái sử dụng hoặc mở rộng>
- **Bảo mật & Tiện ích:** <Cơ chế xác thực, hashing, validation hoặc tiện ích nền tảng đã sẵn sàng>

### 3.2 Những thành phần còn thiếu cần xây dựng mới
- **Data Model & Persistence:** <Các bảng mới, trường bổ sung trong cơ sở dữ liệu, yêu cầu Migration>
- **Feature Slices:** <Các Endpoint mới theo Vertical Slice Architecture: Request, Response, Validator, Endpoint handler>
- **Business Logic & Services:** <Logic xử lý nghiệp vụ cụ thể, service xử lý quy tắc nghiệp vụ>
- **Audit & Integration:** <Sự kiện kiểm toán cần phát sinh, tích hợp thông báo hoặc webhook nếu có>

## 4. Thiết Kế Kỹ Thuật Dự Kiến

### 4.1 Mô hình dữ liệu (Entities / Tables)
- **Entity mới / chỉnh sửa:**
  - `<Tên Entity>`: `<Mô tả các trường chính và ràng buộc>`
- **Migration:**
  - `<Mô tả tên file migration hoặc các thay đổi schema>`

### 4.2 Đặc tả API (Endpoints)
| Phương thức | Đường dẫn (Route) | Mục đích | Quyền hạn (Permissions) |
|---|---|---|---|
| GET | `/v1/...` | <Lấy thông tin> | `<Permission>` |
| POST / PUT | `/v1/...` | <Tạo mới hoặc Cập nhật> | `<Permission>` |

### 4.3 Ràng buộc kỹ thuật & Kiến trúc
- Tuân thủ quy ước kiến trúc của dự án (ví dụ: Vertical Slice Architecture, FastEndpoints, Result<T> envelope).
- Xác thực dữ liệu đầu vào thông qua FluentValidation trước khi vào handler.
- Xử lý bất đồng bộ (`async`/`await`), truy vấn tối ưu, parameterized queries.

## 5. Phân Rã Công Việc Kỹ Thuật (Implementation Checklist)

- [ ] **Task 1: Cơ sở dữ liệu & Entity**
  - [ ] Khai báo Entity và cấu hình quan hệ trong DbContext.
  - [ ] Tạo Migration mới cho cơ sở dữ liệu.
- [ ] **Task 2: Xây dựng Feature Slices / API**
  - [ ] Xây dựng Endpoint đọc dữ liệu (Query Slice: Request, Response, Endpoint).
  - [ ] Xây dựng Endpoint ghi dữ liệu (Command Slice: Request, Response, Validator, Endpoint).
- [ ] **Task 3: Xử lý nghiệp vụ & Bảo mật**
  - [ ] Cài đặt các quy tắc kiểm tra ràng buộc nghiệp vụ.
  - [ ] Tích hợp ghi nhận nhật ký kiểm toán (Audit Logging).
- [ ] **Task 4: Kiểm thử & Xác minh**
  - [ ] Viết Unit Tests cho Validator và Logic nghiệp vụ.
  - [ ] Viết Integration Tests kiểm tra API luồng thành công và luồng lỗi.

## 6. Tiêu Chí Nghiệm Thu (Acceptance Criteria)

- [ ] <Tiêu chí 1: Người dùng có thể thực hiện thành công thao tác A với dữ liệu hợp lệ>
- [ ] <Tiêu chí 2: Hệ thống từ chối và thông báo lỗi rõ ràng khi dữ liệu không hợp lệ>
- [ ] <Tiêu chí 3: Dữ liệu được lưu trữ chính xác vào cơ sở dữ liệu>
- [ ] <Tiêu chí 4: Mọi thay đổi cấu hình hoặc dữ liệu nhạy cảm được ghi nhận vào Audit Log>
- [ ] <Tiêu chí 5: Toàn bộ kiểm thử tự động (Unit & Integration Tests) vượt qua thành công>

## 7. Rủi Ro, Phụ Thuộc & Câu Hỏi Mở

### 7.1 Phụ thuộc (Dependencies)
- **Phụ thuộc nội bộ:** <Các task hoặc module khác cần hoàn thành trước>
- **Phụ thuộc bên ngoài:** <Hệ thống tích hợp, thư viện, dịch vụ hạ tầng>

### 7.2 Rủi ro kỹ thuật
- <Rủi ro 1: Rủi ro về hiệu năng hoặc tải khi khối lượng dữ liệu lớn>
- <Rủi ro 2: Khả năng xung đột dữ liệu hoặc tính tương thích ngược với phiên bản cũ>

### 7.3 Câu hỏi mở cần làm rõ
1. <Câu hỏi 1: Điểm nghiệp vụ chưa rõ ràng trong issue gốc cần xác nhận lại với Product Owner>
2. <Câu hỏi 2: Quyết định kỹ thuật cần thống nhất thêm với nhóm phát triển>
