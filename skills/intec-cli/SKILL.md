---
name: intec-cli
description: "Sử dụng `intec` CLI (repo intec-kit) để đồng bộ skills/agents/rules vào 4 harness pi, omp, codex, claude qua copy + .intec-lock.json. Use when the user mentions: intec install/update/status/new/remove, apply kit, sync skill sang agent, cài kit máy mới, manifest kit. Không dùng cho: build CLI intec-kit (đó là dev repo), hay quản lý skill không qua manifest."
---

<!-- skill-standard-exempt: Vietnamese headings (Khi dùng / Done khi) carry the activation boundary and done criteria -->

# intec CLI — đồng bộ kit vào agent harnesses

`intec` (Node/TS, repo `intec-kit`, package `@fms-software-team/intec-kit` trên GitHub Packages) đọc `kit.manifest.json` và copy
resource vào thư mục của từng harness, kèm `.intec-lock.json` ghi hash. Chạy qua
`node dist/cli.js <cmd>` trong repo, hoặc `intec <cmd>` nếu đã `npm link` /
cài global. Kit được tìm theo thứ tự: checkout chứa thư mục hiện tại, rồi kit đi kèm
package (`intec list` in ra nguồn). Ở chế độ package, `new`/`remove` bị từ chối;
`intec update` tự cài bản mới nhất từ GitHub Packages rồi install.

## Khi dùng

- User muốn apply/update kit sau khi sửa skill trong repo.
- Onboard máy mới: `init` → `install`.
- Thêm/gỡ skill trong kit: `new`, `remove`, hoặc sửa `kit.manifest.json` tay.
- Kiểm tra drift: `status`.
- Không dùng cho: chỉnh sửa nội dung skill (đó là edit file trong `skills/`),
  hay cấu hình agent (settings.json, MCP) — CLI không đụng vào chúng.

## Commands

| Lệnh | Tác dụng | Ghi chú |
|---|---|---|
| `intec init` | Detect 4 harness, sinh `intec.config.json` | Chạy đầu tiên trên máy mới |
| `intec list` | Liệt kê resource trong manifest | Read-only |
| `intec status` | Bảng per-agent: `applied`/`outdated`/`missing`/`local-modified`/`extra` | Read-only |
| `intec install` | Copy kit → agents + ghi lockfile | `--agent`, `--skill`, `--dry-run`, `--force` |
| `intec update` | Package: `npm install -g` bản `latest` rồi install bằng CLI mới · Checkout: `git pull --ff-only` rồi install | Checkout fail nếu file đã track chưa commit (file untracked không chặn); `--no-pull` bỏ pull |
| `intec remove <name>` | Gỡ khỏi manifest + xoá bản cài trên agent | Chỉ xoá khi hash khớp lockfile; `--delete-source` xoá cả source |
| `intec new <name>` | Scaffold `skills/<name>/SKILL.md` + đăng ký manifest | `--type skill|agent|rule` |
| `intec project list` | Liệt kê registry dự án `~/.config/intec/projects.yaml` | Chạy được từ mọi thư mục; `--json` |
| `intec project add <name> --cwd <path>` | Thêm dự án (`--role`, mặc định `dev`) | Từ chối `cwd` không tồn tại trừ khi `--force` |
| `intec project remove <name>` | Gỡ dự án khỏi registry | |
| `intec project resolve <a,b>` | Map alias → `cwd` tuyệt đối + Orca repo id + base | Exit 1 nếu alias lạ, `cwd` thiếu, repo chưa vào Orca; `--json` |
| `intec todo wait <id[,id]>` | Chờ todo kết thúc để điều phối bước tiếp; tự đồng bộ trạng thái từ Orca, không giao việc | Exit `0` done/approved · `2` failed/cancelled/blocked · `3` hết `--timeout <s>` · `4` agent chờ người trả lời (`--ignore-input` để chờ tiếp); `--interval <s>` (mặc định 15), `--json` |
| `intec todo ask` | Liệt kê agent todo đang chờ người (Orca `blocked`/`waiting`) kèm câu hỏi cuối | `--json`; đồng bộ với Orca trước khi in |
| `intec todo reply <id> <câu trả lời>` | Gõ câu trả lời vào terminal agent của todo và submit | `--text-file <f>\|-` cho câu trả lời dài; chỉ với todo `running` |
| `intec todo add --notify-thread <id>` | Báo lại chat openmausbot khi todo `done`, `failed`/`cancelled`/`blocked`, hoặc agent hỏi | Gộp đúng một tin mỗi thread mỗi lượt, chống trùng bằng `--send-id`; `<id>` là thread id của chat hiện tại (bot lấy trực tiếp, không có biến env nào đọc sẵn), và **không** tự gọi `todo wait`/`todo list` để theo dõi. Khi bật `--review`, todo `done` **không** báo sớm: tin chỉ đi khi review kết thúc — `review agreed` hoặc `review blocked: <lý do>` |
| `intec todo add --review` | Bật review hai phiên cho todo: worker (`main`) và một reviewer trong **cùng worktree** trao đổi mail tới khi reviewer `verdict pass` + worker xác nhận. Cờ chỉnh: `--review-rounds <1-10>`, `--review-agent`; mặc định lấy từ `intec web` → Cài đặt (nhóm Review) hoặc `projects.yaml` (`runner:`/`review:`) | `--review-model`, `--review-effort` (cùng `--model`/`--effort`) **bị từ chối** ở `todo add`: model/effort resolve lúc chạy từ `projects.yaml` + `defaults` |
| `intec todo show <id>` / `intec todo review <id>` | In cây todo kèm toàn bộ mail review (`review: -` khi chưa có), hoặc chạy tay cuộc review cho một todo `done` | `--review-timeout <giây>` (60..7200) là **idle timeout** của mỗi lượt: hoạt động thật của bên đang chờ thì gia hạn, trần cứng 7200s; đặt dưới 600s thì trần cứng đúng bằng giá trị đó; `--attempt <n>` để nhận đúng claim của tiến trình nền |

Flags: `--agent pi,omp,codex,claude` · `--skill a,b` · `--dry-run` · `--force` ·
`--no-pull` · `--home <dir>` (test với HOME giả) · `--cwd`/`--role`/`--json` (project).

Đọc trạng thái queue cho agent (không cần CLI): dashboard `intec web` phục vụ `/llms.txt` liệt kê
endpoint + action, `/api/todos/<id>.md` là Markdown một todo, `/api/state?view=todos` là JSON rút gọn,
và `/?format=md` cho bảng todo theo bộ lọc — tất cả sau cookie phiên đăng nhập.

## Layout đích (mặc định)

| Harness | skill | agent | rule |
|---|---|---|---|
| pi | `~/.pi/agent/skills` | `~/.pi/agent/agents` | `~/.pi/agent/rules` |
| omp | `~/.omp/agent/skills` | `~/.omp/agent/agents` | `~/.omp/agent/rules` |
| codex | `~/.codex/skills` | — (skip, TOML-registered) | — (skip) |
| claude | `~/.claude/skills` | `~/.claude/agents` | — (skip) |

Override qua `intec.config.json` (checkout) hoặc `~/.config/intec/config.json` (package): `{ "agents": { "pi": { "dirs": {"skill": "x"}, "enabled": false } } }`.
Harness không có trên máy → skip êm, không lỗi.

## Manifest

```json
{ "type": "skill", "path": "skills/vt-git",
  "targets": ["pi","omp","codex","claude"], "installAs": "vif-git" }
```

- `targets` vắng = mọi agent. `installAs` đổi tên thư mục đích.
- Resource có trong manifest nhưng không target agent đó → không cài.
- Entry trong lockfile nhưng không còn trong manifest → **prune** ở lần apply kế
  (trừ khi local-modified → giữ + warn; thêm `--force` để prune luôn).

## Quy tắc an toàn (đừng vi phạm)

- **Không sửa file đích bằng tay rồi chạy `install`** — `local-modified` sẽ skip;
  phải `--force` để ghi đè, và bảo vệ này bền qua nhiều lần install.
- **`update` trong checkout cần file đã track sạch** (đã commit/stash) vì nó
  `git pull --ff-only`; đang dev dở → dùng `--no-pull` hoặc `install` trực tiếp.
- `remove` không xoá file user đã sửa (hash ≠ lockfile) — báo `local-modified`,
  giữ nguyên. Gỡ luôn: `remove <name> --force` (hoặc `install --force` sau đó —
  entry vẫn còn trong lockfile nên prune được).
- `remove` từ chối `--agent` (sửa manifest global) nhưng nhận `--home <dir>`;
  khi thử nghiệm phải truyền `--home` để không prune nhầm harness thật.
- Sau khi `remove`, nếu muốn xoá luôn `skills/<name>/` trong repo thì chạy lại
  với `--delete-source` (lần đầu chỉ gỡ manifest + agent copies).
- CLI **không** đụng `~/.agents/skills` — không dùng nó làm trung gian.

## Done khi

- `intec status` toàn `applied` (hoặc `skipped` có lý do: unsupported type,
  local-modified) cho các agent hiện diện.
- `.intec-lock.json` ở mỗi harness root có `entries` khớp manifest targets.
- Verify skill load được: hỏi agent trong session mới xem có skill vừa cài.
