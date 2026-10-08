---
name: vt-git
description: "Git commit / push / GitLab MR workflow cho mọi repo của vif (GitLab self-hosted git.vietinfo.tech). Ba flag: --br (tạo branch mới từ change), --cm (luôn commit trực tiếp tại branch hiện tại), --pr <branch> (commit tại branch hiện tại + push + tạo Merge Request vào đúng <branch> đích — BẮT BUỘC truyền branch, KHÔNG hỏi lại user, KHÔNG tự suy đoán default). Tuân thủ Conventional Commits, commits nguyên tử, không lẫn file 'linh tinh'. Triggers on: git commit, cm, cp, pr, push, merge request, glab, tạo PR, commit và push, --br, --cm, --pr."
---

# Git Workflow — --br / --cm / --pr <branch>

Workflow git có hệ thống cho mọi repo của vif (GitLab self-hosted `git.vietinfo.tech`, merge-commit style). Ba flag (`--pr` bắt buộc kèm branch đích):

| Flag | Ý nghĩa | Kết quả |
|------|---------|---------|
| `--br` | **Branch** — tạo branch mới từ change, đặt tên theo change | branch mới, KHÔNG commit |
| `--cm` | **Commit** — commit trực tiếp tại branch hiện tại | 1 commit nguyên tử trên branch |
| `--pr <branch>` | **Pull Request** — tạo branch + commit + push + tạo MR vào **`<branch>` do user chỉ định** | commit + push + MR URL |

## Khám phá repo (chạy đầu tiên)

Không hardcode repo. Đọc từ remote hiện tại:

```bash
git remote get-url origin        # vd https://git.vietinfo.tech:8443/dtc/iam-service.git
git branch --show-current        # branch hiện tại
git remote show origin           # default branch (HEAD) + remote branches
```

- **Host GitLab**: trích từ remote URL. Nếu có port (vd `git.vietinfo.tech:8443`) → dùng nguyên chuỗi có port cho glab (xem "Debug glab").
- **Branch chính (base)**: ưu tiên `dev` > `master` > `main` theo thứ tự tồn tại trên remote. Nếu đang ở branch feature → base từ đó.
- **Flow merge**: mặc định `br → dev → master` (2 tầng). Nếu repo không có `dev` → `br → master` trực tiếp. KHÔNG merge `br` thẳng vào branch chính khi có tầng trung gian. Flow này CHỈ dùng khi tạo branch base (mục 4) — KHÔNG dùng để suy ra target của `--pr`.
- **Merge style**: mặc định merge-commit (không squash) trừ khi user yêu cầu. Kiểm tra `git log` xem repo dùng squash hay merge-commit rồi theo.

## Nguyên tắc cốt lõi

### 1. Nguyên tắc branch & commit
- Khi muốn tạo branch mới từ thay đổi: dùng `--br`.
- Khi dùng `--cm`: **luôn commit trực tiếp tại branch hiện tại** mà không cần hỏi lại hay tự động chuyển/tạo branch mới.

### 2. Commit nguyên tử — KHÔNG lẫn "linh tinh"
- Một commit = một mục đích logic (một feature slice, một fix, một chore).
- **Tách** các thay đổi không liên quan thành commit riêng. Ví dụ: đang làm `feat: X` mà format lại config → thành 2 commit (`feat:` + `style:`), không gộp.
- Chỉ stage **chính xác** file thuộc về commit đó — dùng `git add <path>` tường minh, **không** `git add .` / `git add -A` mù quáng.
- Loại trừ cruft: file build artifact (`bin/`, `obj/`, `node_modules/`, `dist/`, `build/`), file tạm (`*.swp`, `*.orig`), log, `.DS_Store`. Chúng phải ở `.gitignore`; nếu lọt vào staged → unstage ngay.

### 3. Conventional Commits
Format: `<type>: <description>`

| type | dùng khi |
|------|----------|
| `feat` | feature mới |
| `fix` | sửa bug |
| `refactor` | đổi code không đổi behavior |
| `perf` | tối ưu hiệu năng |
| `docs` | tài liệu, CLAUDE.md, ADR, vault |
| `test` | thêm/sửa test |
| `chore` | tooling, Makefile, CI, script dev |
| `ci` | CI config |
| `style` | format, config (không đổi logic) |

Description: viết thường sau dấu `:`, imperative mood (tiếng Anh) hoặc tóm tắt ngắn gọn. ≤ 72 ký tự ở subject line. Nếu repo có quy ước riêng (vd `feat: FR-NN <Domain>`) → theo repo.

### 4. Branch & PR
- Branch feature: `feat/<slug>`, `fix/<slug>`, `chore/<slug>` (kebab-case, mô tả ngắn gọn change).
- **KHÔNG commit thẳng lên branch chính** khi làm feature — tạo branch trước (xem `--br`/`--cm`/`--pr <branch>`).
- **Thứ tự ưu tiên base branch khi tạo branch mới: `br` > `dev` > `master` > `main`.** Nếu đang ở branch feature (`br`) → base từ đó; nếu không → base từ `dev`; chỉ base từ `master`/`main` khi không có `dev`.
- **Flow merge 2 tầng: `br` → `dev` → `master`.** Branch feature (`br`) merge vào `dev` trước; sau đó `dev` merge vào `master`. KHÔNG merge `br` thẳng vào `master`. Repo không có `dev` → `br → master` trực tiếp. **`--pr <branch>` dùng ĐÚNG `<branch>` đó làm target, không áp flow mặc định.**
- Repo dùng **merge-commit** mặc định — KHÔNG squash khi merge MR trừ khi user yêu cầu.

### 5. Tiền điều kiện / trạng thái cần check trước
- **Build check**: nếu commit chạm code cần build (`.cs`, `.ts`, `.go`, `.py`...) → chạy build/lint của repo đó, phải xanh trước khi commit. Nếu repo có pre-commit hook (`.githooks/pre-commit`, `core.hooksPath`) → đảm bảo đã set.
- `glab auth status` phải `✓` cho host GitLab của repo. Nếu token expired → báo user chạy `glab auth login` (interactive, user tự chạy trong prompt với `! glab auth login`).

### 6. Minh bạch — cho user thấy cái gì thay đổi
Sau mỗi lệnh, tóm tắt ngắn:
- Files đã stage/commit (path + dòng +/-).
- Commit hash + subject.
- (--cm) branch hiện tại.
- (--pr `<branch>`) MR URL + source → target branch + title.

---

## Lệnh `--br` — Tạo branch

### Bước
1. **Quan sát trạng thái**
   ```bash
   git status --short
   git diff            # unstaged
   git branch --show-current
   ```
2. **Xác định tên branch** từ change:
   - Đọc diff, suy ra loại change (`feat`/`fix`/`chore`/`refactor`/`docs`/`test`).
   - Đặt tên theo quy ước mục 4: `feat/<slug>`, `fix/<slug>`, `chore/<slug>`.
   - Slug: kebab-case, mô tả ngắn gọn change (vd `feat/auth`, `fix/token-refresh-null`).
3. **Tạo branch** (từ branch hiện tại, thường `dev`):
   ```bash
   git checkout -b <branch-name>
   ```
4. **Báo cáo**: branch mới + base branch + change sẽ nằm trên đó. KHÔNG commit.

### Lưu ý
- Nếu đã ở branch feature (không phải branch chính) → báo "đã ở branch X", không tạo mới trừ khi user yêu cầu.
- `--br` chỉ tạo branch, không stage, không commit.

---

## Lệnh `--cm` — Commit (luôn commit tại branch hiện tại)

### Bước
1. **Quan sát trạng thái**
   ```bash
   git status --short
   git diff            # unstaged
   git diff --cached   # đã staged (nếu có)
   git branch --show-current
   ```
2. **Branch thực thi**: Luôn commit trực tiếp trên branch hiện tại (`git branch --show-current`), không tự động chuyển branch hay hỏi lại.
3. **Kiểm tra pre-flight** (nếu chạm code cần build): chạy build/lint của repo → phải xanh. Nếu đỏ → dừng, báo user sửa build trước, KHÔNG commit code lỗi.
4. **Phân nhóm thay đổi** — đọc diff, quyết định có cần tách thành nhiều commit không:
   - Nếu tất cả thay đổi cùng phục vụ 1 mục đích → 1 commit.
   - Nếu có nhóm file "linh tinh" (format, chore kèm feature) → tách: commit feature trước, chore/style sau.
5. **Stage chính xác** — `git add <path1> <path2> ...`, KHÔNG `git add -A`.
   - Loại cruft: kiểm tra `git status --short` không có `bin/` `obj/` `node_modules/` `*.orig` v.v. trong staged. Nếu có → `git restore --staged <path>`.
6. **Soạn commit message** — theo Conventional Commits (mục 3). Nếu repo có quy ước feature (vd FR) → theo repo.
7. **Commit**
   ```bash
   git commit -m "<type>: <subject>"
   # hoặc multi-line:
   git commit -m "<type>: <subject>" -m "<body chi tiết (tuỳ chọn)>"
   ```
   Pre-commit hook (nếu có) tự format + re-stage. Nếu hook báo có thay đổi sau re-stage → commit vẫn thành công; diffextra là do format.
8. **Báo cáo**: in ra `git show --stat HEAD` (hash, subject, file list + +/-) + branch hiện tại.

### Lưu ý
- Nếu working tree clean → báo "Không có gì để commit", KHÔNG tạo empty commit.
- `--cm` KHÔNG push. Muốn push → dùng `--pr <branch>` hoặc push tay.

---

## Lệnh `--pr <branch>` — Commit + Push + GitLab Merge Request

### Bước
1. **Bắt buộc có `<branch>`** — `--pr` thiếu branch đích là **lỗi tham số**: dừng ngay, yêu cầu user gọi lại kèm branch (vd `--pr dev`). KHÔNG hỏi lại kiểu "merge vào branch nào?", KHÔNG tự chọn `dev`/`master`/`main`, KHÔNG suy đoán từ branch hiện tại hay từ flow 2 tầng. Branch đích là input do user cấp, không phải thứ để đi hỏi.
   - `<branch>` không tồn tại trên remote → dừng, báo user (gợi ý `git remote show origin`), KHÔNG tạo MR vào branch không tồn tại, KHÔNG fallback sang branch khác.
2. Thực hiện commit trên branch hiện tại tương tự `--cm` (build check → stage → commit).
3. **Push**
   ```bash
   git push -u origin HEAD
   ```
   Dùng `HEAD` để đẩy branch hiện tại đúng tên, `-u` set upstream cho lần đầu.
4. **Check glab auth**
   ```bash
   glab auth status
   ```
   - Nếu `✓` cho host GitLab của repo → tiếp tục.
   - Nếu token expired / 401 → **dừng**, báo user chạy `! glab auth login` (interactive, tự nhập token). KHÔNG cố tạo MR khi chưa auth.
5. **Thu thập thông tin cho MR**
   - Source branch: `git branch --show-current`.
   - Target branch: **`<branch>` user truyền vào `--pr`**. Không default, không fallback.
   - Title: dùng commit subject đầu tiên (hoặc tổng hợp nếu nhiều commit).
   - Description: tóm tắt thay đổi từ `git log <branch>..HEAD --oneline` + `git diff <branch>...HEAD --stat` (`<branch>` = target user truyền vào `--pr`).
6. **Tạo MR**
   ```bash
   BRANCH="<branch>"   # branch đích user truyền vào --pr
   glab mr create \
     --source-branch "$(git branch --show-current)" \
     --target-branch "$BRANCH" \
     --title "<title>" \
     --description "<description markdown>" \
     --remove-source-branch=false \
     --squash-before-merge=false \
     --yes
   ```
   - `--squash-before-merge=false`: repo dùng merge-commit (giữ history feature). Đổi thành `true` chỉ khi user yêu cầu hoặc repo dùng squash.
   - `--remove-source-branch=false`: giữ branch sau merge mặc định; set `true` nếu user muốn tự xoá.
   - Nếu dự án có MR template (`.gitlab/merge_request_templates/`) → `glab` tự dùng; không thì description tự viết.
7. **Báo cáo**: MR URL (glab in ra `!<id> <title> (<url>)`), source → target, số commit trong MR, file stat.

### Mô tả MR gợi ý (markdown)
```markdown
## Tóm tắt
<1-2 câu mô tả mục đích>

## Thay đổi
- <bullet điểm chính, trích từ commit subjects>

## Checklist
- [x] build/lint xanh
- [x] commit nguyên tử, Conventional Commits
- [ ] test (nếu áp dụng)
```

### Lưu ý
- KHÔNG set `--auto-merge` / tự merge — để user review rồi merge tay trên GitLab UI.
- Nếu MR đã tồn tại cho branch này → `glab` báo lỗi "merge request already exists"; lúc đó báo user URL MR hiện có (`glab mr list --source-branch <branch>`) thay vì tạo mới.
- Nếu push bị reject (remote ahead) → KHÔNG `--force` mặc định. Pull rebase trước: `git pull --rebase origin <branch>` rồi push lại. Chỉ force khi user yêu cầu và branch là cá nhân (không share).
- KHÔNG chạy `--pr` mà không có `<branch>`; KHÔNG hỏi lại user "merge vào branch nào" — thiếu thì báo lỗi tham số và chờ user gọi lại.

---

## Quick reference — lỗi thường gặp

| Triệu chứng | Nguyên nhân | Xử lý |
|-------------|-------------|-------|
| pre-commit hook sửa file rồi commit vẫn OK | hook format + re-stage | bình thường, không cần can thiệp |
| `git commit` báo "nothing to commit" | working tree clean | báo user, bỏ qua |
| push reject / non-fast-forward | remote ahead | `git pull --rebase origin <branch>` → push lại |
| `glab mr create` 401 / invalid_token | token expired | xem "Debug glab" bên dưới; test token bằng `curl` trước khi quy kết expired |
| `glab mr create` "already exists" | MR cho branch đã có | list MR hiện có, không tạo mới |
| `glab mr create` "none of the git remotes correspond to GITLAB_HOST" | default `host:` trong config không khớp remote (mismatch port) | xem "Debug glab — host có port" bên dưới |
| `glab auth status` 401 dù vừa cấp token mới | config có duplicate host entry, token mới nằm dưới key sai | `glab auth login --hostname <host> --token <token>` ghi đè lên key đúng |
| staged có `bin/` `obj/` `node_modules/` | thiếu .gitignore / cruft | `git restore --staged <path>`, thêm vào `.gitignore` |
| commit chứa cả feature + format lẫn lộn | vi phạm nguyên tử | `git reset HEAD~1` (soft) → tách stage lại thành 2 commit |
| `--pr` không kèm branch / agent định hỏi lại target | thiếu input bắt buộc | dừng, báo lỗi tham số, chờ user gọi lại `--pr <branch>` |

---

## Debug glab — host self-hosted có port (`git.vietinfo.tech:8443`)

Repo của vif host GitLab trên port `:8443` (remote `https://git.vietinfo.tech:8443/<group>/<repo>.git`). glab match remote với config bằng **chuỗi host bao gồm port**, nên dễ lỗi hai lớp:

### Lớp 1 — Token expired vs sai key (401 invalid_token)
Triệu chứng: `glab auth status` báo 401 dù user vừa cấp token mới. Nguyên nhân: file `~/.config/glab-cli/config.yml` có nhiều entry trong `hosts:` (vd cũ còn key `git.vietinfo.tech:8443` do login qua URL có port), token mới nằm dưới key đó nhưng default `host:` trỏ key khác đang giữ token cũ.

**Debug — test token trực tiếp bằng curl** (isolate glab config khỏi token validity):
```bash
curl -sk -o /dev/null -w "HTTP %{http_code}\n" \
  -H "PRIVATE-TOKEN: <token>" https://git.vietinfo.tech:8443/api/v4/user
# 200 = token OK, 401 = expired/thu hồi
```

**Fix — ghi đè token lên key đúng (non-interactive)**:
```bash
glab auth login --hostname git.vietinfo.tech:8443 --token "glpat-xxxx"
# rồi verify: glab auth status --hostname git.vietinfo.tech:8443
```
Nếu user tự login interactive: `! glab auth login` rồi chọn host `git.vietinfo.tech:8443`.

### Lớp 2 — Remote host mismatch ("none of the git remotes correspond to GITLAB_HOST")
Triệu chứng: token OK, `glab auth status ✓`, nhưng `glab mr create` (kể cả với `--repo`) fail với "none of the git remotes configured for this repository correspond to the GITLAB_HOST environment variable. GITLAB_HOST is currently set to git.vietinfo.tech". Nguyên nhân: default `host:` trong config là `git.vietinfo.tech` (không port) không khớp remote `git.vietinfo.tech:8443` (có port) → glab không detect repo.

**Fix — đồng bộ 3 chỗ khớp remote (bao gồm port)** trong `~/.config/glab-cli/config.yml`:
```yaml
host: git.vietinfo.tech:8443          # default host — PHẢI khớp remote (có port)
hosts:
    git.vietinfo.tech:8443:           # key trong hosts: — PHẢI khớp remote (có port)
        token: glpat-xxxx
        api_protocol: https
        api_host: git.vietinfo.tech:8443   # endpoint API
        git_protocol: https
        user: toanhv
```
Quy tắc: **default `host:` + key trong `hosts:` + `api_host:` đều dùng chuỗi `git.vietinfo.tech:8443` (có port)**, đúng như host trong remote URL. Không mix key có/không port — glab sẽ dùng nhầm entry và token sai.

### Sau khi sửa
- `glab auth status --hostname git.vietinfo.tech:8443` → `✓ Logged in as toanhv`.
- `glab mr create` chạy bình thường, không cần `--repo`.
- Nếu có recovery file leftover (`~/.config/glab-cli/recover/...`) → xoá tay.

## Don't

- ❌ `git add .` / `git add -A` mù quáng — luôn stage tường minh.
- ❌ Commit code không build được.
- ❌ Gộp "linh tinh" (format, file tạm) vào commit feature.
- ❌ `--force` push lên branch share / branch chính.
- ❌ Tự merge MR thay user.
- ❌ Sửa commit đã push lên branch share (cần rebase cẩn thận, báo user trước).
- ❌ Chạy `--pr` không kèm branch, hoặc hỏi lại user "merge vào branch nào" — thiếu branch là lỗi tham số, báo lỗi và chờ user gọi lại.
