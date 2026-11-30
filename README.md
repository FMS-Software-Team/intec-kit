# intec-kit

CLI đồng bộ bộ kit (skills / agents / rules) từ repo này vào các agent harness:
**pi, omp, codex, claude code** — theo cơ chế copy + `.intec-lock.json` hash tracking.

## Cài đặt cho người dùng (GitHub Packages)

Package `@fms-software-team/intec-kit` nằm trên GitHub Packages (private, thuộc org). Gói chứa cả CLI lẫn toàn bộ skills và manifest, nên không cần clone repo.

Cấu hình một lần (cần quyền đọc repo và token có scope `read:packages`):

```bash
gh auth refresh -s read:packages
npm config set @fms-software-team:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken "$(gh auth token)"
```

Cài và dùng:

```bash
npm install -g @fms-software-team/intec-kit
intec init        # ghi ~/.config/intec/config.json
intec install     # copy skills vào các harness có trên máy
```

Cập nhật: `intec update` cài bản `latest` từ GitHub Packages (cùng npm prefix với bản đang chạy) rồi chạy `intec install` bằng code và kit mới; `--dry-run` chỉ in lệnh sẽ chạy. Ngoài checkout, `new` và `remove` bị từ chối vì chúng sửa kit; config per-máy đọc từ `~/.config/intec/config.json` thay cho `intec.config.json`.

CLI tìm kit theo thứ tự: checkout chứa thư mục hiện tại, rồi tới thư mục package của chính CLI. `intec list` in ra đang dùng `checkout` hay `package`.

## Cài đặt cho maintainer (checkout)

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
| `intec update` | package: cài bản `latest` từ registry rồi install · checkout: `git pull --ff-only` rồi install (fail sớm nếu file đã track có thay đổi chưa commit; file chưa track không chặn) |
| `intec remove <name>` | gỡ khỏi manifest + xoá bản cài trên **mọi** agent detect được (chỉ khi hash khớp lockfile); match theo `installAs`/basename hoặc `path` — một `installAs` dùng chung nhiều variant (khác `targets`) gỡ hết các entry khớp; `--delete-source` xoá luôn thư mục trong kit |
| `intec new <name>` | scaffold skill mới (SKILL.md + frontmatter) và đăng ký vào manifest |
| `intec project list\|add\|remove\|resolve` | quản lý registry dự án per-máy `~/.config/intec/projects.yaml` (chạy được từ mọi thư mục); `resolve <a,b> --json` trả `cwd` tuyệt đối + Orca repo id cho skill `advise-dispatch` |
| `intec todo add\|list\|run\|approve\|retry\|cancel\|unblock\|timer` | hàng đợi brief per-máy `~/.config/intec/todos.yaml`: xếp việc, giao qua Orca theo slot, khai báo phụ thuộc, timer systemd tự giao |
| `intec web` | dashboard cục bộ (127.0.0.1) để xem dự án, todo, task pi đang chạy; duyệt/huỷ/retry todo và đặt model/effort mặc định |

## Flags

`--agent pi,omp,codex,claude` (install/status/update/new — `remove` **từ chối** `--agent` vì nó sửa manifest global) · `--skill a,b` · `--dry-run` · `--force` (ghi đè local-modified) · `--no-pull` (update) · `--type skill|agent|rule` (new) · `--home <dir>` (scope sang home khác, dùng cho test) · `--delete-source` (remove) · `--cwd <path>` / `--role <role>` (project add) · `--json` (project list/resolve, todo list) · `--brief-file <f>|-` / `--project a,b` / `--model <id>` / `--effort <level>` / `--name <name>` / `--after 1,2` / `--now` (todo add) · `--all` (todo list kèm `approved`/`cancelled`) · `--port <n>` (web, mặc định 4317 và **không** tự đổi port)

## Hàng đợi todo per-máy

`/advise-dispatch` chốt brief xong thì xếp vào queue thay vì tạo worktree ngay. Queue nằm ở `~/.config/intec/todos.yaml` (per-máy, không commit) và giới hạn số agent do queue tạo chạy song song:

```yaml
version: 1
maxParallel: 2
items:
  - id: 1
    projects: [fms-be]
    agent: pi
    model: litellm/opencode_go/deepseek-v4.1-flash
    effort: high
    name: them-hang-doi-todo
    brief: |
      /ak-cook

      Objective: ...
    after: []
    state: ready
    createdAt: '2026-11-30T07:30:00.000Z'
    worktreePath: null
    orcaSessionId: null
    operationId: null
    branch: null
    error: null
```

### Mặc định model/effort (`defaults`)

`todos.yaml` có khối `defaults` cạnh `maxParallel`; `intec todo add` dùng đúng các giá trị này khi
brief không truyền `--agent` / `--model` / `--effort`:

```yaml
version: 1
maxParallel: 2
defaults:
  agent: pi            # runner duy nhất được phép
  model: litellm/opencode_go/deepseek-v4.1-flash
  effort: high
items: []
```

Sửa bằng `intec web` → Cài đặt (có combobox model đọc từ `pi --list-models`), hoặc sửa tay file.
**Bắt buộc có model:** mỗi todo phải có `--model` hoặc `defaults.model` đã cấu hình; nếu cả hai đều trống thì `intec todo run` và `--now` từ chối spawn agent, đồng thời `intec-guard` chặn mọi tool call nếu model thực tế của phiên pi lệch khỏi model cấu hình.
intec **không bao giờ** ghi `~/.pi/agent/settings.json` và không đọc/hiển thị `models.json` hay
`auth.json`; danh sách model chỉ lấy từ `pi --list-models` và cache ở
`~/.local/state/intec/models.json`.

### Trạng thái chạy của agent: `runs/<id>.json`

Extension `intec-status` ghi trạng thái phiên pi vào `~/.local/state/intec/runs/<todoId>.json`
(atomic, throttle 2 giây) khi `cwd` trùng worktree của một todo đang `running`. File có
`runner`, `phase`, `model`, `effort`, `tokens`, `checklist` (đọc từ pi-todo), `lastActivity`,
`workspace` (worktree chính + worktree phụ), `report`, `reportMissing`, `violations`. Schema trung
lập runner: `runner: "pi"` là một field, không phải hình dạng riêng của pi.

`maxParallel` là N toàn máy, sửa trực tiếp trong file (mặc định 2). Trạng thái: `ready → dispatching → running → done → approved`, cộng `failed`, `blocked`, `cancelled`.

| lệnh | tác dụng |
|---|---|
| `intec todo add --brief-file <f>\|- --project a[,b]` | xếp một brief đã chốt; alias đầu là repo chính, các alias sau là repo phụ. Thêm `--agent`, `--model`, `--effort`, `--name`, `--after 1,2`, `--now` |
| `intec todo list [--json] [--all]` | xem queue; mặc định ẩn `approved`/`cancelled` |
| `intec todo run` | một lượt rồi thoát: đồng bộ trạng thái từ `orca-ide agent list --json`, trả slot cho agent đã done hoặc biến mất, rồi giao theo thứ tự id tới khi đủ N |
| `intec todo approve <id>` | đánh dấu đã review + merge (chỉ từ `done`); in các todo vừa được mở khoá |
| `intec todo retry <id>` / `cancel <id>` / `unblock <id>` | `failed → ready`, `→ cancelled`, `blocked → ready` |
| `intec todo timer install\|remove` | cài/gỡ systemd user timer chạy `intec todo run` mỗi 90 giây (`--dry-run` chỉ in nội dung unit) |

Cách giao dùng đúng lệnh Orca của skill: `worktree create --repo id:<id> --name <name> --no-parent` cho từng repo phụ (`--setup skip`, không agent), rồi repo chính kèm `--agent/--model/--effort/--prompt "/ak-cook\n\n<brief + worktree repo phụ>"`. Giao xong khi `result.launch.prompt.outcome` là `handed-to-terminal` hoặc `journaled`; mất phản hồi thì replay đúng lệnh cũ với `--retry-launch <operationId>`; lỗi khác thì đánh `failed` kèm nguyên văn lỗi và không tự retry.

Slot chỉ đếm agent trong worktree do queue tạo. Agent đang `blocked`/`waiting` vẫn chiếm slot vì còn chờ người trả lời; mục đang chờ phụ thuộc thì không. Phụ thuộc `failed`/`cancelled` làm mục sau `blocked` cho tới khi `unblock`.

Timer là tuỳ chọn:

```bash
intec todo timer install   # ~/.config/systemd/user/intec-todo.{service,timer}
intec todo timer remove
```

Service ghi kèm `Environment=ORCA_CLI_COMMAND=<đường dẫn tuyệt đối>` vì systemd user session thường không có `~/.local/bin` trong `PATH`; không tìm thấy Orca thì unit bỏ dòng đó và in cảnh báo. `--home <dir>` khác home thật chỉ ghi unit vào home đó và bỏ qua `systemctl`, dùng để thử. Worktree không bị xoá tự động: review, merge, `intec todo approve <id>`, rồi xoá worktree bằng Orca.

## Dashboard `intec web`

```bash
npm run build      # build CLI + extensions + frontend vào dist/web
intec web          # http://127.0.0.1:4317/?token=...
intec web --port 4400 --home /tmp/thu   # home tạm để thử registry/queue, không đụng dữ liệu thật
```

`--home` chỉ đổi nơi đọc registry + queue + `runs/`; agent pi do Orca khởi động luôn chạy dưới
`$HOME` thật, nên muốn thấy trạng thái agent thì chạy `intec web` không kèm `--home`.

Server là `node:http` thuần, gọi thẳng hàm trong `src/projects.ts` / `src/todos.ts` (không shell ra
`intec`), và chỉ bind `127.0.0.1`. Bảo vệ ba lớp:

- **Host** phải là `127.0.0.1:<port>` / `localhost:<port>` → chặn DNS rebinding.
- **Origin** của POST phải cùng origin (Origin vắng mặt thì bỏ qua, dùng cho curl).
- **Token** sinh mỗi lần chạy, nằm trong URL in ra; mọi request dữ liệu cần token. Asset tĩnh
  (`/assets/*`) chỉ cần Host hợp lệ vì chúng không chứa dữ liệu.

Port bận thì lệnh báo PID đang giữ port (`lsof`/`ss`) và thoát, **không** tự tăng port.

| API | việc |
|---|---|
| `GET /api/state` | một snapshot: settings, projects, gợi ý repo Orca, todos + `run`, lỗi Orca/queue |
| `GET /api/events` | SSE; chỉ poll `orca agent list` (~5 giây) khi còn client, đẩy snapshot khi đổi |
| `GET /api/models[?refresh=1]`, `POST /api/models/refresh` | catalogue từ `pi --list-models`, cache 6 giờ |
| `POST /api/projects` | `{mode:"orca"}` hoặc `{mode:"path"}`: kiểm git repo, `orca repo add` nếu Orca chưa biết, rồi ghi `projects.yaml` |
| `POST /api/projects/remove` | xoá alias khỏi registry (không đụng queue/worktree) |
| `POST /api/todos/<id>/approve\|cancel\|retry` | đúng ba thao tác của queue; web **không** tạo todo |
| `POST /api/settings` | `maxParallel` + `defaults`; runner bị khoá ở `pi` |

Giao diện: trang mặc định "Cần bạn xử lý" (agent chờ, todo `done` chờ duyệt, `failed`/`blocked`,
thiếu báo cáo, nhãn "có thể treo" khi đang chạy mà hoạt động cuối quá 10 phút) và "Đang chạy" bên
dưới; sidebar có Todos / Dự án / Cài đặt. Trạng thái luôn là icon + chữ + màu. Bấm một dòng mở
drawer: checklist pi-todo, token/context, vi phạm guard, báo cáo markdown, brief.

## Hai extension pi

| extension | việc |
|---|---|
| `intec-status` | ghi `runs/<todoId>.json` (phase, model thực tế, token, checklist, hoạt động cuối); ngoài worktree của todo thì no-op; không gọi HTTP |
| `intec-guard` | chặn `write`/`edit`/`patch` trỏ ra ngoài worktree chính + worktree phụ (theo realpath, symlink tính đúng), bắt best-effort các lệnh bash ghi rõ ràng (`>`, `tee`, `cp/mv` đích, `rm` đường dẫn tuyệt đối); đăng ký tool `intec_report({status, summary, doneMeans})` và nhắc tối đa 2 lần ở `agent_before_settle`, sau đó ghi `reportMissing` |

Cả hai nằm trong `kit.manifest.json` với `type: extension`, `targets: ["pi"]`, nên `intec install`
copy vào `~/.pi/agent/extensions/<tên>/index.ts`. Kiểm trước khi cài:

```bash
intec install --dry-run --agent pi     # thấy dòng extension intec-status / intec-guard
```

Hai extension này cần `INTEC_HOME` (không bắt buộc) khi bạn muốn chúng đọc/ghi ở home khác.

## Eval live

`npm run eval:live` chạy tay trên máy có Orca + pi thật: tạo git repo fixture trong thư mục tạm,
đăng ký Orca, thêm dự án qua web API, xếp một todo, để pi chạy, rồi kiểm worktree, runs file, web
API, việc guard chặn ghi ra ngoài, báo cáo kết thúc và thao tác approve. In PASS/FAIL từng bước và
tự dọn worktree, repo, process web. Không chạy trong CI. Chi tiết: `evals/intec-web/README.md`.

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

- `.github/workflows/ci.yml` chạy khi push `dev`/`main` và mỗi PR, trên Node 20 và 22. Workflow kiểm version đồng nhất, build, test, smoke test `intec help|list|project list`, rồi `npm pack` và cài gói vào prefix tạm để chạy `intec list|status` ở ngoài checkout.
- `.github/workflows/release.yml` chạy khi push tag `vX.Y.Z`. Tag phải khớp version trong `package.json`, `package-lock.json` và `kit.manifest.json`; sau đó build, test, `npm publish` lên GitHub Packages và tạo GitHub Release kèm file `fms-software-team-intec-kit-X.Y.Z.tgz` cùng release note sinh từ commit. Tag có `-` (vd `v0.5.0-rc.1`) publish với dist-tag `next` và thành prerelease.

Bump version trên `dev` (tree phải sạch):

```bash
npm version minor          # hoặc patch | major | prerelease --preid rc
git push --follow-tags     # đẩy commit "chore(release): vX.Y.Z" + tag, kích hoạt Release
```

`npm version` tự đồng bộ `kit.manifest.json` qua `scripts/kit-version.mjs`. Kiểm tay: `npm run version:check`.

Không dùng được registry thì cài từ tarball của release: `gh release download vX.Y.Z -R FMS-Software-Team/intec-kit -p '*.tgz'` rồi `npm install -g ./fms-software-team-intec-kit-X.Y.Z.tgz`.

## Override per-máy — `intec.config.json` (checkout) / `~/.config/intec/config.json` (package)

```json
{
  "agents": {
    "codex": { "enabled": false },
    "pi": { "dirs": { "skill": "custom-skills" } }
  }
}
```
