# Phát triển & Vận hành `intec-kit`

Tài liệu hướng dẫn quy trình build, kiểm thử, CI/CD, phát hành và vận hành cục bộ cho maintainer dựa trên cấu hình thực thi hiện hành.

> **Chủ sở hữu cấu hình:** Mọi script build/test nằm tại [package.json](../package.json) và [web/package.json](../web/package.json); quy trình CI/CD nằm tại [.github/workflows/ci.yml](../.github/workflows/ci.yml) và [.github/workflows/release.yml](../.github/workflows/release.yml).

---

## 1. Yêu cầu môi trường & Quy trình Build

- **Runtime yêu cầu:** `node >= 20` (CI kiểm tra trên Node 20 và 22), đi kèm `npm`. Để chạy luồng điều phối đầy đủ cần `orca-ide` và `pi` trên máy (xem [README.md](../README.md)).
- **Cài đặt dependency cho phát triển:**

```bash
npm install
npm --prefix web install
```

- **Pipeline build (`npm run build`):**
  1. Biên dịch core CLI & dashboard server (`tsconfig.json` → `dist/`).
  2. Biên dịch các pi extensions (`tsconfig.extensions.json`).
  3. Biên dịch bridge `mausbot-orca` (`npm run build:bridge` → `packages/mausbot-orca/dist/`).
  4. Build giao diện web PWA (`npm run build:web` → `dist/web/`).
  5. Kiểm tra đầu ra (`npm run build:verify`): xác nhận đủ artifact (`dist/cli.js`, `dist/dashboard/server.js`, `dist/web/index.html`, `sw.js`, `manifest.webmanifest`, icons) và không còn token `__INTEC_SW_VERSION__` chưa thay thế trong `dist/web/sw.js`.

---

## 2. Kiểm thử & Eval

### 2.1 Unit & Integration Test (`npm test`)
- Chạy `npm test` sẽ tự động kích hoạt `pretest` (`npm run build`) rồi chạy `vitest run` trên bộ test trong [tests/](../tests/) và [packages/mausbot-orca/tests/](../packages/mausbot-orca/tests/).
- **Cô lập trạng thái máy thật:** Các test CLI và dashboard dùng thư mục tạm thay cho `$HOME` (qua cờ `--home <dir>` hoặc biến môi trường) để không đụng `~/.config/intec/` của máy phát triển.
- **Điểm kiểm chứng quan trọng:**
  - Snapshot render OS service unit (Linux/macOS/Windows) tại [tests/__snapshots__/web-service.test.ts.snap](../tests/__snapshots__/web-service.test.ts.snap).
  - Test đồng nhất AX Parity giữa API Markdown và logic lọc giao diện web tại [tests/web-ax-parity.test.ts](../tests/web-ax-parity.test.ts).
  - Test vòng đời agent, RAM capacity, auth, SSE, runner và extensions tại [tests/](../tests/).

### 2.2 Live Web Eval
- Kiểm thử end-to-end với dashboard đang chạy thực hiện qua `npm run eval:live` ([evals/intec-web/live.mjs](../evals/intec-web/live.mjs), tài liệu tại [evals/intec-web/README.md](../evals/intec-web/README.md)).

### 2.3 Kiểm soát phiên bản & Khoảng trống công cụ hiện tại
- **Kiểm tra đồng bộ phiên bản:** `npm run version:check` ([scripts/kit-version.mjs](../scripts/kit-version.mjs)) bảo đảm `version` trong [package.json](../package.json) khớp với [kit.manifest.json](../kit.manifest.json). Khi nâng version, `npm run version` tự đồng bộ lại manifest và stage file.
- **Lint nội bộ:** Hiện tại [package.json](../package.json) **chưa** có script lint/formatter (như ESLint); hạng mục bổ sung linter cho chính repo `intec-kit` đã được ghi nhận riêng ngoài scope preview hiện tại (xem [docs/specs/README.md](specs/README.md)).

---

## 3. CI/CD & Phát hành

### 3.1 Continuous Integration ([.github/workflows/ci.yml](../.github/workflows/ci.yml))
Kích hoạt trên push vào `main`, `dev` và mọi Pull Request:
- **Job `build` (Node 20 & 22):** `npm ci` + `npm --prefix web ci` → `npm run version:check` → `npm run build` → `npm test` → smoke test CLI (`help`, `list`, `project list`) → `npm pack` và cài thử gói đóng gói ra một prefix ngoài checkout để xác nhận gói hoạt động độc lập.
- **Job `web-background` (Ubuntu, macOS, Windows):** Render file service (`web service install --dry-run`), chạy `web passwd --password-stdin`, `web start`, `web status`, probe `/healthz`, đọc `web logs` và `web stop` để bảo đảm vòng đời daemon/service hoạt động trên cả 3 hệ điều hành.

### 3.2 Phát hành ([.github/workflows/release.yml](../.github/workflows/release.yml))
Kích hoạt khi đẩy git tag dạng `v*.*.*`:
- Xác nhận tag khớp với version trong `package.json` và `kit.manifest.json` (`scripts/kit-version.mjs check`).
- Chạy `npm run build` và `npm test`, đóng gói `npm pack`.
- Publish `@fms-software-team/intec-kit` lên **GitHub Packages** (`https://npm.pkg.github.com`; dùng tag `next` nếu là prerelease có dấu `-`) và tạo GitHub Release đính kèm file `.tgz`.

---

## 4. Vận hành cục bộ (Operations Pointers)

Chi tiết lệnh người dùng xem tại [README.md](../README.md). Tóm tắt các vị trí dữ liệu và ranh giới vận hành trên máy host:

| Thành phần | Vị trí trên máy (`$HOME`) | Ghi chú vận hành & quyền truy cập |
|---|---|---|
| Cấu hình & hàng đợi | `~/.config/intec/` (`projects.yaml`, `todos.yaml`, `config.json`, `capacity-stats.jsonl`) | Per-machine; `capacity-stats.jsonl` lưu quyền `0600`. |
| Trạng thái chạy & xác thực web | `~/.local/state/intec/` (`runs/*.json`, thông tin auth/control key, PID, `web.log`) | File nhạy cảm (hash mật khẩu, control key shutdown, file tài khoản test) giữ quyền `0600`. |
| Lock đồng thời | File lock theo từng tiến trình/hàng đợi (quản lý bởi [src/flock.ts](../src/flock.ts)) | Chỉ xóa thủ công khi chắc chắn tiến trình giữ lock không còn tồn tại (khi `stealIfDead` không áp dụng). |
| Service `intec web` | `systemd --user` (`intec-web.service`), `launchd` (`io.intec.web`), Windows Task (`intec web`) | Quản lý qua `intec web service install\|uninstall\|status` và `intec web start\|stop\|restart\|logs`. |
| Service `mausbot-orca` | `systemd --user` (`mausbot-orca.service`), config `~/.config/mausbot-orca/config.json` | Cài đặt qua `npm run setup:bridge` ([scripts/install-mausbot-orca.sh](../scripts/install-mausbot-orca.sh)). |
