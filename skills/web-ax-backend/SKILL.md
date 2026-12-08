---
name: web-ax-backend
description: |
  Agent Experience (AX) rules for the parts modern-web-guidance does not cover: backend APIs and MCP servers that AI agents call, structured errors and idempotency, schema.org/JSON-LD for services, bookings and courses, and UX patterns for user-facing AI features (human-in-the-loop, citations, progressive autonomy).
  Use when designing or changing an API endpoint, OpenAPI spec or MCP tool for a user flow (booking, cancel, enroll, pay, search availability), adding JSON-LD/structured data, or building an AI assistant/tutor/chat feature in a web app (LMS, Booking Apps).
  For HTML/CSS/client JS, forms, accessibility and WebMCP use modern-web-guidance instead; use both when a task spans UI and API.
metadata:
  author: MausBot for PO Hà Bờm
  version: "1.0.0"
  created: "2026-12-08"
  sources: "Google web.dev agent-friendly sites, Microsoft AX, WorkOS, Stripe agentic commerce, Vercel agent readability, NN/g, schema.org, RFC 9457, MCP spec"
---

# Web AX — backend, dữ liệu có cấu trúc, UX cho AI

Web có hai loại người dùng: người thật và AI agent làm thay người dùng. Skill `modern-web-guidance` lo phần giao diện (HTML ngữ nghĩa, accessibility, form, WebMCP). Skill này lo phần còn lại: agent **gọi được** thao tác qua API/MCP, **hiểu đúng** dữ liệu, và người dùng **tin được** tính năng AI.

## Khi nào đọc file nào

| Việc đang làm | Đọc |
|---|---|
| Thêm/sửa endpoint, OpenAPI, mã lỗi, MCP server/tool | `references/api-and-mcp.md` |
| Thêm JSON-LD, schema.org, sitemap, llms.txt | `references/structured-data.md` |
| Làm trợ lý AI, gia sư AI, chat, gợi ý do AI sinh | `references/ai-ux-patterns.md` |
| Rà toàn bộ một luồng (đặt lịch, đăng ký khoá học) | Cả ba file + checklist cuối file này |

Task chạm cả UI lẫn API: dùng `modern-web-guidance` cho phần UI trước, rồi skill này cho phần API.

## Quy tắc cốt lõi (luôn áp dụng)

1. **API ngang UI.** Mọi thao tác người dùng làm được trên UI ở luồng chính thì API cũng làm được, cùng quy tắc nghiệp vụ. Không để logic chỉ nằm ở frontend.
2. **Mỗi thao tác một endpoint/tool rõ nghĩa.** `search_slots`, `create_booking`, `cancel_booking` — không gộp thành một endpoint "action" đa năng.
3. **Lỗi có cấu trúc.** Trả `application/problem+json` (RFC 9457) với `type`/`code` máy đọc được và gợi ý bước tiếp theo. Agent không phải đọc câu chữ để hiểu lỗi.
4. **Gọi lại không gây trùng.** Thao tác tạo/thanh toán nhận header `Idempotency-Key`; gọi lại cùng key trả lại kết quả cũ.
5. **Xung đột trả đúng mã.** Slot đã có người lấy, lớp đầy → `409` + mã lỗi riêng + gợi ý (slot gần nhất còn trống).
6. **Việc không thể hoàn tác cần xác nhận.** Trừ tiền, huỷ lịch, xoá dữ liệu: tách bước giữ chỗ/xem trước và bước xác nhận; người dùng duyệt trước khi chốt.
7. **Dữ liệu một nguồn.** Giá, giờ mở cửa, chính sách huỷ, học phí lấy từ một nguồn cho HTML, JSON-LD, API và MCP. Dữ liệu lệch là hỏng giao dịch.
8. **Nội dung thật nằm trong HTML render sẵn.** `llms.txt`/Markdown chỉ là bản đồ dẫn đường, không thay được trang gốc.
9. **AI hiển thị cho người dùng phải có nguồn, có nút sửa/huỷ, và nói rõ là AI.**

## Checklist trước khi xong một luồng

Booking:
- [ ] Có API/tool: tìm slot trống, giữ chỗ, xác nhận, đổi lịch, huỷ, xem lịch của tôi
- [ ] Slot trả kèm `start`/`end` ISO 8601 có offset, `timezone` IANA, `price`, `currency`, `cancellation_policy`
- [ ] Giữ chỗ có `expires_at`; xác nhận nhận `Idempotency-Key`
- [ ] `409 slot_unavailable` kèm `alternatives`
- [ ] JSON-LD cho cơ sở/dịch vụ (giờ mở cửa, giá) khớp dữ liệu API
- [ ] Huỷ/trừ tiền bắt buộc bước xác nhận của người dùng

LMS:
- [ ] Có API/tool: tra khoá học, xem lịch khai giảng, đăng ký, xem tiến độ, lấy lịch học
- [ ] `409 course_full` / `422 prerequisite_missing` có mã riêng
- [ ] JSON-LD `Course` + `CourseInstance` (hình thức học, lịch, học phí)
- [ ] Nội dung/điểm do AI sinh có bước giáo viên duyệt; câu trả lời gia sư AI có trích nguồn bài học

Chung:
- [ ] OpenAPI spec cập nhật, mỗi operation có `operationId`, `summary`, ví dụ và các mã lỗi
- [ ] Mô tả tool/endpoint nói rõ *khi nào dùng*, không chép lại danh sách trường
- [ ] Có rate limit trả `429` + `Retry-After`
