# UX cho tính năng AI hướng người dùng

Nguồn: NN/g (AI roles in UX, GenAI research agenda), State of UX 2026 (AI fatigue), Lazarev AI UX patterns 2026, Google web.dev.

## Trước khi thêm tính năng AI

- Gắn với một nhu cầu thật đo được (giảm thời gian đặt lịch, tăng tỉ lệ hoàn thành bài). Người dùng đang mệt mỏi với AI làm vội — không gắn chatbot vào mọi chỗ.
- Luồng không có AI vẫn phải dùng được đầy đủ. AI là lối tắt, không là cửa duy nhất.

## Mẫu thiết kế bắt buộc

1. **Nói rõ là AI.** Nhãn "Do AI gợi ý" ở nội dung AI sinh. Không giả làm người.
2. **Người duyệt trước khi chốt (human-in-the-loop).** AI soạn đơn đặt lịch / đăng ký → hiển thị bản xem trước đủ ngày giờ, giá, chính sách huỷ → người dùng bấm xác nhận. Không bao giờ tự trừ tiền hay huỷ.
3. **Trích nguồn.** Câu trả lời dựa trên dữ liệu (bài học, chính sách) kèm link tới đúng mục nguồn.
4. **Gợi ý cách hỏi (guided prompting).** Hiện 3–4 câu mẫu theo ngữ cảnh thay vì ô trống.
5. **Hiển thị agent đang làm gì.** Bước đang chạy ("Đang tìm slot trống tuần sau…"), có nút dừng.
6. **Giao dần quyền tự động.** Mặc định hỏi trước mỗi thao tác ghi; cho người dùng bật "tự làm" cho từng loại việc nhỏ sau khi quen.
7. **Dễ sửa, dễ hoàn tác.** Mọi kết quả AI sửa được bằng tay; thao tác do AI làm có lịch sử và hoàn tác trong thời hạn cho phép.
8. **Nói khi không chắc.** Không bịa slot, giá, điểm. Thiếu dữ liệu → nói thiếu và chỉ cách làm thủ công.
9. **Phản hồi nhanh.** Stream câu trả lời; hiển thị skeleton/trạng thái thay vì treo.
10. **Riêng tư.** Nói rõ dữ liệu nào gửi cho AI; không đưa dữ liệu cá nhân người khác vào ngữ cảnh.

## Booking

- Trợ lý đặt lịch bằng câu tự nhiên ("chiều thứ 6 tuần này, gần quận 1") → AI gọi đúng API công khai → hiển thị 2–3 lựa chọn → người dùng chọn và xác nhận.
- Đổi/huỷ qua AI: hiển thị phí huỷ/hạn huỷ trước khi xác nhận.

## LMS

- Gia sư AI chỉ trả lời trong phạm vi tài liệu khoá học, trích nguồn bài học; ngoài phạm vi thì nói rõ.
- Tóm tắt bài, câu hỏi ôn tập do AI sinh: giáo viên duyệt trước khi phát cho cả lớp.
- Chấm điểm/nhận xét do AI: luôn là bản nháp cho giáo viên, học viên thấy điểm sau khi giáo viên chốt.
- Gợi ý lộ trình: giải thích vì sao gợi ý (dựa trên bài nào chưa đạt).

## Generative UI

Giao diện AI sinh theo từng người: chỉ thử ở phạm vi nhỏ (một widget gợi ý), có A/B, giữ bố cục ổn định cho người và agent đọc màn hình.
