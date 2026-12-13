# API và MCP cho agent

Nguồn: WorkOS (AX), Stripe agentic commerce, RFC 9457, IETF draft Idempotency-Key, MCP spec (tool annotations).

## 1. API ngang UI (lỗi AX phổ biến nhất)

- Liệt kê thao tác của luồng chính trên UI → mỗi thao tác phải có endpoint tương ứng.
- Validate nghiệp vụ ở backend (giờ mở cửa, sức chứa, điều kiện tiên quyết), không chỉ ở form.
- Không chặn client đã xác thực bằng CAPTCHA; chống lạm dụng bằng auth + rate limit.

## 2. Thiết kế endpoint

- Danh từ rõ, động từ HTTP đúng: `GET /slots?service_id=&from=&to=`, `POST /bookings`, `POST /bookings/{id}/cancel`.
- Thời gian: ISO 8601 có offset (`2026-12-08T09:00:00+07:00`) + trường `timezone` IANA (`Asia/Ho_Chi_Minh`).
- Tiền: số nguyên đơn vị nhỏ nhất hoặc chuỗi thập phân + `currency` ISO 4217 (`VND`). Không trả "500.000đ" dạng chữ.
- Enum có giá trị cố định, ghi trong OpenAPI (`status: held | confirmed | cancelled | completed`).
- Danh sách có phân trang cursor (`next_cursor`), có lọc theo trường agent cần.
- Phản hồi trả đủ để bước sau không phải đoán: booking trả `id`, `status`, `expires_at`, `cancel_until`, `links`.

## 3. Lỗi có cấu trúc (RFC 9457)

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json

{
  "type": "https://api.example.vn/errors/slot_unavailable",
  "title": "Slot đã có người đặt",
  "status": 409,
  "code": "slot_unavailable",
  "detail": "Slot 09:00 ngày 08/12 vừa được giữ bởi khách khác.",
  "alternatives": [
    {"slot_id": "s_123", "start": "2026-12-08T09:30:00+07:00"}
  ],
  "retryable": false
}
```

| Tình huống | Mã HTTP | `code` gợi ý |
|---|---|---|
| Slot đã bị lấy | 409 | `slot_unavailable` |
| Giữ chỗ hết hạn | 409 | `hold_expired` |
| Lớp đầy | 409 | `course_full` |
| Thiếu điều kiện tiên quyết | 422 | `prerequisite_missing` |
| Ngoài hạn huỷ | 422 | `cancellation_window_closed` |
| Dữ liệu sai định dạng | 400 | `invalid_request` + `errors[]` theo trường |
| Thiếu quyền/phạm vi token | 403 | `insufficient_scope` |
| Quá giới hạn | 429 | `rate_limited` + header `Retry-After` |

`code` là hợp đồng — không đổi tên sau khi phát hành. `title`/`detail` cho người đọc, có thể tiếng Việt.

## 4. Idempotency

- `POST` tạo booking, đăng ký, thanh toán nhận header `Idempotency-Key` (UUID do client sinh).
- Lưu key + hash body + response tối thiểu 24 giờ. Cùng key cùng body → trả lại response cũ. Cùng key khác body → `422 idempotency_key_reused`.
- Huỷ đã huỷ rồi → trả trạng thái hiện tại (`200`), không lỗi.

## 5. Luồng hai bước cho thao tác không hoàn tác được

```
POST /bookings/holds        → {hold_id, expires_at, price, cancellation_policy}
POST /bookings/holds/{id}/confirm  (Idempotency-Key, payment_token) → booking
```

- Bước giữ chỗ cho người dùng/agent xem giá và điều khoản trước khi chốt.
- Thanh toán: nhận token thanh toán giới hạn phạm vi (số tiền tối đa, merchant, thời hạn) thay vì thông tin thẻ — mô hình Stripe shared payment token.

## 6. Auth cho agent

- OAuth 2 với scope hẹp theo thao tác (`bookings:read`, `bookings:write`, `payments:charge`).
- Ghi nhận nguồn gọi (header hoặc client_id riêng cho agent) để đo lường và giới hạn riêng.
- Token agent không có quyền quản trị.

## 7. OpenAPI

- Mỗi operation: `operationId` dạng động từ (`createBooking`), `summary` một dòng, `description` nói *khi nào dùng*, ví dụ request/response, liệt kê mọi mã lỗi.
- Spec là nguồn sinh MCP tool và SDK — giữ nó cập nhật cùng code (kiểm trong CI nếu được).

## 8. MCP server (khi mở cho agent ngoài)

Bắt đầu nhỏ: 3–5 tool cho luồng chính.

| Tool | Annotation |
|---|---|
| `search_available_slots` | `readOnlyHint: true` |
| `hold_slot` | `idempotentHint: false` |
| `confirm_booking` | `destructiveHint: false`, yêu cầu xác nhận người dùng |
| `cancel_booking` | `destructiveHint: true`, `idempotentHint: true` |
| `list_my_bookings` | `readOnlyHint: true` |

Quy tắc mô tả tool (một nghiên cứu 2026 thấy 97,1% mô tả tool có lỗi chất lượng):
- Câu đầu: tool làm gì. Câu sau: khi nào dùng, khi nào không (dùng tool nào thay).
- Không liệt kê lại trường — `inputSchema` đã có. Dùng `enum`, `format: date-time`, `minimum` trong schema.
- Mô tả tham số giải thích ý nghĩa + ví dụ, không chép giới hạn.
- Kết quả trả structured content (JSON) + một dòng tóm tắt cho người.
- Lỗi trả `isError: true` với `code` và hướng xử lý ("gọi search_available_slots để lấy slot khác").
- Tool gọi lại chính API công khai, không có đường tắt riêng bỏ qua validate.
