# intec-kit

CLI đồng bộ bộ kit (skills / agents / rules) từ repo này vào các agent harness:
**pi, omp, codex, claude code** — theo cơ chế copy + `.intec-lock.json` hash tracking.

## Cài đặt

```bash
npm install        # dev deps
npm run build      # -> dist/cli.js
npm link           # (tuỳ chọn) đưa `intec` vào PATH
# hoặc chạy trực tiếp:
node dist/cli.js <command>
```

## Workflow member mới

```bash
git clone <repo> intec-kit && cd intec-kit
npm install && npm run build
node dist/cli.js init       # detect agent nào có trên máy, sinh intec.config.json
node dist/cli.js install    # apply toàn bộ kit vào các agent detect được
```

## Commands

| lệnh | tác dụng |
|---|---|
| `intec init` | detect 4 harness (`~/.pi/agent`, `~/.omp/agent`, `~/.codex`, `~/.claude`), ghi `intec.config.json` |
| `intec list` | liệt kê resource trong `kit.manifest.json` |
| `intec status` | bảng trạng thái per-agent: `applied` / `outdated` / `missing` / `local-modified` / `extra` |
| `intec install` | copy kit vào từng agent + ghi `.intec-lock.json` vào harness root |
| `intec update` | `git pull --ff-only` repo kit rồi install (fail sớm nếu repo dirty) |
| `intec remove <name>` | gỡ khỏi manifest + xoá bản cài trên **mọi** agent detect được (chỉ khi hash khớp lockfile); match theo `installAs`/basename hoặc `path` — một `installAs` dùng chung nhiều variant (khác `targets`) gỡ hết các entry khớp; `--delete-source` xoá luôn thư mục trong kit |
| `intec new <name>` | scaffold skill mới (SKILL.md + frontmatter) và đăng ký vào manifest |
| `intec project list\|add\|remove\|resolve` | quản lý registry dự án per-máy `~/.config/intec/projects.yaml` (chạy được từ mọi thư mục); `resolve <a,b> --json` trả `cwd` tuyệt đối + Orca repo id cho skill `advise-dispatch` |

## Flags

`--agent pi,omp,codex,claude` (install/status/update/new — `remove` **từ chối** `--agent` vì nó sửa manifest global) · `--skill a,b` · `--dry-run` · `--force` (ghi đè local-modified) · `--no-pull` (update) · `--type skill|agent|rule` (new) · `--home <dir>` (scope sang home khác, dùng cho test) · `--delete-source` (remove) · `--cwd <path>` / `--role <role>` (project add) · `--json` (project list/resolve)

## Manifest

```json
{
  "name": "intec-kit",
  "version": "0.1.0",
  "resources": [
    { "type": "skill", "path": "skills/vt-git",
      "targets": ["pi", "omp", "codex", "claude"],
      "installAs": "vt-git" }
  ]
}
```

- `targets` vắng mặt = apply cho mọi agent.
- `installAs` đổi tên thư mục đích (dùng khi agent cần tên khác source).
- Resource `agent`/`rule` hiện chỉ map được vào harness có thư mục tương ứng (pi, omp; claude chỉ `agents/`); codex hiện chỉ hỗ trợ `skill` (sub-agent codex đăng ký qua TOML config, không phải file drop). Resource `extension` chỉ map vào pi/omp (`extensions/`); với codex/claude nó bị skip "unsupported", không phải lỗi.

## Semantics quan trọng

- **Copy, không symlink.** Lockfile `.intec-lock.json` ở mỗi harness root ghi hash từng resource đã cài.
- `status`/`install` so 3 hash: kit source ↔ lockfile ↔ disk. `local-modified` (disk ≠ cả hai) được **giữ nguyên**, chỉ `--force` mới ghi đè — và bảo vệ này bền qua nhiều lần install.
- Resource biến mất khỏi manifest nhưng còn trong lockfile → prune khỏi agent ở lần apply kế (trừ khi local-modified → kept + warn; `--force` prune luôn bản đã sửa).
- Agent không cài trên máy → skip êm, không lỗi.
- `remove` luôn ghi manifest global trước rồi mới prune trên từng agent; không có chế độ gỡ một-agent (đó là lý do `--agent` bị từ chối).

## CI và phát hành

- `.github/workflows/ci.yml` chạy khi push `dev`/`main` và mỗi PR, trên Node 20 và 22. Workflow kiểm version đồng nhất, build, test, smoke test `intec help|list|project list` rồi `npm pack --dry-run`.
- `.github/workflows/release.yml` chạy khi push tag `vX.Y.Z`. Tag phải khớp version trong `package.json`, `package-lock.json` và `kit.manifest.json`; sau đó build, test, `npm pack` và tạo GitHub Release kèm file `intec-kit-X.Y.Z.tgz` cùng release note sinh từ commit. Tag có `-` (vd `v0.4.0-rc.1`) thành prerelease.

Bump version trên `dev` (tree phải sạch):

```bash
npm version minor          # hoặc patch | major | prerelease --preid rc
git push --follow-tags     # đẩy commit "chore(release): vX.Y.Z" + tag, kích hoạt Release
```

`npm version` tự đồng bộ `kit.manifest.json` qua `scripts/kit-version.mjs`. Kiểm tay: `npm run version:check`.

Cài CLI từ release (repo private, cần `gh auth`):

```bash
gh release download vX.Y.Z -R FMS-Software-Team/intec-kit -p 'intec-kit-*.tgz'
npm install -g ./intec-kit-X.Y.Z.tgz
```

Gói chỉ chứa CLI; các lệnh đồng bộ kit (`install`, `status`...) vẫn cần chạy trong checkout của repo.

## Override per-máy — `intec.config.json`

```json
{
  "agents": {
    "codex": { "enabled": false },
    "pi": { "dirs": { "skill": "custom-skills" } }
  }
}
```
