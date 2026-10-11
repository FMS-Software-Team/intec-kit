# Sticky Rules

- Mọi thay đổi `tasks.status` phải đi qua `transitionTask()` (`src/state.ts`); không UPDATE trực tiếp.
- Không sửa migration `.sql` đã apply; chỉ tạo file mới.
- Không đổi host DB port `55433` (5432/55432/15432 đã bị project khác chiếm).
- Trong stack compose, `advise`/`review`/`run` phải chạy `docker compose exec app ...` — không `docker compose run` (activeRunIds là in-process).
- Comments/docs viết tiếng Việt có dấu.
- Không commit `TASKDECK_JWT_SECRET`, `TYPESAFE_API_KEY`, password vào repo.
- File local trong `.env`, `.env.selfhost` thuộc máy dev — không sửa/xóa nếu không được yêu cầu.
