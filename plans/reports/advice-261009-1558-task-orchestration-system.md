# Advice: Task Orchestration System (advise → gap/dependency review → approve → cook)

- **Date:** 2026-10-09 15:58 (Asia/Saigon)
- **Repo/session:** `/home/vif/tuan-vu/intec-kit`, branch `main`
- **Mode:** `ak-brainstorm --advice`; counsel checkpoint = `kongming` pinned `openai-codex/gpt-6-astra:low` (pi host có không có tier `fable`; đây là tier mạnh nhất available, không phải Fable/Astra nguyên bản)
- **Status:** advice delivered; **không implement trong session này** (theo quyết định của user)

---

## 1. Contract

- **Outcome:** một hệ thống quản lý task, mỗi task đi qua pipeline: tạo task → AI advice → review gap/dependency → **người duyệt** → chạy `ak-cook` để implement. Người dùng là kỹ sư điều khiển coding agent. Bề mặt: **CLI + Web**. Nguồn sự thật: **PostgreSQL**.
- **Constraints:** locale/timezone `Asia/Saigon`; text tiếng Việt giữ nguyên; build trên Node/TypeScript (repo hiện tại).
- **Non-goals (slice đầu):** không multi-tenant, không distributed runner, không xterm.js/WebSocket, không Docker sandbox per slot, không auto-merge PR, không tự sửa CI.
- **Acceptance criteria:** xem mục 6 (mỗi bước phải có evidence kiểm chứng được).

## 2. Advice

**Verdict.** Đừng build AgentDeck trước. Ba file `docs/AGENTDECK_*.md` là **spec, không có code** (đã verify: `src/` = 817 dòng CLI sync skills, không có server/DB/HTTP; không có ref nào tới AgentDeck trong `src`, `tests`, `plans`, `kit.manifest.json`). Scope MVP của AgentDeck mâu thuẫn với yêu cầu: khoá intake vào GitHub label, control plane **SQLite**, runner chỉ là script giả (chưa gọi AI CLI), không có bước advise, không có gap/dependency review. Kế thừa nó = phải viết lại intake, persistence, state machine, authorization và acceptance — mà vẫn bị kéo theo 5-slot pool, xterm/WebSocket và sandbox trước khi chứng minh được sản phẩm.

**Nên làm.** Viết một mini-spec thay thế, **mượn design** của AgentDeck (worktree per task, process-group kill) nhưng **không mượn scope**. Điểm load-bearing: approval phải là **authorization bền vững**, không phải cờ CLI.

**Điểm cốt lõi.**
1. State machine tường minh: `created → routing → preparing → awaiting_approval → approved → running → succeeded|failed`, kèm nhánh `blocked|cancelled`. `routing` do Jev quyết; `preparing` chạy chuỗi của route đã chọn; route + revision được pin vào approval.
2. Bảng `approvals` ghi: danh tính người duyệt, **đúng revision** của task/advice/review, base commit, execution policy, digest, timestamp. Sửa bất kỳ input nào sau đó → approval **invalid**.
3. Dispatch verify trong **một transaction**: approval còn hiệu lực + mọi dependency đã thoả + chưa có run đang chạy → mới claim 1 run. Việc này thay cho unique constraint kiểu "exactly-once subprocess".
4. **Postgres là nguồn sự thật duy nhất.** File trong worktree là *input sinh ra để chạy*; comment/label GitHub chỉ là projection tuỳ chọn. Bỏ label locking — trạng thái do Postgres sở hữu.
5. Agent **không được** approve.

**Không nên làm.** Đừng nhầm git isolation với security isolation. Đừng chia sẻ `node_modules` mutable giữa các run. Đừng build xterm/WebSocket, auto-merge, hay tuyên bố exactly-once subprocess.

## 3. Decisions đã chốt (user)

| # | Quyết định | Giá trị |
|---|---|---|
| G4 | Nơi xây | **Package mới trong `intec-kit`** (CLI `intec` giữ nguyên vai trò sync skills; phần task system là workspace riêng) |
| G5 | Engine cho bước cook | **`pi -p` + skill `ak-cook`** (omp/claude/codex chỉ là fallback) |
| G7 | Approval gate | **Login tối thiểu (JWT)** — có bảng `users` + JWT như AgentDeck |
| — | Bước tiếp | **Dừng ở advice**, chưa cook trong session này |

Chi tiết còn để plan quyết: layout workspace (đề xuất `taskdeck/` với `server/` + `web/`, npm workspace), ORM (Prisma/Drizzle/plain SQL), port Postgres riêng.

**Ràng buộc co-location (từ checkpoint kongming).** Co-location không sai về kiến trúc, nhưng biên build/distribution bị mờ: `package.json` hiện chỉ publish `dist` + `kit.manifest.json` + `README.md`, và `build`/`test` chỉ áp cho root `tsconfig` scope vào `src/` — workspace mới **sẽ không tự build/ship** theo lệnh hiện có. Cách rẻ nhất: giữ nguyên `intec` và allowlist publish; thêm một **private workspace** có dependencies, build/test/start, migrations riêng; **không** đưa vào `kit.manifest.json`; và test sync hiện tại **phải pass mà không cần Postgres**.

## 4. Gap register

| # | Gap | Mức | Trạng thái sau session |
|---|---|---|---|
| G1 | Chưa có mini-spec thay thế; 3 doc AgentDeck mô tả hệ khác | Blocker | **Đóng về hướng** — mini-spec sẽ là `docs/TASKDECK_SPEC.md` (mục 9.3) |
| G2 | "Human review OK" chưa có định nghĩa enforce | Blocker | **Đóng về quyết định** — `approvals(revision, digest, identity)` + cùng authorization check cho CLI/Web; blocker chưa resolved thì không approve được (mục 9.2) |
| G3 | "dependance" chưa chốt nghĩa (DAG giữa task / target-file / bước trong task) | Blocker schema | **Đóng** — 3 tầng định nghĩa ở mục 9.2 |
| G4 | Nơi xây | Blocker | **Đóng** — package mới trong intec-kit |
| G5 | Chưa chứng minh `ak-cook` gọi non-interactive ổn định | Blocker runner | **Đóng về quyết định**, còn smoke test (D3) |
| G6 | Postgres: máy không có PG local (`pg_isready` fail ở socket 5432); chỉ có container `postgres:17-alpine` của project khác (55432/15432/5432) | Provisioning | **Đóng** — compose service riêng trong `taskdeck/`, port 55433 (đã verify free) — mục 9.4 |
| G7 | Auth cho Web approval | Chặn schema | **Đóng** — JWT tối thiểu |
| G8 | Chưa đánh dấu 3 doc AgentDeck là reference-only | Trung bình | **Đóng về quyết định** — banner làm cùng lúc viết mini-spec (mục 9.3) |

## 5. Dependency order

```text
D1 placement (G4) ──┬─> D2 contract: state machine + schema + approval semantics (G2,G3,G7)
   [ĐÓNG]           ├─> D3 smoke test: pi -p --skill ak-cook "<prompt>" → exit code + log thật (G5)
                    └─> D4 Postgres service riêng (docker compose + DB mới) (G6)
D5 supersede/mark 3 doc AgentDeck (G1,G8) — độc lập, nên làm trước khi build
D6 Jev route layer: user đã CÓ `TYPESAFE_API_KEY` (sẽ set) → chốt question set + ngưỡng, rồi verify bằng 1 probe live (lưu `usage`) và unit test stub cho guardrail/fallback
D3 PHẢI xong trước khi viết runner; D2 PHẢI xong trước schema/CLI/Web.
```

**D3 (top risk cần verify đầu tiên).** Form dự kiến, cho **cả hai** skill: `pi -p --skill ~/.pi/agent/skills/ak-advise --model <provider/id> "<prompt>"` và `pi -p --skill ~/.pi/agent/skills/ak-cook --model <provider/id> "<prompt>"`. Cần chứng minh: thoát code, log có màu ANSI, **không treo chờ input** (đặc biệt `ak-advise` vì hard gate hỏi từng câu của nó không có người trả lời), và có artifact/diff thật để đọc kết quả. Nếu skill cần tương tác, phải giảm xuống `--auto`/`--fast` hoặc map sang prompt tương đương.

**D3b (risk ngay sau D3).** JWT xác thực *người gọi*, nhưng không tự ngăn agent approve: nếu tiến trình cook thừa hưởng credential approval, secret ký, hoặc quyền DB không hạn chế, nó có thể tự duyệt chính mình. Phải test rằng tiến trình cook **không** approve được qua API lẫn DB — kể cả khi bị yêu cầu thử. Vì vậy cook phải chạy bằng credential/role riêng, không có quyền ghi vào `approvals`.

## 6. Slice dọc nhỏ nhất + acceptance evidence

Phạm vi: 1 project, 1 người duyệt, 1 worker, CLI + **một trang web polling** (không WebSocket).

| Bước | Evidence kiểm chứng được |
|---|---|
| Create | CLI tạo task tiếng Việt; sau khi restart, Web hiển thị đúng task đó theo Postgres ID |
| Route | Jev trả route typed (5 nhánh) + confidence vào `decisions`; guardrail ghi rõ cái nào fired; thiếu key/API lỗi → escalate cho người chọn route |
| Advise | Chạy engine thật, sinh artifact advice **gắn với revision** của task, lưu trong Postgres |
| Review | Gap + dependency được persist; còn blocker chưa giải quyết thì **không thể** approve |
| Approve | Web hiển thị đúng artifact; approval có audit identity + digest. Attempt không quyền và attempt trên revision cũ đều **fail** |
| Cook | `pi -p` + `ak-cook` thật, chạy trong worktree dùng-một-lần, tạo được một thay đổi nhỏ **có test** |
| Finish | Persist diff ref, log, kết quả test, terminal state; CLI và Web báo cùng trạng thái |
| Safety | Dispatch đồng thời chỉ tạo **một** run; crash sau khi spawn → reconcile chứ không rerun mù |

## 7. Assumptions / Unverified

- **Đã verify:** `pi`, `omp`, `claude`, `codex`, `docker`, `psql` đều có trên máy; `pi --print/--skill` tồn tại; `omp v18.8.6`; AgentDeck không có code; Postgres local không chạy.
- **Chưa verify (cao):** `ak-advise` và `ak-cook` chạy unattended với tín hiệu hoàn tất tin cậy → đây là D3 và là risk số 1.
- **Assumption trung bình:** deployment local **không** miễn authentication. Slice đầu vẫn cần bảng `users` + JWT, và CLI lẫn Web phải đi qua **cùng** một authorization check cho hành động approve.
- **Nguồn counsel:** kongming (gpt-6-astra:low) — counsel không được coi là evidence.

## 8. Handoff brief cho `ak-cook` (chưa chạy — dùng khi user duyệt)

```text
Objective: Xây package task orchestration trong repo intec-kit: pipeline create → route (Jev) → prepare theo nhánh → approve → cook, với CLI + web polling tối thiểu, Postgres là source of truth.
Done means:
  - Postgres schema + migration chạy được, chứa users, tasks, task_revisions, advice, review_findings, dependencies, approvals, runs.
  - State machine created→advising→reviewing→awaiting_approval→approved→running→succeeded|failed (+blocked|cancelled) được enforce ở tầng truy cập dữ liệu, không chỉ ở UI.
  - Approval ghi identity + revision + digest; sửa input sau approval làm approval invalid (có test).
  - Tiến trình cook chạy bằng role/credential riêng và KHÔNG thể approve qua API lẫn DB (có test, kể cả khi bị yêu cầu thử).
  - Dispatch trong transaction: approval hợp lệ + dependency thoả → chỉ một run được claim (có test chạy đồng thời).
  - `pi -p --skill <ak-cook>` chạy được non-interactive trong worktree dùng-một-lần, có log + exit code + diff được lưu vào runs.
  - Bảng `decisions` ghi mỗi quyết định của Jev: question_set_version, state_digest, answer_json, confidence, decided_by (jev|llm-fallback|human), guardrail_fired, usage.
  - Router Jev chọn 1 trong 5 route (research-spike|bug-fix|direct-cook|advise-then-cook|plan-first) bằng một call gồm nhiều câu atomic, guardrail compose trong code; confidence < ngưỡng hoặc guardrail xung đột → người chọn route (có test stub, không cần mạng).
  - Thiếu key/API lỗi/timeout → escalate cho người chọn route, không tự chọn nhánh rẻ nhất hay đắt nhất.
  - Không có đường nào set `approved` ngoài hành động của người; route hoặc revision đổi sau approval làm approval invalid (có test).
  - Bước advise chạy `pi -p --skill ak-advise` (mục 9.5), bước review là một pass riêng sinh gap/dependency findings; artifact advice và review_findings đều gắn revision; còn finding mức blocker chưa resolved thì approve bị chặn (có test).
  - CLI: create/advise/review/approve/status. Web: trang polling hiển thị task + artifact + nút approve, đăng nhập JWT tối thiểu, cùng authorization check với CLI.
  - Workspace là private package riêng, không nằm trong kit.manifest.json; test sync hiện tại vẫn pass mà không cần Postgres.
  - Test suite (vitest) pass.
Out of scope: xterm/WebSocket, multi-tenant, distributed runner, Docker sandbox per slot, auto-merge, auto CI-fix, GitHub label locking, Jev steering/escalation trong lúc cook, Jev auto-approve.
Constraints: Node 20 + TypeScript; text tiếng Việt giữ nguyên; thời gian lưu dạng instant, hiển thị Asia/Saigon; không dùng chung container Postgres/DB với các project khác trong máy; server nằm trong package mới của intec-kit, không nhét vào CLI sync skills.
Stop and ask only if: hành động phá dữ liệu/không thể đảo (drop DB, force-push, rewrite history) · `ak-cook` không thể chạy non-interactive và cần đổi hướng engine · phải thay đổi một Done-means ở trên · phải sửa/thay thế 3 file docs/AGENTDECK_*.md (D5).
```

## 9. Resolutions (vòng 2, 2026-10-09)

### 9.1 Layout & biên package
`taskdeck/` là **package độc lập** trong repo, **không** thêm `workspaces` vào root `package.json` (đã verify root không có field này). Lý do: thêm workspaces sẽ kéo deps của server/Web vào lần cài đặt ở root và đụng luồng publish `dist` + `kit.manifest.json` — vi phạm ràng buộc co-location ở mục 3.

```text
intec-kit/
  package.json          # KHÔNG đổi (files: dist, kit.manifest.json, README)
  src/                  # CLI sync skills — không đổi
  taskdeck/             # package riêng, private, KHÔNG có trong kit.manifest.json
    package.json        # deps riêng (fastify, pg, jose, tsx…)
    tsconfig.json       # scope riêng, không dùng chung root tsconfig
    docker-compose.yml  # postgres riêng
    migrations/*.sql
    src/{server,cli}.ts
    public/index.html   # 1 trang polling, fetch thuần — KHÔNG React/Vite trong slice
```

Web slice là **một file `public/index.html` do chính server serve** (fetch JSON + nút approve). Không có build chain frontend; React/Vite chỉ thêm khi thật cần, và phần xterm/WebSocket của AgentDeck chỉ là reference.

### 9.2 G3 — ngữ nghĩa "dependance" (chốt 3 tầng)
1. **Bước trong một task** = state machine, không phải bảng: cook chỉ dispatch khi task ở `approved`.
2. **Task-blocked-by** = bảng `task_dependencies(task_id, depends_on_task_id, status)`. Đây chính là thứ kongming yêu cầu check ở dispatch ("transactionally verify satisfied dependencies"): approval hợp lệ **và** mọi dependency `satisfied` → mới claim run. Không có scheduler/priority/queue trong slice.
3. **Target-file overlap** = mượn *ý tưởng* file-ownership lock của AgentDeck nhưng **hoãn**: slice chỉ 1 worker nên không thể xung đột; đây là upgrade path khi mở multi-worker.

Review pass của AI sinh `review_findings(kind: gap|dependency|risk, severity, resolved)`. Còn finding mức `blocker` chưa `resolved` → **không** approve được; đây là enforcement của G2.

### 9.3 D5 + G1/G8 — mini-spec và số phận 3 doc AgentDeck
- Mini-spec mới: `docs/TASKDECK_SPEC.md` (đặt ở `docs/` vì phải sống lâu hơn plan).
- Ba doc `docs/AGENTDECK_*.md`: **giữ nguyên nội dung** làm design reference (worktree lifecycle, process-group kill, file-lock, per-slot DB sandbox vẫn có giá trị), chỉ thêm banner ở đầu mỗi file: `> Superseded for the task-orchestration scope by docs/TASKDECK_SPEC.md; retained as design reference.`
- Thời điểm làm banner: **cùng lúc viết mini-spec** (task đầu của plan), không phải bây giờ — banner trỏ vào một report tạm thì vô nghĩa.

### 9.4 G6 — Postgres runtime
`taskdeck/docker-compose.yml` service riêng: image `postgres:17-alpine`, **port 55433** (đã verify free; tránh 5432 của `duongthuy_postgres`, 55432 của `life-flow-postgres-1`, 15432 của `fms-test-postgres-1`), named volume `taskdeck_pgdata`, DB/user `taskdeck`, `DATABASE_URL=postgresql://taskdeck:***@127.0.0.1:55433/taskdeck`. Không chạy schema/data change nào lên DB của project khác.
Migration: đề xuất **SQL thuần + `pg`** (file `.sql` đánh số + runner ~20 dòng) — ít moving part nhất cho ~7 bảng, không codegen; chuyển sang Drizzle khi schema lớn lên.

### 9.5 Engine của bước advise — đã chốt
**Chốt: `pi -p --skill ak-advise`.** Rủi ro đã ghi nhận: trong mode `-p` không có kênh `ask_user`, nên `ak-advise` tự thoái hoá thành best-effort một-phát (đúng theo rule của chính skill) và **phải nói rõ trong output** rằng interview bị bỏ. Hệ quả: (1) D3 phải smoke test **cả** `ak-advise` lẫn `ak-cook`; (2) chất lượng advice của slice thấp hơn interview đầy đủ — bù bằng human approval gate; (3) upgrade path đã biết: thêm nhánh `--interactive` (người trả lời từng câu) khi cần đào sâu, và vì artifact luôn gắn revision nên **không cần đổi schema**.
`ak-ask` vẫn là lựa chọn nhẹ hơn nếu sau này muốn advice không kèm reframing.

## 10. Tích hợp Jev vào workflow (route decision layer)

**Vai trò (user chốt):** Jev là **router chọn nhánh skill**, không chấm điểm advice và **không có quyền approve**. Nó chạy ở bước `routing`, trước mọi nhánh; **cả 5 nhánh đều kết thúc ở human gate**.

| route | Dùng khi | Chuỗi thực thi |
|---|---|---|
| `research-spike` | chỉ điều tra, không code | `pi -p --skill ak-research` → report (không cook) |
| `bug-fix` | bug / CI đỏ / lỗi đã biết | `pi -p --skill ak-fix` → cook + test |
| `direct-cook` | rõ, nhỏ, 1–2 file | `pi -p --skill ak-cook` |
| `advise-then-cook` | còn câu hỏi thiết kế | `ak-advise` → gap/dependency review → cook |
| `plan-first` | nhiều phase / schema / contract | `ak-plan` → **spawn `reviewer`** → cook `plan.md` |

**Một call Jev, nhiều câu atomic** (đúng khuyến nghị docs: hỏi nhiều câu một lần rồi compose bằng code): Choice `route` (5 criteria như bảng) · Score `complexity` 0–3 · Noul `is_bug_or_failure` · Noul `is_research_only` · Noul `touches_schema_or_contract` · Noul `has_unresolved_design_question` · Choice `risk_level` (low|medium|high).

**Guardrail compose trong code — không để một câu quyết:**

```text
# floor tính ĐỘC LẬP với việc chọn route, để không nhánh nào bỏ qua được
floor = direct-cook
if touches_schema_or_contract >= 0.8 or risk_level = high: floor = plan-first
elif has_unresolved_design_question >= 0.8:               floor = advise-then-cook

candidate = research-spike nếu is_research_only >= 0.8
          = bug-fix        nếu is_bug_or_failure >= 0.8
          = choice.route   còn lại

nếu candidate là nhánh NGANG (research-spike | bug-fix):
    route = candidate nếu floor = direct-cook, ngược lại → NGƯỜI chọn route
còn lại:
    route = deeper(candidate, floor)

conflict(choice, floor) hoặc confidence(choice.route) < 0.5 → NGƯỜI chọn route
```

`deeper()` chỉ leo thang trên thang độ sâu `direct-cook < advise-then-cook < plan-first`. Nhánh ngang **không** leo và **không** được phép bỏ qua floor: một bug có `touches_schema_or_contract` cao sẽ không tự đi `bug-fix` mà đẩy cho người chọn. Nếu viết `elif` gộp chung, nhánh ngang sẽ nuốt mất floor — đúng lỗi mà checkpoint kongming bắt được.

**Approval bind route:** approval pin cả `route` **lẫn** task revision; đổi một trong hai làm approval invalid và phải duyệt lại.

**Ngưỡng (khởi đầu thận trọng, chưa calibrate):** `< 0.5` → người chọn route; `0.5–0.8` → dùng route nhưng UI ghi rõ “Jev đề xuất, độ tin cậy thấp” và người đổi được tại gate; `>= 0.8` → dùng route. Ngưỡng nằm trong config, **không hardcode**.

**Fallback** (thiếu key / API lỗi / timeout): escalate cho người chọn route. Không tự chọn nhánh rẻ nhất hay đắt nhất.

**Audit + calibration:** bảng `decisions(id, task_id, task_revision_id, kind, question_set_version, state_digest, answer_json, confidence, decided_by, guardrail_fired, usage, created_at)`. Human override ghi thêm một row `decided_by='human'` — đây là **nhãn sở thích của người** (preference label) dùng để calibrate ngưỡng, **không** phải evidence đã kiểm chứng rằng route đó đúng.

**Bảo mật (yêu cầu, không phải bảo đảm):** state gửi sang `api.typesafe.ai` chỉ gồm mô tả task + danh sách target file + tên repo; **không** gửi env, token, hay nội dung file. Nhưng bản thân text của task có thể tự chứa secret do người gõ vào, nên phải có bước quét/redact trước khi gửi thay vì coi việc loại trừ là hiển nhiên. Có kill switch `JEV_DISABLED=1` để chạy hoàn toàn bằng đường người chọn route.

**Verification plan (chưa chạy — đây là kế hoạch, không phải kết quả):** unit test **stub** HTTP response (CI không cần key, không cần mạng) cho 3 nhánh guardrail + fallback; một probe live thủ công lưu `usage` để xác nhận shape thật sau khi set key (D6).

## 11. Unresolved questions

1. **Ngưỡng + question set của Jev chưa được calibrate** — các giá trị trên là khởi đầu theo khuyến nghị docs, chưa có evidence trên dữ liệu thật.
2. **`research-spike` kết thúc ở đâu:** task `succeeded` với artifact là report, hay cần một trạng thái `no-code` riêng?
3. **Tên `taskdeck/`** và việc **hoãn React/Vite** — nếu bạn muốn tên khác, hoặc muốn React ngay từ slice, thì nói.
4. **Thời điểm làm D5** (banner + mini-spec): hiện chốt là lúc vào plan; làm ngay bây giờ cũng được nếu bạn muốn.
5. **Ngữ nghĩa `satisfied` của dependency** (ai/khi nào set): hiện giả định task phụ thuộc chuyển `succeeded` thì tự set, người override được. Chưa cần chốt cho slice.
