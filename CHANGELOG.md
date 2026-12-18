# Changelog

All notable changes to `intec-kit` are documented in this file.

## Unreleased

## 0.13.0

### Added
- **Cổng CI cho todo:** `intec todo pr <id> --url <PR/MR>` gắn PR/MR GitHub/GitLab và `intec todo ci <id> [--json]` đọc kết luận (pending/green/red/none, sha, failed jobs). `todo run` poll CI sau khi nhả lock, gửi fix task cho worker khi đỏ (tối đa 4 vòng), báo `code-done`/`ci-red`/`ci-blocked`/`ci-none` về notify thread. `approve`/`close` chỉ qua khi CI xanh (dự án tắt bằng `ci: { required: false }`), `todo wait` tính done + CI gate.
- **Skill worker `intec-vibe`:** thực thi brief đã chốt trong worktree có sẵn bằng worker code/test song song và review ngữ cảnh mới; kèm `evals/intec-vibe` và đăng ký trong `kit.manifest.json`.

### Changed
- Preview pilot ghi thêm số đo slice/build trong `preview-stats` và cập nhật `docs/previews.md`.
- Dọn thông tin nội bộ khỏi tài liệu và skill công khai; xoá tài liệu Coolify đã superseded và `references/vif.md`.

### Fixed
- `GET /api/*` lạ trả JSON 404 thay vì HTML.

## 0.12.0

### Breaking
- **Bỏ review hai phiên:** gỡ `intec todo review`, các cờ `--review*` (giờ bị từ chối), tham số MCP `review`, `defaults.review` qua `/api/settings` (400) và notify `review-agreed`/`review-blocked`. Worker tự review bằng skill rồi mở PR. Dữ liệu review cũ được chuyển đổi khi đọc; trước khi cài nên `intec todo queue pause` và chờ các review đang chạy xong. **Sao lưu `~/.config/intec/todos.yaml` và `~/.config/intec/projects.yaml` trước khi nâng cấp:** lần ghi đầu tiên của bản mới bỏ hẳn khối review cũ, nên hạ cấp về bản trước sẽ mất dữ liệu đã chuyển đổi (chỉ khôi phục được từ bản sao lưu).
- Snapshot `/api/state`, `?view=todos` và `/?format=json` lên `schemaVersion: "2"` và không còn field `review`. `GET /api/todos/:id` / `todo show --json` giữ `schemaVersion: "1"` nên vẫn trả `counters.review` (deprecated, luôn 0).
- `intec todo add` từ chối cờ lạ (vd `--skill ak-vibe --beta` thiếu ngoặc kép).

### Added
- **Chọn skill cho worker:** `todo add --skill`, MCP `skill`, `runner.skill` trong `projects.yaml`, `defaults.skill` (mặc định `ak-vibe --beta`), `GET /api/skills` lấy catalogue từ pi. Prompt dùng `/skill:<tên>` (dạng `/ak-cook` không nạp skill trong pi).
- **Cấu hình runner theo dự án trên Web + CLI:** `intec project set <name> [--agent] [--model] [--effort] [--skill "<tên> [--đối-số]"] [--unset model,skill] [--dry-run]`, `POST /api/projects/config` và dialog **Cấu hình runner** trên trang Dự án (combobox skill đọc `GET /api/skills?project=<name>`) cùng ghi `runner:` trong `projects.yaml`, giữ comment và các khoá khác. Không cấu hình được `review:` (cờ `--review-*`, `--unset review.*` và field `review` của API bị từ chối).

### Changed
- **Preview system (`IK-25a`):** replaced Coolify provider with local Docker preview (`git archive <head-sha>` builds via `docker buildx`, Caddy HTTPS reverse proxy with shared `0600` basic auth, `intec-preview.slice` 4-tier capacity model, 13-state lifecycle projection + `preview-journal.jsonl`, target-repo pre-build lint gate, `` ```yaml verify `` contract + `verdict.md` evidence enforcement, `schemaVersion: "1"` HTTP API, CLI `intec preview plan|rotate-auth`, `intec todo show <id> --json`, and `ik-preview-onboarding` skill).

## 0.10.3

- Phase 0 modularization (`src/todos/`, `src/dashboard/`), Biome lint gate, and removal of legacy bot runner helpers (#40).
