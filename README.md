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
intec setup       # một lần: kit vào harness, đăng ký dự án, model/effort mặc định, mật khẩu web, web service
```

`intec setup` chạy tuần tự và đọc trạng thái thật của máy: bước nào xong thì lần sau hiện `✓`
rồi bỏ qua, chỉ hỏi bước còn thiếu; hỏng ở đâu thì dừng ở đó và chạy lại sẽ tiếp từ chỗ hỏng.
Thiếu Node >= 20, `pi`, `orca-ide` hay harness thì setup in lệnh/link cài theo OS, đánh dấu
`blocked` cho bước phụ thuộc và vẫn chạy các bước còn lại. Không tương tác được (CI, pipe) thì
truyền đủ cờ, thiếu cờ nào setup liệt kê đúng cờ đó rồi thoát khác 0:

```bash
intec setup --yes --model <provider/id> --effort high --password-stdin \
  --project my-app=~/work/my-app [--project other=~/work/other]
```

`--reconfigure` hỏi lại mọi bước; `--dry-run` in việc sẽ làm mà không ghi file. Các lệnh lẻ
(`intec init`, `intec install`, `intec project add`, `intec web passwd`, `intec web service install`)
vẫn dùng được như cũ — setup chỉ gọi lại chúng.

Cập nhật: `intec update` cài bản `latest` từ GitHub Packages (cùng npm prefix với bản đang chạy) rồi chạy `intec install` bằng code và kit mới; `--dry-run` chỉ in lệnh sẽ chạy. Ngoài checkout, `new` và `remove` bị từ chối vì chúng sửa kit; config per-máy đọc từ `~/.config/intec/config.json` thay cho `intec.config.json`.

CLI tìm kit theo thứ tự: checkout chứa thư mục hiện tại, rồi tới thư mục package của chính CLI. `intec list` in ra đang dùng `checkout` hay `package`.

## Dựng máy mới từ đầu

Thứ tự dưới đây lấy đủ kit, extension và gói pi của team trong một lượt:

```bash
gh auth refresh -s read:packages
npm config set @fms-software-team:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken "$(gh auth token)"
npm install -g @fms-software-team/intec-kit
npm install -g @earendil-works/pi-coding-agent      # nếu máy chưa có pi
intec setup                                          # kit + pi packages + projects + defaults + web service
intec status --agent pi                              # mọi gói khai báo phải hiện installed
```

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
| `intec setup` | wizard một lần: doctor (Node/pi/orca-ide/harness) → kit (`init` + `install`) → dự án → model/effort mặc định → mật khẩu web → web service (gỡ luôn unit `intec-todo` cũ). Cờ: `--yes`, `--model`, `--effort`, `--password-stdin`, `--project <name>=<path>` (lặp được), `--reconfigure`, `--dry-run` |
| `intec init` | detect 4 harness (`~/.pi/agent`, `~/.omp/agent`, `~/.codex`, `~/.claude`), ghi `intec.config.json` |
| `intec list` | liệt kê resource trong `kit.manifest.json`, kèm các gói pi đã khai báo (`package`, `source`, `state`) |
| `intec status` | bảng trạng thái per-agent: `applied` / `outdated` / `missing` / `local-modified` / `extra`; với pi in thêm bảng `pi packages` (`installed` / `missing` / `version-drift`) |
| `intec install` | copy kit vào từng agent + ghi `.intec-lock.json` vào harness root; với pi cài thêm các gói pi còn thiếu |
| `intec update` | package: cài bản `latest` từ registry rồi install · checkout: `git pull --ff-only` rồi install (fail sớm nếu file đã track có thay đổi chưa commit; file chưa track không chặn) |
| `intec remove <name>` | gỡ khỏi manifest + xoá bản cài trên **mọi** agent detect được (chỉ khi hash khớp lockfile); match theo `installAs`/basename hoặc `path` — một `installAs` dùng chung nhiều variant (khác `targets`) gỡ hết các entry khớp; `--delete-source` xoá luôn thư mục trong kit |
| `intec new <name>` | scaffold skill mới (SKILL.md + frontmatter) và đăng ký vào manifest |
| `intec project list\|add\|set\|remove\|resolve` | quản lý registry dự án per-máy `~/.config/intec/projects.yaml` (chạy được từ mọi thư mục); `set <name>` đặt `runner:`/`review:` (agent/model/effort) và giữ nguyên comment/khoá khác; `list` có cột model runner/review; `resolve <a,b> --json` trả `cwd` tuyệt đối + Orca repo id cho skill `advise-dispatch` |
| `intec preview plan\|rotate-auth` | `plan <repo>`: phân tích repo, in kế hoạch onboarding Docker preview + unit `intec-preview.slice` (dry-run, không tự `sudo`); `rotate-auth`: xoay mật khẩu basic auth proxy Caddy (`0600`) |
| `intec todo add\|list\|show\|review\|ask\|reply\|send\|run\|verify\|test\|queue\|stack\|wait\|approve\|retry\|cancel\|unblock\|timer` | hàng đợi brief per-máy `~/.config/intec/todos.yaml`: xếp việc, giao qua Orca theo slot, `show <id> --json` (cùng serializer với `GET /api/todos/:id`), `test <id>` chạy AI tester, `queue pause\|resume\|priority`, `stack list\|reap` (QA + preview); `intec web` chạy `todo run` theo lịch cấu hình (mặc định 90 giây) |
| `intec web` | dashboard để xem dự án, todo, task pi đang chạy; duyệt/huỷ/retry todo, đặt model/effort mặc định, và tự chạy `intec todo run` theo nhịp/khung giờ trong `todos.yaml` (mặc định 90 giây, 24/7). `passwd` đặt mật khẩu; `start`/`stop`/`status`/`restart`/`logs` chạy nền; `service install\|uninstall\|status` cài service tự khởi động |

## Flags

`--agent pi,omp,codex,claude` (install/status/update/new — `remove` **từ chối** `--agent` vì nó sửa manifest global) · `--skill a,b` · `--dry-run` · `--force` (ghi đè local-modified) · `--no-pull` (update) · `--type skill|agent|rule` (new) · `--home <dir>` (scope sang home khác, dùng cho test) · `--delete-source` (remove) · `--cwd <path>` / `--role <role>` (project add) · `--agent <id>` / `--model <id>` / `--effort <level>` / `--review-agent <id>` / `--review-model <id>` / `--review-effort <level>` / `--unset <field,...>` (project set; `--unset` vd `model,review.effort`) · `--json` (project list/resolve, todo list) · `--brief-file <f>|-` / `--project a,b` / `--agent pi` / `--name <name>` / `--after 1,2` / `--now` (todo add; `--model`/`--effort` bị từ chối) · `--all` (todo list kèm `approved`/`cancelled`) · `--thread <id>` (todo notify-test) · `--timeout <s>` / `--interval <s>` / `--ignore-input` / `--json` (todo wait) · `--interval <30-900>` / `--window <HH:MM-HH:MM>\|off` (todo timer set) · `--json` (todo ask) · `--text-file <f>|-` (todo reply, todo send) · `--verify` (todo add) · `--dry-run` (todo verify) · `--apply` (todo stack reap) · `--review` / `--review-rounds <1-10>` / `--review-agent <id>` (todo add) · `--review-timeout <giây>` / `--attempt <n>` / `--wait` (todo review) · `--yes` / `--reconfigure` / `--project <name>=<path>` / `--password-stdin` / `--model` / `--effort` (setup) · `--port <n>` (web, mặc định 4317 và **không** tự đổi port) · `--host <addr>` (web, mặc định 127.0.0.1; `0.0.0.0` mở LAN) · `--password-stdin` (web passwd) · `--lines <n>` / `--follow` (web logs)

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

### Model/effort: `runner:`/`review:` theo dự án, rồi `defaults`

Model/effort được resolve **lúc chạy**, không chụp vào todo khi `todo add`. Thứ tự:

- **Worker:** `runner.<field>` của dự án trong `projects.yaml` → `defaults.<field>` trong `todos.yaml` → `pi`.
- **Reviewer:** `review.<field>` của dự án → `defaults.review.<field>` → giá trị đã resolve của worker.
- Todo nhiều dự án dùng dự án đầu (`projects[0]`).
- Thiếu cả model dự án lẫn `defaults` thì agent vẫn được spawn, không kèm `--model`/`--effort`, và
  chạy bằng model mặc định của chính agent.

```yaml
# ~/.config/intec/projects.yaml
version: 1
sessions:
  - name: intec-kit
    cwd: ~/tuan-vu/intec-kit
    role: dev
    runner: { agent: pi, model: litellm/opencode_go/deepseek-v4.1-flash, effort: high }
    review: { agent: pi, model: devin/swe-2.1, effort: medium }   # tuỳ chọn
```

`intec project add/remove` viết lại registry mà vẫn giữ nguyên `runner:`, `review:`, `verify:` và
`capacity:`. `intec project set <name> --model … --review-effort …` (thêm `--unset model,review.effort`
để xoá, `--dry-run` để xem trước) và dialog **Cấu hình model** trên trang Dự án của `intec web` cùng
ghi qua một hàm, sửa trực tiếp trên YAML nên giữ nguyên comment và mọi khoá khác (`stopAfterDone`,
`idleGraceSec`, `verify`, `preview`, `capacity`). Đặt một trường về rỗng/null sẽ xoá khoá đó; khối
`runner:`/`review:` rỗng sau khi xoá thì tự biến mất. Todo cũ còn `model`/`effort`/`reviewConfig.model`
vẫn đọc được nhưng các giá trị đó bị **bỏ qua** (một dòng cảnh báo), để đổi model chỉ cần sửa registry.

`todos.yaml` có khối `defaults` cạnh `maxParallel`, dùng khi dự án không khai `runner:`/`review:`:

```yaml
version: 1
maxParallel: 2
defaults:
  agent: pi            # runner duy nhất được phép
  model: litellm/opencode_go/deepseek-v4.1-flash
  effort: high
items: []
```

Sửa bằng `intec web` → Cài đặt (mặc định cho queue) hoặc trang Dự án → **Cấu hình model** (theo
từng dự án, model đọc từ `pi --list-models`); hoặc `intec project set <name> …` và
`intec project list` để xem model runner/review đang ghim. Thay đổi chỉ áp dụng cho lần spawn kế tiếp,
không đổi phiên agent đang chạy.
**Model chỉ là mặc định lúc spawn, không bắt buộc:** model resolve được từ `projects.yaml` hoặc
`defaults` được truyền `--model` khi intec khởi động agent; không có thì agent dùng model mặc định của
nó. Sau khi agent chạy, bạn đổi model ngay trong agent (ví dụ `/model` của pi) mà intec không ép lại.
intec **không bao giờ** ghi `~/.pi/agent/settings.json` và không đọc/hiển thị `models.json` hay
`auth.json`; danh sách model chỉ lấy từ `pi --list-models` và cache ở
`~/.local/state/intec/models.json`.

### Vòng đời agent: dừng khi xong, resume khi giao thêm việc

Mặc định tắt: không dự án nào khai `stopAfterDone` thì queue chạy y như trước, JSON của `todo
send/reply/show/list` giữ nguyên từng byte. Bật theo từng dự án trong `projects.yaml`:

```yaml
sessions:
  - name: intec-kit
    cwd: ~/tuan-vu/intec-kit
    role: dev
    runner:
      agent: pi
      model: litellm/opencode_go/deepseek-v4.1-flash
      effort: high
      stopAfterDone: true   # mặc định false
      idleGraceSec: 120     # mặc định 120, số nguyên >= 0
```

Khi bật, intec ghi lại **phiên pi của worker** (không phải reviewer) ngay sau lần giao việc đầu
tiên: prompt có thêm dòng `[intec todo <id> nonce <nonce>]`, và intec tìm file phiên có **tin nhắn
đầu tiên** mang đúng nonce đó trong `~/.pi/agent/sessions/--<cwd>--/`. Không bao giờ chọn "file mới
nhất", vì worktree có thể chứa cả phiên worker, reviewer và fixer. Kết quả nằm ở `session:` của item
trong `todos.yaml`.

Agent chỉ bị dừng khi **tất cả** điều kiện sau đúng, và đúng liên tục suốt `idleGraceSec`:

- todo ở `done` và review không ở `queued`/`running` (review đang chạy gõ vào terminal của worker,
  nên dừng lúc đó là cắt ngang review);
- agent không `working` theo `orca agent list`, không có `needsInput` và không có request chờ gửi;
- `git status --porcelain` sạch trong worktree (chỉ cho phép `?? plans/`);
- chỉ có **một** terminal agent của todo đó, để không đóng nhầm reviewer cùng worktree.

Không đạt điều kiện nào thì intec giữ agent và ghi một dòng journal nêu lý do; grace bị huỷ và
đếm lại từ đầu. Khi dừng, intec đóng terminal bằng `orca terminal close`, chờ 2 giây, rồi gửi
`SIGTERM` và sau 10 giây `SIGKILL` cho tiến trình còn sống (MCP server hoặc build con), và ghi lại
số pid/RAM đã giải phóng. Nhận diện tiến trình dựa trên biến `ORCA_TERMINAL_HANDLE` mà Orca export
cho tiến trình agent và các con của nó, nên không cần pid từ Orca và không nhầm terminal khác.

`todo send` sau khi agent đã dừng sẽ **resume đúng phiên đó** (`via: "resume"`) bằng
`orca terminal create --worktree path:<worktree> --command "pi --session <file> [--model …] [--thinking …]"`
rồi gõ request vào terminal mới. Nếu không resume được — file phiên đã mất, agent không sẵn sàng
trong 60 giây, hay agent là codex/claude (không đọc lại được id lúc launch) — intec quay về hành vi
cũ: launch một phiên mới và ghi journal `resume-fallback` kèm lý do; người gọi không thấy lỗi.

Sửa/xoá file phiên là mất khả năng resume; `intec todo retry` xoá `session`/`stoppedAt` để lần chạy
sau bắt đầu sạch. `stopAfterDone` chỉ thêm khoá vào JSON khi bật: `session`, `stoppedAt`,
`stopEligibleAt`, và `followUps[].via` có thêm giá trị `resume`.

### Trần RAM cho agent: `capacity.agent_memory_budget_gb`

`maxParallel` đếm slot, không đo RAM. Thêm trần RAM cho **agent** (worker và reviewer) để một máy
nhỏ không bị OOM khi nhiều phiên pi cùng chạy:

```yaml
capacity:
  agent_memory_budget_gb: 8   # mặc định 8, cho phép số lẻ, phải > 0
```

intec ước lượng RAM một agent từ lịch sử thật ở `~/.config/intec/capacity-stats.jsonl` (quyền
`0600`; giữ 500 mẫu mỗi khoá `{kind, agent, model, project}`): p90 của 20 mẫu gần nhất cùng nguồn,
mặc định pi 700MB / codex 400MB / claude 400MB / agent khác 700MB khi chưa đủ mẫu, và lấy luôn giá
trị thật nếu lần chạy vừa rồi vượt ước lượng hơn 30% (ghi journal `estimate-miss`). Không đủ RAM thì
todo ở lại `verify-queued` với lý do `RAM agent ước tính …`, review không được claim (`review chờ bộ
nhớ`), và `todo send` chờ tối đa 60 giây rồi báo lỗi rõ thay vì xếp request vào hàng đợi.

Số liệu sống xem ở `GET /api/capacity` (xem bảng API bên dưới).

### Lịch chạy (`timer`)

Mặc định `intec web` giao việc mỗi 90 giây và chạy 24/7. Thêm khối `timer` cạnh `maxParallel` khi
cần nhịp khác hoặc chỉ muốn giao việc trong giờ làm:

```yaml
version: 1
maxParallel: 2
timer:
  intervalSeconds: 60      # 30..900 giây; thiếu = 90
  window: '08:00-18:00'    # giờ máy; thiếu hoặc chuỗi rỗng = 24/7; qua đêm: 22:00-06:00
items: []
```

Sửa bằng CLI hoặc `intec web` → Cài đặt → Lịch chạy:

```bash
intec todo timer show                          # nhịp + khung giờ hiện tại
intec todo timer set --interval 60 --window 08:00-18:00
intec todo timer set --window off              # trả khung giờ về 24/7
```

Runner của `intec web` đọc lại khối này **mỗi lượt**, nên thay đổi có hiệu lực từ lượt kế mà không phải
restart service. Lượt đang chờ giữ nhịp cũ, nên chậm nhất một khoảng bằng nhịp trước đó (tối đa 15 phút)
nếu bạn vừa rút ngắn nhịp. Ngoài khung giờ, `intec web` **không** giao việc: todo giữ nguyên trạng thái (không bị
`failed`/`blocked`), chỉ chờ lâu hơn cho tới khi khung mở lại, và log service ghi một dòng
`[todo] outside the run window <khung>`. Chạy tay `intec todo run` hoặc `intec todo add --now` vẫn chạy
bất kể khung giờ.

Giá trị sai (nhịp ngoài 30..900, khung không đúng `HH:MM-HH:MM`) bị **từ chối** và file giữ nguyên; queue
của bản 0.9.0 không có khối `timer` vẫn đọc bình thường, và bản 0.9.0 đọc được queue có khối này
(bản cũ bỏ qua khoá lạ, và nếu nó ghi lại file thì khối `timer` mất — quay về 90 giây/24-7 chứ không hỏng).
Khung có giờ đầu bằng giờ cuối (`00:00-00:00`) được hiểu là chạy cả ngày; giờ cuối là mốc **loại trừ**
(`08:00-18:00` dừng ở 18:00). Nhịp 30 giây nghĩa là một dòng `outside the run window` mỗi 30 giây khi
ngoài khung — chấp nhận được vì log của service bị xoay vòng, nhưng đừng đặt nhịp quá nhỏ nếu hiếm khi
chạy trong khung.

### Trạng thái chạy của agent: `runs/<id>.json` và `runs/<id>.review-<n>.json`

Extension `intec-status` ghi trạng thái phiên worker vào `~/.local/state/intec/runs/<todoId>.json`;
phiên reviewer ghi file riêng `runs/<todoId>.review-<attempt>.json` (intec tạo claim trước khi launch,
có `role: reviewer`, `attempt`, `configuredModel`, `nonce`, `workspace`). Hai file không bao giờ ghi
đè nhau, nên `phase` của worker nguyên vẹn. `intec-status` nhận vai trò theo `sessionId`, rồi tới
marker `[intec role=reviewer todo=<id> attempt=<n>]` trong prompt; không xác định được thì no-op.
Reviewer được yêu cầu chỉ đọc qua prompt review. File vẫn atomic, throttle 2 giây, ghi khi
`cwd` trùng worktree của todo (worker) hoặc của claim reviewer. File có
`runner`, `phase`, `model`, `effort`, `tokens`, `checklist` (đọc từ pi-todo), `lastActivity`,
`workspace` (worktree chính + worktree phụ), `report`, `reportMissing`, `violations`. Schema trung
lập runner: `runner: "pi"` là một field, không phải hình dạng riêng của pi.

`maxParallel` là N toàn máy, sửa trực tiếp trong file (mặc định 2). Trạng thái: `ready → dispatching → running → done → approved`, cộng `failed`, `blocked`, `cancelled`, và `work-done` / `verify-queued` khi dự án khai `verify:` (xem mục dưới). Một todo `done`, hoặc `failed` còn worktree, nhận thêm việc bằng `intec todo send` và quay lại `running`; lần gửi được ghi vào `followUps` (chỉ ghi khi có) nên YAML cũ không có field này vẫn đọc được.

| lệnh | tác dụng |
|---|---|
| `intec todo add --brief-file <f>\|- --project a[,b]` | xếp một brief đã chốt; alias đầu là repo chính, các alias sau là repo phụ. Thêm `--agent`, `--name`, `--after 1,2`, `--notify-thread <id>`, `--review`, `--now`. **Từ chối** `--model`, `--effort`, `--review-model`, `--review-effort` (exit ≠ 0): model/effort đọc lúc chạy từ `projects.yaml` + `defaults` |
| `intec todo list [--json] [--all]` | xem queue; mặc định ẩn `approved`/`cancelled`. Todo có agent đang chờ người hiện `running (chờ bạn)` theo lượt đồng bộ gần nhất |
| `intec todo ask [--json]` | đồng bộ với Orca rồi liệt kê các agent đang chờ bạn (`blocked`/`waiting` trong `orca agent list`), kèm tin nhắn cuối của agent (thường là câu hỏi) và lệnh trả lời |
| `intec todo reply <id> <câu trả lời>` / `--text-file <f>\|-` | gõ câu trả lời vào terminal của agent trong worktree todo (`orca terminal send --enter`) như người ngồi trước bàn phím; báo lỗi nếu không có hoặc có nhiều hơn một terminal agent đang mở |
| `intec todo send <id> <yêu cầu>` / `--text-file <f>\|-` | giao thêm việc hoặc yêu cầu chỉnh sửa cho worker của một todo `done`/`failed` đã có worktree, rồi đưa todo về `running`. Còn đúng một terminal của chính agent đó trong worktree thì gõ yêu cầu vào đó và giữ phiên cũ; không còn terminal agent thì `orca agent launch --worktree path:<worktree>` mở agent mới trong worktree đã có (cần model cấu hình). Terminal shell thường không bao giờ bị gõ vào; có từ hai terminal agent trở lên thì từ chối và báo gửi trong Orca. Không chờ slot vì worktree đã thuộc todo; file `runs/<id>.json` của worker được đặt lại `phase: working`, `report: null`, `reportMissing: false` (giữ `sessionId`/`workspace`/`startedAt`) để lượt trạng thái kế tiếp không đọc kết luận cũ thành `done` sớm; nhánh launch xoá run cũ như `retry` |
| `intec todo show <id>` | in một todo dạng cây: `#id state branch`, worktree, rồi nhánh `review` với từng tin (`giờ from kind blocking text`) và dòng kết luận. Todo chưa review in `review: -` |
| `intec todo review <id> [--wait] [--attempt <n>] [--review-timeout <giây>]` | chạy ngay cuộc review hai phiên cho một todo `done` (bỏ qua điều kiện `--review`); mặc định claim `attempt` mới trong `todos.lock` rồi spawn `intec todo review <id> --attempt <n>` **detached** (stdout/stderr vào `~/.local/state/intec/logs/review-<id>-<n>.log`, pid ghi vào `review`), nên đóng terminal vẫn chạy tiếp; `--wait` giữ đường foreground cũ và in lại cây sau khi xong. Cần worktree và model review |
| `intec todo run` | một lượt rồi thoát: đồng bộ trạng thái từ `orca-ide agent list --json`, trả slot cho agent đã done hoặc biến mất, giao theo thứ tự id tới khi đủ N, chạy `verify` của các todo đã xong việc, rồi **claim + spawn tiến trình review nền** (`<2s`, không chờ review) cho todo `done` có `--review`; lượt sau thu hồi claim có pid đã chết |
| `intec todo verify <id> [--dry-run] [--json]` | chạy `up/health/seed/test/down` của dự án ngay trong worktree của worker (không mở phiên agent thứ hai), bơm 6 biến `QA_*`, kết luận lấy từ exit code; `--dry-run` in kế hoạch mà không chạy lệnh nào |
| `intec todo stack list` / `stack reap [--apply]` | xem container QA có nhãn `intec.qa=1` và các container "nghi stack bỏ quên" (không nhãn, chỉ để đọc); `reap` mặc định dry-run, chỉ xoá thật khi `--apply`, và **không bao giờ** chạm container thiếu nhãn |
| `intec todo notify-test --thread <id>` | kiểm tra đường báo chat mà **không gửi tin nào**: tìm CLI như lúc gửi thật, sinh một `--send-id` hợp lệ, chạy `openmausbot send --dry-run`, in đường dẫn CLI, send-id và kết quả. Exit `0` khi dry-run ok, khác `0` khi không tìm thấy CLI hoặc dry-run lỗi |
| `intec todo approve <id>` | đánh dấu đã review + merge (chỉ từ `done`); in các todo vừa được mở khoá |
| `intec todo close <id> [--force] [--keep-branch] [--dry-run] [--json]` | đóng một todo đã xong: xoá từng worktree qua `orca-ide worktree rm --json` (kèm `--delete-branch`, `--force` chỉ khi được yêu cầu), ghi `closedAt` và kết luận nhánh của Orca (`deleted`/`preserved`/…), rồi `done → approved` như `approve`. Chỉ nhận `done`/`approved`/`cancelled`; worktree xoá lỗi được giữ lại để lần `close` sau thử tiếp, và exit ≠ 0 khi còn worktree lỗi. `--keep-branch` giữ nhánh local, `--dry-run` in lệnh mà không chạy và không lưu |
| `intec todo retry <id>` / `cancel <id>` / `unblock <id>` | `failed → ready`, `→ cancelled`, `blocked → ready` |
| `intec todo wait <id[,id]> [--timeout <s>] [--interval <s>] [--json]` | chặn tới khi các todo kết thúc, để bên điều phối (vd. mausbot) biết lúc nào giao bước tiếp. Mỗi lượt (mặc định 15 giây) đồng bộ trạng thái từ `orca-ide agent list` như `todo run` nhưng **không** giao việc. Exit `0` khi tất cả `done`/`approved`, `2` khi có mục `failed`/`cancelled`/`blocked`, `3` khi hết `--timeout` (mặc định không giới hạn), `4` khi có agent đang chờ bạn trả lời (`--ignore-input` để chờ tiếp). `--json` in một document `{outcome, items}` lúc kết thúc |

Worker hỏi lại giữa chừng thì dùng skill `/todo-inbox`: tìm worker đang chờ, chốt câu trả lời với người dùng, gửi bằng `intec todo reply`, và theo dõi tới khi xong bằng `intec todo wait` (exit `4` là có worker chờ).

### Verify lớp 1: `capacity:` + `verify:`

intec **không biết** Playwright, xunit hay `go test` là gì. Mỗi dự án tự khai năm câu lệnh trong
`~/.config/intec/projects.yaml`; intec chỉ chạy chúng trong worktree của worker, đọc exit code và
cân hạ tầng. Không có khối `verify:` thì bước verify bị bỏ qua hoàn toàn và queue chạy y như trước.

```yaml
version: 1
capacity:                 # trần của cả máy; thiếu khối này thì dùng đúng các mặc định dưới
  cpu_budget: 3           # >= 1, mặc định 3
  disk_floor_gb: 25       # >= 1, mặc định 25 — áp lên filesystem của DockerRootDir, KHÔNG phải /
  max_warm_stacks: 6      # >= 1, mặc định 6
  stack_idle_ttl: 90m     # 90m / 2h / số giây, mặc định 90m
  port_band: [3100, 3999] # start < end, mặc định [3100, 3999]
  agent_memory_budget_gb: 8  # trần RAM cho agent, mặc định 8, cho phép số lẻ
sessions:
  - name: fms-be
    cwd: /path/to/FMS.Application
    role: dev
    verify:
      kind: compose        # compose | process | none (bắt buộc)
      namespace: fms       # tiền tố QA_PROJECT; mặc định là tên dự án
      ports: { web: 3000, api: 3200 }  # slot s dùng base + s*10
      up: docker compose -f compose.qa.yml up -d
      health: curl -fsS localhost:$QA_PORT_web/healthz
      seed: npm run seed:qa            # được để trống
      test: npm run test:qa            # bắt buộc
      down: docker compose -f compose.qa.yml down -v
      cost: { cpu: 1, ram_mb: 512, disk_mb: 2048 }
      timeout: { up: 180s, seed: 25m, test: 25m }
      evidence: plans/reports/
      warm: true           # false ⇒ luôn `down` sau khi xong
```

Sáu biến môi trường được bơm vào **mỗi** câu lệnh, không thêm biến nào khác: `QA_PROJECT`
(`<namespace>-<slot>`), `QA_SLOT`, `QA_PORT_<tên>` cho từng port đã cấp, `QA_TODO`, `QA_WORKTREE`,
`QA_OUT` (thư mục tuyệt đối chứa `run.log`).

Cổng nhận dùng **một** hàm cho cả ba đường (`fillSlots`, `--now`, `todo send`):
`free_cpu = cpu_budget − Σ cost.cpu của verify đang chạy`; đĩa đo trên `docker info --format
'{{.DockerRootDir}}'` (máy này docker nằm ở `/mnt/data` nên không dùng con số của `/`); hết slot thì
todo ở lại `ready`, hết CPU/đĩa thì sang `verify-queued` và lượt `todo run` sau thử lại. `--now` xét
trước hàng đợi nhưng **không** vượt trần: muốn vượt thì tự nâng `maxParallel`.

Kết luận lấy từ exit code, không cần file `verdict.md`: `test` exit 0 ⇒ `passed`; exit khác 0 hoặc quá
`timeout.test` ⇒ `failed`; `up`/`health`/`seed` lỗi ⇒ `blocked`. Chỉ `passed` **và** `git status
--porcelain` rỗng (chỉ cho phép `?? plans/`) mới đưa todo sang `done`; worktree còn file chưa commit
thì `blocked` kèm số file. Review chỉ chạy sau khi verify `passed`.

`intec todo stack list` in container có nhãn `intec.qa=1` (chỉ những container này reaper mới được
chạm) và danh sách "nghi stack bỏ quên" theo tiền tố tên (`qa-`, `engstack-`, `fms-demo`, `fms-test`)
để người đọc tự quyết định.

### Báo lại chat openmausbot (`--notify-thread`)

Todo do bot openmausbot đặt vào queue thì báo lại đúng thread đã giao việc, để người dùng không phải hỏi lại:

```bash
intec todo add --brief-file <f> --project tms --notify-thread "$OMB_THREAD_ID"
```

Mỗi lượt `intec todo run` (kể cả lượt 90 giây của `intec web`) gom các thay đổi chưa báo theo
thread rồi gửi **đúng một tin** cho mỗi thread. Có ba loại sự kiện: `done`; `failed` (gồm
`failed`/`cancelled`/`blocked`); `ask` khi agent đang chờ người và có câu hỏi. Không báo lúc bắt
đầu chạy, và todo không có `notifyThread` thì không gửi gì. Tin đủ dữ kiện để bot báo lại mà không
phải đọc queue:

```text
[intec todo] #12 done · tms · branch todo/12-x · worktree /…/tms-12
#13 blocked: repo has no default branch
#14 cần trả lời: "Dùng Postgres hay SQLite?"
→ Nếu event là done/review-agreed và bạn là master phụ trách: kiểm handoff, push, tạo PR base dev gửi PO duyệt; KHÔNG approve/merge. Nếu failed/ask/review-blocked: dừng, không push, báo PO ngắn gọn. Bot khác: bỏ qua.
```

Đoạn cuối tin là một prompt một dòng sửa được trong `~/.config/intec/todos.yaml` ở `defaults.notifyPrompt`; thiếu, `null`, rỗng hoặc toàn khoảng trắng thì dùng đúng dòng mặc định ở ví dụ trên (master phụ trách mới hành động, bot khác bỏ qua, và không bao giờ approve/merge). Xoá giá trị là reset về mặc định, và mặc định không bị ghi ngược vào file khi chưa từng đặt. Giá trị nhiều dòng được gộp thành một dòng (mỗi khoảng trắng liên tiếp thành một dấu cách, xong trim); giá trị không phải chuỗi là lỗi cấu hình. Prompt tự đặt có thể dùng `{ids}`, `{count}`, `{event}`, `{state}`, `{project}`, `{name}`, `{branch}`, `{worktree}`, `{thread}`: render một lượt nên giá trị chèn vào không được quét lại placeholder, token lạ giữ nguyên nguyên văn, trường rỗng render thành rỗng; tin gộp nhiều todo nối các giá trị theo todo bằng `, ` và bỏ trường rỗng, riêng `{ids}` dạng `#1,#2`. `{event}` và `{state}` đều là loại sự kiện của tin (`done` / `failed` / `ask` / `review-agreed` / `review-blocked`), nên todo đã `done` mà review `blocked` render `review-blocked` chứ không phải `done`. Cố ý không có `{question}` hay `{error}` để chữ do agent sinh không lọt vào chỉ thị có thể push/mở PR. Footer sau render dài tối đa 1500 ký tự; quá thì cắt kèm `…`, không cắt giữa placeholder và không làm mất mệnh đề cấm approve/merge của mặc định. `POST /api/settings` cũng nhận `defaults.notifyPrompt` (chuỗi để đặt, `null` để xoá) qua đường patch defaults như `defaults.notifyThread`; chưa có ô nhập trên giao diện Cài đặt.

Chống trùng: mỗi sự kiện có khoá `done#<n>` / `failed#<n>` / `ask#<n>:<hash câu hỏi>`, trong đó
`<n>` là số lần `intec todo send`, và khoá chỉ được ghi vào `notified` **sau khi** `openmausbot send`
trả exit 0. `--send-id` là `intec-todo-<id>-done-r<n>` / `-failed-r<n>` / `-ask-r<n>-<hash6>`; tin gộp
nối các phần đã sắp xếp bằng `_` (`intec-todo-1-done-r0_2-failed-r0`), và nếu chuỗi vượt 80 ký tự thì
thay bằng `intec-todo-` + 16 hex của sha1. Mọi nhánh đều nằm trong `^[A-Za-z0-9_-]{16,80}$`, đúng
charset `openmausbot send --send-id` chấp nhận, nên bot không đăng hai lần dù lượt chạy chết giữa
chừng. Nhờ `<n>`, sau khi `intec todo send` đưa todo về `running` rồi `done` lần nữa thì vẫn có tin
báo mới.

Gửi lỗi (không tìm thấy CLI, exit khác 0, quá 60 giây) được ghi lại trên chính todo: `notifyError`
(lý do CLI trả về — stderr trước, stdout sau, **không** kèm command line, cắt ≤200 ký tự),
`notifyAttempts` (số lần lỗi liên tiếp) và `lastNotifyAt` (ISO, lần thử gần nhất); `notified` **không**
được ghi nên lượt sau gửi lại. Log của lượt chạy in một dòng `could not notify <thread>: <lý do>`
cho mỗi thread, và **chỉ khi** nội dung lỗi khác lần ghi trước (hoặc lần thử đầu), nên một lỗi cố định
không lặp mỗi 90 giây. Gửi thành công thì xoá `notifyError`/`notifyAttempts`, cập nhật
`lastNotifyAt` và log một dòng `notified #<id> -> <thread>`. Lượt chạy không bao giờ hỏng vì việc báo
tin. CLI được tìm theo thứ tự `OPENMAUSBOT_CLI_COMMAND`, `openmausbot` trên `PATH`, rồi
`~/.npm-global/bin/openmausbot` — service của `intec web` chạy không có `PATH` nên đặt biến này nếu
CLI nằm chỗ khác.

Kiểm tra nhanh đường báo chat mà không gửi tin thật:

```bash
intec todo notify-test --thread "$OMB_THREAD_ID"
```

Trạng thái notify cũng đọc được từ máy: `intec todo list --json` trả thêm `notifyThread`,
`notified`, `notifyError`, `notifyAttempts`, `lastNotifyAt`, còn bảng `intec todo list` hiện cột
`notify` với `!<số lần>` khi đang lỗi, và drawer trong `intec web` hiện cảnh báo kèm nội dung lỗi.
Năm trường này chỉ được ghi khi có giá trị, nên `todos.yaml` cũ vẫn đọc được và bản 0.9.0 vẫn đọc
được queue do bản mới ghi.

### Review hai phiên (`--review`)

Một todo có thể tự review kết quả trước khi bạn duyệt: **đúng hai phiên trong cùng worktree** — worker
(`main`) đã chạy xong và một **reviewer** mới — hai bên trao đổi mail qua intec tới khi reviewer
`verdict pass` và worker xác nhận. Không tạo worktree mới, không sinh phiên thứ ba.

```bash
# bật khi xếp việc; agent/model/effort lấy từ projects.yaml (review: → runner: → defaults)
intec todo add --brief-file brief.md --project fms-be --review

# chỉnh vòng và agent reviewer cho riêng todo này
intec todo add --brief-file brief.md --project fms-be --review --review-rounds 3 --review-agent pi

# chạy tay (bỏ qua điều kiện enabled, mở attempt mới) rồi xem lại cuộc trao đổi
intec todo review 25
intec todo show 25
```

Cấu hình chung nằm ở `queue.defaults.review` (`intec web` → Cài đặt → nhóm Review, hoặc sửa
`todos.yaml`; thiếu khối này thì mọi thứ như cũ). Model/agent/effort của reviewer ưu tiên
`review:` của dự án trong `projects.yaml`, rồi tới khối dưới đây:

```yaml
defaults:
  agent: pi
  model: litellm/...
  effort: high
  review:
    enabled: true     # mặc định tắt; chỉ --review (hoặc khối này) mới bật
    rounds: 4         # 1..10
    agent: pi         # mặc định: agent đã resolve của worker
    model: ...        # mặc định: model đã resolve của worker
    effort: high      # mặc định: effort đã resolve của worker
    turnTimeoutSeconds: 1800   # idle timeout mỗi lượt chờ một bên trả lời, 60..7200 (mặc định 1800); trần cứng 7200
    maxParallel: 2    # số review chạy song song, 1..10 (mặc định 2)
```

Mỗi lượt chờ là **idle timeout** theo tiến triển, không phải wall-clock cứng. Deadline chỉ được đẩy
lên khi **bên đang chờ** có hoạt động thật: file session của `pi` thêm entry `message` có text hoặc
`stopReason: "toolUse"` (không tính dòng `type: "custom"` hay entry chỉ có thinking), transcript Orca
đang `working`, hoặc màn hình terminal có dòng nội dung mới (repaint/spinner giữ nguyên nội dung
không tính). Mỗi lần như vậy `deadline = min(now + turnTimeoutSeconds, start + 7200s)`; chạm trần
cứng thì `blocked` với lý do `hard cap 7200s`. Giá trị cấu hình **dưới 600s** được giữ nguyên làm trần
cứng — đặt `--review-timeout 60` thì không bao giờ chờ quá 60s dù bên kia vẫn chạy. Per-todo ghi đè
bằng `reviewConfig`, và cờ `intec todo review <id> --review-timeout <giây>` ghi đè cho đúng lần chạy
đó. Giá trị ngoài 60..7200 hoặc không phải số nguyên làm `todos.yaml` báo lỗi ngay khi đọc queue,
không âm thầm quay về mặc định. Lỗi đọc thoáng qua (file đang rotate, CLI bận) được thử lại tối đa 3
lần liên tiếp trước khi `blocked`.

Phiên `pi` kết thúc lượt (`stopReason: "stop"`) mà thiếu khối `<intec-mail nonce="...">` được nhắc lại
đúng protocol tối đa **2 lần** vào chính terminal của nó (giữ nguyên nonce, vòng và attempt, không bắn
thêm notify); hết 2 lần vẫn thiếu thì `blocked` **ngay** với `without <intec-mail> after 2 reminders`,
không chờ hết idle timeout. `stopReason` là `aborted`/`error`/`length`, hoặc terminal đã đóng trước khi
nhắc được, cũng `blocked` ngay với lý do riêng. Bộ đếm nhắc reset theo từng vòng và từng attempt.

Attempt mới sau `blocked` vẫn launch reviewer sạch, nhưng prompt có thêm mục **Lịch sử từ các attempt
trước**: tối đa 6.000 ký tự (mới nhất trước, cắt thân mail chứ không cắt header `at`/`from`/`kind`/
`blocking`, nonce cũ bị ẩn) kèm nhãn cảnh báo rằng đó không phải kết luận hiện tại; protocol và nonce
hợp lệ của lượt này được in **sau** phần lịch sử. Toàn bộ `review.messages` của các attempt trước vẫn
nằm trong `todos.yaml` và `intec todo show <id>`.

Thứ tự ưu tiên: `review:` của dự án (`projects.yaml`) > `defaults.review` > giá trị đã resolve của
worker cho agent/model/effort; riêng `enabled`/`rounds` lấy từ `reviewConfig` per-todo > `defaults.review`
> mặc định cứng (tắt, 4 vòng). `--review-rounds` chỉ nhận 1..10; `--review=off` tắt khi defaults đang
bật; các cờ `--review-*` khác **không** tự bật review. `reviewConfig.model/effort/agent` còn trong
queue cũ bị bỏ qua (legacy).

Một vòng: reviewer đọc `git diff origin/dev...HEAD`, handoff trong `plans/reports/`, được chạy
build/test nhưng **chỉ đọc** (không sửa file, không commit/push, không đổi branch) → gửi `findings`
kèm số điểm chặn → worker sửa và trả lời (`fix`/`answer`) → reviewer kiểm lại. Kết thúc khi reviewer
gửi `verdict pass` **và** worker đã `answer` ⇒ `review.state = agreed`; chạm trần `rounds` ⇒
`blocked` kèm một dòng lý do để notify/PO xử lý, không tự retry ở lượt 90 giây (chạy tay bằng
`intec todo review <id>`).

Hai bên trả lời bằng đúng một khối mail; intec đọc khối đó rồi chuyển tiếp:

```text
<intec-mail kind="findings" blocking="2">
send-id còn '#', thiếu test độ dài
</intec-mail>
```

`kind` là `findings` (kèm `blocking`), `question`, `answer`, `fix` hoặc `verdict` (nội dung bắt đầu
bằng `pass`/`fail`). intec gửi bằng `orca terminal send` vào terminal của từng phiên và đọc reply
theo thứ tự: transcript Orca (`orca agent read`) khi agent có transcript → file session của pi
(`~/.pi/agent/sessions/--<worktree>--/*.jsonl`, file `.jsonl` mới nhất theo mtime, chỉ lấy lượt
assistant, đọc 2 MB/500 dòng cuối) → màn hình terminal (`orca terminal read --cursor`). Nhờ vậy
agent `pi` — thứ Orca không đọc được transcript (`agent_no_transcript`) và có lúc không render đủ
thẻ mail ra màn hình — vẫn trả lời được bình thường. Việc chọn file `.jsonl` của từng bên chỉ khớp
needle trong entry `message.role === "user"` (không khớp `toolResult`/`assistant`/`custom`, nên một
worker đọc `src/todos.ts` không bao giờ làm file của nó bị nhận nhầm là reviewer) và loại trừ file
đã nhận của bên đối diện bằng `excludeFiles`; chưa xác định được file thì tiếp tục chờ trong deadline
thay vì chốt vào file duy nhất, và lần chọn đầu tiên được giữ (sticky) suốt các vòng sau. `intec todo show <id>` in dòng
`↳ đọc jsonl|transcript|terminal:<nguồn> · trần <giây>s/lượt` để biết lần trước đọc từ đâu. Mỗi lần
ghi queue đều sau khi gửi xong và dưới `withLock`; lỗi launch/gửi/đọc ⇒ `review.state = blocked`
cộng một dòng log, lượt `todo run` không hỏng.

Vòng đời: `todo run` claim `review = { state: 'queued', attempt: n }` **trong** `todos.lock`, rồi spawn
`intec todo review <id> --attempt n` detached (stdout/stderr vào
`~/.local/state/intec/logs/review-<id>-<n>.log`) và trả về ngay, nên chu kỳ 90 giây của các dự án khác
không bị nghẽn. Lượt sau thu hồi claim nếu pid đã chết (hoặc `queued` quá 2 phút không có pid) → ghi
`blocked` kèm vài dòng cuối log. `agreed`/`blocked` là trạng thái cuối của `attempt`; mail/nonce cũ
khác attempt bị bỏ qua. `intec todo review <id>` (không `--attempt`) luôn mở `attempt + 1`; lệnh này
claim attempt dưới `todos.lock` rồi spawn child detached giống một lượt `todo run`, nên đóng terminal
không giết review — `--wait` mới chạy ngay trong tiến trình gọi.

Thông báo chat: khi `review.enabled`, todo `done` **không** bắn tin `done` sớm; tin đi khi review kết
thúc — `review agreed` hoặc `review blocked: <lý do>` — với `send-id` theo `attempt`
(`intec-todo-<id>-review-agreed-a<n>` / `-review-blocked-a<n>`). Không khởi động được review (thiếu
worktree/model, spawn lỗi) cũng được ghi `blocked` để có đúng một tin. Thread đích resolve lúc gửi
(`item.notifyThread` → `defaults.notifyThread`); sang attempt mới hoặc đổi thread thì tự re-arm
`notifyGaveUp`/`notifyAttempts`.

`defaults.review.enabled: false` là **công tắc tổng**: tắt ở queue thì không todo nào được review nữa,
kể cả todo còn `reviewConfig.enabled: true` từ trước (một todo `false` vẫn thắng queue `true`). Review
đang `queued`/`running` khi bị tắt được đóng về `idle`, child bị dừng bằng SIGTERM (chỉ khi
`/proc/<pid>/cmdline` đúng là `todo review <id>`, tránh pid bị tái dùng), lock review bị xoá, và todo
nhận đúng một tin `done`. Mỗi attempt ghi `review.pid` của tiến trình đang chạy và log review luôn có
dòng bắt đầu cùng từng vòng, nên log rỗng không còn là dấu hiệu mù mờ.

Giới hạn: không review todo đang `running`; mỗi todo một cuộc review tại một thời điểm (lock riêng);
không có `worktreePath` thì không review; reviewer chạy `--surface terminal` trong worktree của todo
nên cần model review cấu hình (`review.model` hoặc `defaults.review.model`/`runner.model`). Reviewer mở
terminal cùng agent trong cùng worktree, nên `review.reviewerTerminals` giữ mọi handle reviewer của các
attempt; tất cả bị loại khỏi danh sách terminal của worker (`send`, `reply`, chọn `main`), và khi mở
attempt mới intec đóng best-effort các terminal reviewer cũ trước khi launch reviewer mới (đóng lỗi chỉ
ghi log, không chặn review).

Cách giao dùng đúng lệnh Orca của skill: `worktree create --repo id:<id> --name <name> --no-parent` cho từng repo phụ (`--setup skip`, không agent), rồi repo chính kèm `--agent/--model/--effort/--prompt "/ak-cook\n\n<ghi chú chạy không người trông>\n\n<brief + worktree repo phụ>"`. Ghi chú đó dặn agent tự quyết, ghi giả định vào báo cáo, và chỉ dừng hỏi khi thật sự bị chặn; câu hỏi khi đó hiện ở `intec todo ask`. Giao xong khi `result.launch.prompt.outcome` là `handed-to-terminal` hoặc `journaled`; mất phản hồi thì replay đúng lệnh cũ với `--retry-launch <operationId>`; lỗi khác thì đánh `failed` kèm nguyên văn lỗi và không tự retry.

Slot chỉ đếm agent trong worktree do queue tạo. Agent đang `blocked`/`waiting` vẫn chiếm slot vì còn chờ người trả lời; mục đang chờ phụ thuộc thì không. Phụ thuộc `failed`/`cancelled` làm mục sau `blocked` cho tới khi `unblock`.

### Docker Preview tự build & Verify qua UI/API

> **CẢNH BÁO DỮ LIỆU TEST:** Mọi môi trường preview dùng cơ sở dữ liệu dùng chung là **dữ liệu test, không phải môi trường thật**. Dữ liệu được gắn tiền tố `ik<todo>r<vòng>-`; hệ thống chỉ seed và tuyệt đối không migrate/reset schema.

Dự án khai báo khối `preview:` trong `~/.config/intec/projects.yaml` được queue chạy trọn vòng tự build Docker cục bộ từ `git archive <head-sha>`: `worker → lint gate → docker buildx → start + Caddy HTTPS proxy → seed → smoke → AI tester (verdict.md) → review 2 phiên → rebase → push + PR Ready → CI`. Xem đặc tả đầy đủ tại [docs/previews.md](docs/previews.md), HTTP API tại [docs/api.md](docs/api.md), và skill onboarding [skills/ik-preview-onboarding/SKILL.md](skills/ik-preview-onboarding/SKILL.md).

**Điều kiện tiên quyết trên host (`intec-preview.slice` & `intec preview plan`):**
- Cài unit systemd `/etc/systemd/system/intec-preview.slice` (`MemoryHigh=9G`, `MemoryMax=10G`, `MemorySwapMax=0`, `CPUQuota=300%`) và cấu hình Docker dùng `systemd` cgroup driver (`--cgroup-parent=intec-preview.slice`). Nếu thiếu slice, `intec preview plan` sẽ in sẵn nội dung file unit để cài một lần bằng root (không tự `sudo`), và preview chạy ở chế độ `degraded`.
- Chạy `intec preview plan <repo>` trước khi bật `preview:` để kiểm tra port, `backendNetwork`, credential Mongo read-only, `/healthz` (với `apiOnly: true`), script `lint`/`typecheck`, và dọn xung đột cổng proxy cũ trên host mà không xoá dữ liệu DB.

#### Verify a task yourself (agent recipe)

Mọi agent hoặc PO đều có thể tự kiểm chứng lại preview đang chạy mà không cần mở worktree theo đúng 3 bước:

```bash
# 1. Gọi trực tiếp preview qua Caddy HTTPS proxy (basic auth 0600) và đọc header x-intec-image-digest
curl -fsS -i -u "$QA_USERNAME:$QA_PASSWORD" \
  "https://<tenant>.t<todo>.<previewBaseDomain>:9543/healthz"

# 2. Đọc chi tiết todo từ intec API (hoặc CLI cùng serializer) và verdict.md
curl -fsS -b cookies.txt "http://127.0.0.1:4317/api/todos/<todo>" | jq '{lifecycleState, preview}'
intec todo show <todo> --json | jq '{lifecycleState, preview}'
# Nếu truy cập được worktree: kiểm tra plans/reports/verdict.md

# 3. Đối chiếu header x-intec-image-digest ở bước 1 với preview.image_digest ở bước 2,
#    cùng lifecycleState và bằng chứng từng AC trong verdictSummary.
```

Ai giao việc định kỳ: `intec web` (kể cả khi chạy nền hoặc qua service) tự spawn một tiến trình con
`intec todo run` mỗi 90 giây, bỏ qua lượt nếu lượt trước chưa xong, và ghi output vào `web.log`.
Không cần timer systemd riêng, và lệnh này không chạy trong process dashboard nên Orca chậm cũng
không treo UI. Cài bằng `intec setup` hoặc `intec web service install` để có lượt chạy tự động;
muốn giao ngay thì vẫn gọi `intec todo run` hoặc `intec todo add --now`. Máy từng cài timer cũ thì
chạy `intec setup` một lần: setup gỡ unit cũ (nếu còn) rồi cài web service thay thế. Lưu ý `intec web`
giờ cũng giao việc, không chỉ hiển thị.

Worktree không bị xoá tự động: review, merge, rồi `intec todo close <id>` xoá worktree bằng Orca (lệnh này cũng duyệt luôn một todo `done`, nên `approve` chỉ còn cần khi muốn giữ worktree lại).

## Dashboard `intec web`

```bash
npm run build                    # CLI + extensions + frontend vào dist/web
intec web passwd                 # đặt mật khẩu (bắt buộc, kể cả khi chỉ chạy loopback)
intec web                        # foreground tại http://127.0.0.1:4317/
intec web start                  # chạy nền; trả về khi /healthz đã trả 200
intec web status | restart | logs [--lines 100] [--follow]
intec web stop                   # control endpoint, fallback SIGTERM; không còn process sót
intec web service install        # service tự khởi động (--dry-run để xem file/lệnh)
intec web service status | uninstall
intec web --host 0.0.0.0 --port 4400   # mở LAN, đổi port
```

`--home` đổi nơi đọc registry + queue + `runs/` + state web; agent pi do Orca khởi động luôn chạy
dưới `$HOME` thật, nên muốn thấy trạng thái agent thì dùng home thật. File per-máy:

| file | nội dung |
|---|---|
| `~/.config/intec/web.json` | hash mật khẩu (scrypt + salt) và secret ký cookie; quyền `0600` |
| `~/.local/state/intec/web.json` | state của tiến trình nền: `pid`, `port`, `host`, `mode`, `controlKey`, và `publicHosts` khi có `--public-host`; quyền `0600` |
| `~/.local/state/intec/web.log` | stdout/stderr của tiến trình nền (service cũng ghi vào đây) |
| `~/.local/state/intec/web.lock` | khoá `O_EXCL`: không bao giờ có hai instance cùng home |

### Đăng nhập

Mật khẩu **bắt buộc** kể cả trên loopback; chưa đặt thì `intec web` từ chối chạy và mọi API trả
401 kèm hướng dẫn. `intec web passwd` đọc mật khẩu từ TTY không echo (hoặc
`printf %s "$PW" | intec web passwd --password-stdin`); mật khẩu **không bao giờ** đi qua argv hay
URL. Mỗi lần đổi mật khẩu, `web.json` sinh secret mới nên toàn bộ phiên cũ bị thu hồi ngay.

Server render trang `/login` (form POST cùng origin), đặt cookie `intec_web_session`:
JWT HS256 tự ký bằng `node:crypto`, `HttpOnly`, `SameSite=Strict`, `Path=/`, hạn 7 ngày. Sai mật
khẩu bị giới hạn 5 lần/phút/IP (trong bộ nhớ, khởi động lại thì reset). Không còn token per-run hay
`?token=` trong URL; asset tĩnh (`/assets/*`, favicon) vẫn công khai nhưng chỉ sau khi Host hợp lệ.

Bảo vệ nhiều lớp, mỗi lớp trả lỗi riêng:

- **Host** phải nằm trong allowlist suy ra từ địa chỉ bind: `127.0.0.1` / `localhost` / `[::1]`, cộng
  địa chỉ LAN khi `--host` là IP cụ thể, hoặc mọi địa chỉ của máy + hostname khi bind `0.0.0.0` →
  chặn DNS rebinding.
- **Origin** của POST phải cùng origin (Origin vắng mặt thì bỏ qua, dùng cho curl).
- **Cookie** phiên hợp lệ; API không có cookie trả 401 JSON, trang HTML thì chuyển `/login`.

`--host` khác loopback in cảnh báo rõ: dashboard chạy HTTP **không mã hoá**, người trong mạng đọc
được traffic và trang đăng nhập — chỉ dùng trong mạng tin cậy. Port bận thì lệnh báo PID đang giữ
port (`lsof`/`ss`) và thoát, **không** tự tăng port.

API: `GET /healthz` (không cần auth, dùng để chờ start), `GET /login` + `POST /login`,
`POST /api/_control/shutdown` (chỉ nhận `x-intec-control` khớp key trong state file `0600`).

### `start` / `stop` / `status` / `logs`

`intec web start` spawn chính CLI ở chế độ foreground với `detached: true`, `windowsHide: true`,
stdout/stderr vào `web.log`, rồi `unref`; nó chỉ trả về khi `/healthz` trả 200 (timeout 15 giây, thất
bại thì in log cuối và kill child vừa spawn). `stop` gọi control endpoint để server `close()` sạch,
không phản hồi thì `SIGTERM`, cuối cùng `SIGKILL`; sau đó kiểm tra port đã free. `status` đối chiếu
pid + `/healthz` nên không báo "đang chạy" cho state file cũ.

Đã cài service thì `start`/`stop`/`status`/`restart` đi qua service manager, không kill thẳng process.

### Service tự khởi động

`intec web service install|uninstall|status [--dry-run]`; unit/task đều chạy `intec web`
foreground, ghi `INTEC_WEB_MODE=service`, kèm log vào `web.log` và chu kỳ 90 giây `intec todo run`
chạy như tiến trình con. Khi tìm thấy `orca-ide` lúc cài, unit ghi thêm
`ORCA_CLI_COMMAND=<đường dẫn tuyệt đối>` vì PATH của service thường thiếu `~/.local/bin`.
Tương tự, khi tìm thấy `pi` lúc cài (trên PATH hoặc ở `~/.bun/bin`, `~/.local/bin`), unit
ghi thêm `INTEC_PI_COMMAND=<đường dẫn tuyệt đối>` để combobox model refresh được; task Windows
không đặt được biến môi trường nên dashboard tự tìm pi ở các thư mục trên khi khởi động.
Unit đã cài trước bản này không tự đổi: chạy `intec web service install` (hoặc `intec setup`)
lại một lần để ghi `INTEC_PI_COMMAND` vào unit đang sống:

- **Linux**: `~/.config/systemd/user/intec-web.service`, `Restart=on-failure`, `RestartSec=5`,
  `KillMode=process`, `systemctl --user enable --now`. Cần `loginctl enable-linger $USER` nếu muốn sống sau logout.
- **Windows**: Task Scheduler task `intec web` tạo từ XML (`LogonTrigger`, `RestartOnFailure`,
  `MultipleInstancesPolicy=IgnoreNew`, `Hidden`), chạy bằng quyền user hiện tại. Khác biệt: restart
  tối thiểu ~1 phút (`RestartOnFailure` interval nhỏ nhất là `PT1M`), chỉ khởi động khi user đăng
  nhập, và `schtasks /create /xml` có thể cần shell Administrator tuỳ chính sách máy.

`--dry-run` in nguyên nội dung unit/XML cùng lệnh sẽ chạy, không ghi file, không gọi service
manager. Với `--home` khác home thật, lệnh chỉ ghi file và bỏ qua service manager (dùng để thử).

`KillMode=process` (systemd): mặc định systemd dừng cả cgroup, nên `intec web stop|restart|service
uninstall` từng giết luôn `intec todo review` đang chạy trong cùng service và đẩy todo sang
`blocked`. Với `KillMode=process` chỉ tiến trình dashboard bị dừng (review đang chạy tiếp tục và tự
chốt kết quả). Task Scheduler (`schtasks /end`) không có tuỳ chọn
tương đương nên vẫn dừng cả cây tiến trình của job.

Nâng cấp có thể thêm directive vào unit (ví dụ `KillMode=process`). `intec web restart` và
`intec web service install` bổ sung directive còn thiếu vào đúng file đang cài (giữ nguyên
`--port`, `--host`, `--public-host`, `--home` đã ghi lúc cài) rồi `systemctl --user daemon-reload`,
nên sau khi nâng cấp chỉ cần chạy `intec web restart` một lần là unit trên máy được cập nhật, không
phải gỡ rồi cài lại. Thay đổi lớn hơn nội dung một directive thì vẫn dùng
`intec web service install ...` với đúng cờ cũ.

Xem RAM thật của tiến trình dashboard (byte; vài chục MB là bình thường, hàng trăm MB kèm client
chậm nghĩa là có bất thường):

```bash
systemctl --user show intec-web.service -p MemoryCurrent
```

Khung SSE chỉ được gửi khi dữ liệu thật đổi, nên dashboard không còn đẩy lại toàn bộ snapshot mỗi
5 giây: nhãn thời gian trong sidebar là **lần dữ liệu đổi cuối**, không phải nhịp poll. Một client
đọc chậm (proxy, tab bị treo) chỉ được giữ tối đa một khung — khung mới thay khung cũ — và client
còn kẹt sau khoảng hai khung (~10 giây) bị ngắt kèm dòng log `sse: ngắt client đọc chậm`; trình
duyệt tự kết nối lại và nhận snapshot mới, còn RAM của tiến trình thì không phình theo thời gian.

### Mở qua HTTPS tunnel (`--public-host`) và cài PWA

PWA chỉ cài được trên HTTPS hoặc `localhost`. Mở `intec web` qua Cloudflare Tunnel thì phải khai báo
đúng hostname mà tunnel gửi trong header `Host`:

```bash
intec web service install --public-host intec.example.com   # ghi hostname vào unit
intec web restart                                           # hoặc foreground: intec web --public-host intec.example.com
```

- `--public-host <host>` nhận `host` hoặc `host:port` và lặp lại được (`--public-host a --public-host b`).
  Chỉ chấp nhận tên miền ASCII hoặc IPv4; giá trị có scheme (`https://`), path, query, IPv6 hay ký tự lạ
  bị từ chối ngay khi chạy lệnh, trước khi spawn tiến trình hay ghi file service.
- `:443` là cổng mặc định nên `intec.example.com` và `intec.example.com:443` là một; cổng khác
  (`:8443`) phải khớp đúng, và dấu chấm cuối host được bỏ qua khi so sánh.
- Host lạ vẫn bị chặn `403`: allowlist công khai chỉ chứa đúng những authority đã khai, không phải wildcard.
- Đã cài service mà chạy `intec web start|restart --public-host ...` sẽ báo lỗi và yêu cầu chạy lại
  `intec web service install --public-host ...`, vì danh sách nằm trong file service chứ không trong tiến trình.
- `restart` không truyền cờ sẽ giữ nguyên danh sách public host đang chạy (đọc từ state file).
- Banner khởi động và `intec web status` in thêm dòng `công khai: https://<authority>/`.

Chỉ dùng **named tunnel với hostname cố định** (`cloudflared tunnel route dns ...`). Quick tunnel
`*.trycloudflare.com` đổi hostname mỗi lần chạy nên origin, cookie và cache PWA đều lệch.

Lưu ý Cloudflare:

- Tắt Rocket Loader và Email Obfuscation cho hostname này, nếu không CSP của dashboard sẽ vỡ.
- Bật Cloudflare Access thì `manifest.webmanifest`, `sw.js`, `icons/*` cũng phải qua Access; trình duyệt
  không tự đăng nhập Access khi tải lại trong nền, nên PWA có thể hiện trang đăng nhập của Cloudflare.
- Rate-limit đăng nhập (5 lần/phút) chia chung một bucket khi mọi request đi qua tunnel; phơi ra internet
  dài hạn thì nên bật WAF hoặc Access.
- Cookie chỉ có `Secure` khi đăng nhập qua public host (`https`); `http://127.0.0.1:4317` giữ cookie không
  `Secure`. Hai origin là hai phiên độc lập, nên cài PWA từ đúng origin HTTPS.
- `/healthz` và `/api/_control/shutdown` **không** đi qua tunnel (trả `403`), để tunnel không thể tắt
  tiến trình hay đọc `pid`.

Cài PWA: mở `https://<public-host>/` bằng Chrome hoặc Edge để thấy banner `Cài ứng dụng` dưới header
(hoặc mục `Cài ứng dụng` trong trang Cài đặt); trên iPhone mở Safari, chạm `Chia sẻ` rồi
`Thêm vào Màn hình chính`. `/login`, `/manifest.webmanifest`, `/sw.js`, `/offline.html` và bộ icon tải
được trước khi đăng nhập nhưng vẫn phải đúng Host; Service Worker chỉ đăng ký trong SPA sau khi đăng
nhập, và chỉ trên HTTPS hoặc `localhost`. Khi mất mạng, điều hướng trả `/offline.html` (không cache
HTML hay `/api/*`).

| API | việc |
|---|---|
| `GET /api/state` | một snapshot: settings, projects, gợi ý repo Orca, todos + `run`, lỗi Orca/queue |
| `GET /api/state?fields=…` | chỉ trả các trường được chọn trong `generatedAt, settings, projects, suggestions, todos, brokenRuns, errors, runner`; tên không khớp → `400` kèm danh sách `allowed`; shape mặc định của `/api/state` không đổi |
| `GET /api/state?view=todos` | `{ generatedAt, todos }` rút gọn: `id, name, projects, state, attention, review.state, notify.error, updatedAt` |
| `GET /api/todos/<id>.md` | Markdown một todo: trạng thái (kèm lý do cần chú ý), nhánh/worktree, model/effort/agent, mốc tạo–bắt đầu–kết thúc, notify, mail review, handoff trong worktree, lỗi (cắt ≤500 ký tự); `404` khi không có todo |
| `GET /?format=md` | Markdown bảng todo theo đúng `filter`/`project`/`q`/`sort`/`dir` của trang (không cần JS); `?format=json` trả `{ generatedAt, todos }` rút gọn cùng bộ lọc |
| `GET /llms.txt` | mô tả endpoint cho agent: Endpoints, Actions, Events, Formats |
| `GET /api/events` | SSE; chỉ poll `orca agent list` (~5 giây) khi còn client, đẩy snapshot khi đổi; stream này phát thêm event có tên `capacity` (tối đa mỗi 5 giây) |
| `GET /api/capacity` | RAM của máy và của từng agent: `{ schemaVersion: "1", generatedAt, host {totalMb, availableMb, psiSome10}, agents [{todoId, agent, model, rssMb, estimateMb, source, state}], budget {agentMemoryBudgetMb, reservedMb} }`; chỉ đọc, không lộ đường dẫn hay command line |
| `GET /api/models[?refresh=1]`, `POST /api/models/refresh` | catalogue từ `pi --list-models`, cache 6 giờ |
| `POST /api/projects` | `{mode:"orca"}` hoặc `{mode:"path"}`: kiểm git repo, `orca repo add` nếu Orca chưa biết, rồi ghi `projects.yaml` |
| `POST /api/projects/config` | `{name, runner?:{agent?,model?,effort?}|null, review?:{…}|null}`: patch một phần vào `projects.yaml`, giữ comment/khoá khác, rồi phát SSE; project không tồn tại → `400` |
| `POST /api/projects/remove` | xoá alias khỏi registry (không đụng queue/worktree) |
| `POST /api/todos/<id>/approve\|cancel\|retry` | đúng ba thao tác của queue; web **không** tạo todo |
| `POST /api/todos/<id>/send` | `{text}`: giao thêm việc cho todo `done`/`failed`; server spawn `intec todo send <id> --text-file -` trong tiến trình con (Orca đồng bộ + `--wait-submit` không được chặn dashboard), trả `200 {ok:true}` hoặc `400` kèm output lỗi của con |
| `POST /api/settings` | `maxParallel` + `defaults` + `timer` (`{ intervalSeconds?, window? }`, `null` để xoá một trường hoặc cả khối `timer: null`); runner bị khoá ở `pi` |

Cho agent đọc: `/llms.txt` liệt kê cả bốn action `POST /api/todos/<id>/approve|cancel|retry|send`
(kèm body `{text}` của `send`), schema `GET /api/events` (SSE, event mặc định `message`, mỗi khung
một snapshot JSON, thêm event `capacity`) và các format ở trên. `?fields=` trả `400 { ok:false,
error, allowed }` khi không có
tên nào khớp, để agent biết ngay thay vì nhận `{}`; gửi cả `view=todos` và `fields` thì `view=todos`
thắng. `/api/todos/<id>.md` là đường ngắn nhất để một agent hiểu
một todo: đọc xong là biết trạng thái, chỗ worktree, model đang chạy, mail review và handoff đã có.
Mọi endpoint mới đều nằm sau phiên đăng nhập như cũ và không in secret/cookie.

Giao diện: trang mặc định "Cần bạn xử lý" (agent chờ, todo `done` chờ duyệt, `failed`/`blocked`,
thiếu báo cáo, nhãn "có thể treo" khi đang chạy mà hoạt động cuối quá 10 phút) và "Đang chạy" bên
dưới; sidebar có Todos / Dự án / Cài đặt, góc trên hiện đúng host đang mở. Trạng thái luôn là icon +
chữ + màu. Bấm một dòng mở drawer: checklist pi-todo, token/context, báo cáo markdown,
brief. Todo `done`/`failed` còn worktree có thêm ô "Giao thêm việc": gửi yêu cầu mới rồi theo dõi lại như một lượt chạy, kèm lịch sử các lần gửi (`followUps`).

Số liệu trên dashboard lấy từ **một** hàm đếm (`web/src/lib/dashboard.ts`), dùng chung cho badge
sidebar, thẻ đếm ở trang chủ và chip lọc: bốn chip trạng thái rời nhau và cộng lại đúng bằng tổng todo
—`Đang chạy` (ready/dispatching/running), `Chờ duyệt` (`done`), `Lỗi / bị chặn` (`failed`, `blocked`,
thiếu báo cáo), `Đã đóng` (`approved`, `cancelled`). Badge sidebar chỉ còn "Cần bạn xử lý" = số dòng
mà trang chủ liệt kê dưới mục cùng tên.

Bảng todo: cột Model rút gọn (bỏ tiền tố provider, `title` giữ ref đầy đủ), thêm cột `Review`
(`agreed`/`blocked`/`idle`) và `Chạy` (thời lượng `startedAt` → hoạt động cuối). Header `#`, `Cập nhật`,
`Trạng thái` bấm được để sắp xếp; `sort`/`dir` nằm trong URL như `filter`/`project`/`q` nên tải lại hay
chia sẻ link vẫn giữ nguyên thứ tự. Mỗi hàng nhận focus (`Tab`), `Enter`/`Space` mở drawer, `Esc`
đóng và focus trả về đúng hàng vừa mở. Drawer có khối "Liên kết & lệnh": mã Jira tìm trong tên/branch
(`IK-3`), PR nếu run báo, đường dẫn `plans/reports/handoff-*.md`, và nút chép branch, worktree,
`intec todo approve|show <id>`.

Cột checkbox cho phép chọn nhiều todo rồi `Duyệt (n)` / `Huỷ (n)` / `Retry (n)`: có hộp xác nhận,
gọi đúng API hiện có lần lượt từng todo, toast kết quả từng cái, xong thì bỏ chọn. Todo không hợp lệ
với thao tác đó bị bỏ qua và được báo rõ. Trang Cài đặt dùng switch cho Review ("Đang bật"/"Đang tắt"),
hiện "Đã lưu" cùng nút "Hoàn tác" sau khi lưu, và có trường `defaults.notifyThread` (để trống = không
báo) mà `intec todo add` dùng khi không truyền `--notify-thread`.

## Các extension pi

| extension | việc |
|---|---|
| `intec-status` | ghi `runs/<todoId>.json` (phase, model thực tế, token, checklist, hoạt động cuối); ngoài worktree của todo thì no-op; không gọi HTTP |
| `intec-compact` | nén phiên sớm khi context vượt trần tuyệt đối `min(300000, contextWindow - 32000)` tại ranh giới run đã settle, cooldown 32k token sau mỗi lần nén; `INTEC_COMPACT=off` để tắt |

Cả hai nằm trong `kit.manifest.json` với `type: extension`, `targets: ["pi"]`, nên `intec install`
copy vào `~/.pi/agent/extensions/<tên>/index.ts`. Kiểm trước khi cài:

```bash
intec install --dry-run --agent pi     # thấy dòng extension intec-status / intec-compact
```

`intec-status` cần `INTEC_HOME` (không bắt buộc) khi bạn muốn chúng đọc/ghi ở home khác.

`intec-compact` chỉ dùng env `INTEC_COMPACT` (`off` = tắt, mặc định bật) và không đọc/ghi file cấu hình nào.
Ngưỡng trần, cách đổi `CAP`/`FLOOR`, cooldown và quan hệ với `compaction.reserveTokens`,
`compaction.modelOverrides`, `compaction.keepRecentTokens` nằm ở [docs/context-compaction.md](docs/context-compaction.md).

## Gói pi

Extension cài bằng npm không phải resource của kit (không có path trong kit, không có lockfile, không bao giờ bị prune), nên chúng được khai báo riêng ở khoá `piPackages` trong `kit.manifest.json`:

```json
"piPackages": [
  "npm:pi-web-access",
  { "source": "npm:pi-powerline-footer", "extensions": [] },
  "npm:pi-smart-fetch@0.3.23"
]
```

- Chuỗi thường: cài bản mới nhất, coi như đã cài khi máy có bất kỳ bản nào (so theo tên, bỏ version).
- Object `{ source, extensions: [] }`: dạng pi ghi vào `settings.json` khi bạn tắt bớt extension của gói. Máy nào đã ở dạng này thì kit giữ nguyên, không so version, không ghi lại.
- `@0.3.23`: ghim đúng bản. Bản cài khác đi → `version-drift`, lần `install` sau cài lại đúng bản ghim. `@^1` / `@latest` là range, bản nào cũng hợp lệ.

`intec install` chỉ cài gói máy còn thiếu: mỗi gói một lần `pi install --agent-dir <harness root> <source>`, bỏ qua gói đã có, in bảng `pi packages` (`status` + `action` + `note`) trước khi cài. `--dry-run` chỉ in bảng với `would-install`, không gọi `pi`.

intec **không bao giờ ghi `settings.json`**: chỉ `pi install` sửa file đó, nên theme, model, skill filter hay thinking budget của máy không bị kit ghi đè. Thiếu `pi` trên PATH thì bảng ghi `blocked` kèm lệnh cài và lần chạy đó không fail; gói cài lỗi thì ghi `failed` kèm dòng stderr cuối và `intec install` thoát khác 0.

`intec status --agent pi` in đúng bảng đó ở dạng chỉ đọc, để thấy lệch trước khi cài; `intec list` in các gói đã khai báo cùng `state` (`plain`, `filtered`, `pinned <version>`).

## Eval live

`npm run eval:live` chạy tay trên máy có Orca + pi thật: tạo git repo fixture trong thư mục tạm,
đăng ký Orca, thêm dự án qua web API, xếp một todo, để pi chạy, rồi kiểm worktree, runs file, web
API và thao tác approve. In PASS/FAIL từng bước và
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
  ],
  "piPackages": ["npm:pi-web-access"]
}
```

- `targets` vắng mặt = apply cho mọi agent.
- `installAs` đổi tên thư mục đích (dùng khi agent cần tên khác source).
- Resource `agent`/`rule` hiện chỉ map được vào harness có thư mục tương ứng (pi, omp; claude chỉ `agents/`); codex hiện chỉ hỗ trợ `skill` (sub-agent codex đăng ký qua TOML config, không phải file drop). Resource `extension` chỉ map vào pi/omp (`extensions/`); với codex/claude nó bị skip "unsupported", không phải lỗi.
- `piPackages` (tuỳ chọn) chỉ áp cho pi — `omp`/`codex`/`claude` không có bề mặt npm tương ứng nên không có mục gói. Vắng khoá = không khai báo gói nào. Mục từng gói nhận chuỗi hoặc object `{ source, extensions }`; key lạ trong object bị từ chối để lỗi gõ `extensions` không bị bỏ qua im lặng.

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

## MCP server

`intec mcp` chạy MCP server qua stdio để agent điều khiển hàng đợi todo. Tools: `project_list`, `todo_list`, `todo_show`, `todo_ask`, `todo_add`, `todo_reply`, `todo_send`, `todo_cancel`, `todo_close`. Mỗi tool gọi lại CLI `intec ... --json`, nên kết quả trùng lệnh tay. `todo_close` xoá worktree của todo đã xong; `force: true` xoá luôn thay đổi chưa commit (mất phần việc đó), `keepBranch: true` giữ nhánh local.

Đăng ký (ví dụ Claude Code): `claude mcp add intec -- intec mcp`. CLI không tự sửa cấu hình MCP của agent.

### MCP qua HTTP và token

Agent không cùng máy (hoặc qua tunnel) dùng endpoint `POST /mcp` của `intec web`, xác thực bằng `Authorization: Bearer <token>`. Cookie phiên không dùng được ở `/mcp`.

- Lấy token ở dashboard: **Cài đặt > MCP > Tạo token**, hoặc `intec mcp token create --label <tên>`. Token chỉ hiện một lần; `~/.config/intec/mcp-tokens.json` (0600) chỉ giữ sha256.
- `intec mcp token list` xem token, `intec mcp token revoke <id>` thu hồi.
- Ví dụ: `claude mcp add --transport http intec http://127.0.0.1:4317/mcp --header "Authorization: Bearer <token>"`.
- Host/Origin vẫn được kiểm như phần còn lại của dashboard; qua tunnel phải khai `--public-host`.
