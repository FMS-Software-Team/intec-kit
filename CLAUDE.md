# CLAUDE.md — intec-kit

Quy tắc làm việc cho agent trong repo này. Tổng quan, lệnh `intec` và cờ CLI nằm ở
[README.md](README.md); mục lục tài liệu ở [docs/README.md](docs/README.md). File này chỉ ghi
những gì đọc code không tự suy ra được.

## Lệnh

- Cài dependency: `npm install && npm --prefix web install` (web có `package.json` riêng; thiếu
  bước thứ hai thì `npm run build` hỏng ở `build:web`).
- Build: `npm run build` (tsc core + extensions, build web vào `dist/web/`, rồi `build:verify`).
- Lint: `npm run lint` (Biome, chỉ lint, formatter tắt — đừng chạy format hàng loạt).
- Test cả bộ: `npm test` — `pretest` build lại toàn bộ kể cả web nên chậm.
- Test một file: `npx vitest run tests/<tên>.test.ts` — test import thẳng từ `src/`, không cần build.
- Kiểm tra version: `npm run version:check`.
- Chạy CLI từ checkout: `node dist/cli.js <lệnh>` (cần build trước).

## Definition of done

Trước khi báo xong, chạy đúng các cổng mà CI chạy ([.github/workflows/ci.yml](.github/workflows/ci.yml)):
`npm run version:check`, `npm run lint`, `npm run build`, `npm test`. Khi sửa một vùng, chạy test
file liên quan trước rồi mới chạy cả bộ. Không xoá, skip hay nới assertion để test xanh.

## Không được làm

- Không đụng trạng thái thật của máy: `~/.config/intec/` (`projects.yaml`, `todos.yaml`, …) và
  `~/.local/state/intec/`. Test và thử lệnh dùng `--home <thư mục tạm>`.
- Không sửa tay `version` trong `kit.manifest.json`. Nâng version bằng `npm version …` (hook
  `scripts/kit-version.mjs sync` đồng bộ manifest); ba file `package.json`, `package-lock.json`,
  `kit.manifest.json` phải khớp, CI và release đều chặn khi lệch.
- Skill/agent/rule mới phải được đăng ký trong `kit.manifest.json` (dùng `intec new <name>`),
  nếu không `intec install` sẽ không phân phối nó.
- `intec web` mặc định cổng 4317 và cố ý không tự đổi cổng. Khi cổng bận, tìm và dừng tiến trình
  cũ do mình khởi động (`ss -ltnp | grep 4317`), không mở thêm một server ở cổng khác.
- Không commit `plans/`, `dist/`, `build/` hay file sinh ra trong phiên làm việc.

## Git và phát hành

- Làm trên nhánh `feat/…` / `fix/…` tách từ `dev`, mở PR vào `dev` (squash merge).
- Commit theo Conventional Commits có scope theo vùng: `feat(todo)`, `fix(web)`, `feat(preview)`,
  `refactor(cli)`, `chore(release)`. Nội dung có thể viết tiếng Việt.
- Phát hành: PR `dev` → `main` được squash merge, rồi đẩy tag `vX.Y.Z` trên `main` để
  [release.yml](.github/workflows/release.yml) publish lên GitHub Packages. Vì squash, PR
  `dev` → `main` lần sau sẽ báo conflict dù nội dung khớp: kiểm tra
  `git diff origin/main <commit release cuối của dev>` rỗng, rồi `git merge -s ours origin/main`
  trên `dev` và push thường (không force).

## Tài liệu

- Viết tài liệu bằng tiếng Việt. Code sở hữu WHAT/HOW, `docs/` chỉ giữ WHY/WHERE và trỏ về file
  thực thi thay vì chép lại lệnh hay danh sách.
- Đổi lệnh hoặc cờ CLI thì cập nhật bảng trong [README.md](README.md); đổi UI web thì theo
  [DESIGN.md](DESIGN.md).
- Các file ở mục "Tài liệu tham khảo & lịch sử" trong `docs/README.md` không phản ánh hành vi
  hiện tại; đừng dùng chúng làm căn cứ.
