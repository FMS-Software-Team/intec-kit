# TASKDECK SPEC — Task Orchestration System (intec-kit)

- **Trạng thái:** authoritative contract cho slice dọc đầu tiên. Thay thế phạm vi của 3 doc `docs/AGENTDECK_*.md` (xem §13).
- **Ngày:** 2026-10-09 (Asia/Saigon)
- **Nguồn quyết định:** `plans/reports/advice-261009-1558-task-orchestration-system.md` (advice đã được user chốt).
- **Reference đọc thêm:** clone read-only của rakazo tại `/home/vif/tuan-vu/rakazo` (không commit, không build). Pattern mượn được ghi ở §12.

---

## 1. Outcome và non-goals

**Outcome:** một pipeline quản lý task chạy local, mỗi task đi qua `create → route → prepare → review → approve → cook → kết thúc`, với PostgreSQL là **nguồn sự thật duy nhất**, bề mặt CLI + một trang web polling, và **human approval gate** là authorization bền vững chứ không phải cờ CLI.

**Non-goals của slice này** (không implement, không scaffold "để sau"):

- xterm.js / WebSocket / live terminal hai chiều
- multi-tenant, multi-repo, distributed runner node
- Docker sandbox mỗi slot, DB-per-slot, dynamic port allocation
- auto-merge PR, tự sửa CI, GitHub label locking, GitHub ingestion
- nhiều worker đồng thời (slice chạy **một** worker; concurrency chỉ được đảm bảo bằng cấm claim trùng)
- React/Vite: web slice là **một file `public/index.html`** do chính server serve
- Jev steering trong lúc cook, Jev auto-approve

Bất kỳ tính năng nào ở trên chỉ được thêm khi có yêu cầu mới; spec này không giữ chỗ cho chúng.

---

## 2. Layout và biên package

`taskdeck/` là **package độc lập**, private, **không** thêm `workspaces` vào root `package.json` (root hiện không có field này) và **không** đưa vào `kit.manifest.json`.

```text
intec-kit/
  package.json            # KHÔNG đổi
  src/                    # CLI sync skills — KHÔNG đổi
  taskdeck/
    package.json          # private: true, type: module
    tsconfig.json         # scope riêng, không dùng root tsconfig
    docker-compose.yml    # postgres riêng, port 55433
    .env.example
    migrations/001_init.sql
    public/index.html     # 1 trang polling, fetch thuần
    src/*.ts
    test/*.test.ts
```

**Ràng buộc bắt buộc:** `npm test` ở root (test sync skills) phải pass **mà không cần PostgreSQL** và không cần cài dependency của taskdeck. Vì vậy taskdeck không được xuất hiện trong root `tsconfig.json` scope, root `vitest.config.ts` scope, hay bất kỳ script root nào.

---

## 3. State machine

Canonical states (nguồn: `src/state.ts`):

```text
created → routing → preparing → reviewing → awaiting_approval → approved → running → succeeded | failed
                                                                                    ↘ failed
nhánh phụ (từ bất kỳ state chưa terminal): blocked, cancelled
```

| State | Nghĩa | Ai/cái gì đẩy sang |
|---|---|---|
| `created` | Task + revision đã có, chưa route | người (CLI `create`) |
| `routing` | Jev đang chạy (hoặc đang chờ người chọn route) | `decisions` được ghi |
| `preparing` | Chạy chuỗi pre-approval của route (slice: sinh advice artifact) | runner |
| `reviewing` | Pass review độc lập sinh `review_findings` | runner |
| `awaiting_approval` | Artifact đã gắn revision + route; chờ người duyệt | hệ thống (không còn blocker chưa resolved) |
| `approved` | Có approval hợp lệ cho đúng revision + route | **chỉ** hành động của người |
| `running` | Đã claim 1 run, cook đang chạy | dispatch |
| `succeeded` / `failed` | Terminal của cook | runner |
| `blocked` | Có finding `severity='blocker'` chưa `resolved`, hoặc dependency chưa thoả | review / người |
| `cancelled` | Terminal do người | người |

**Enforcement:** mọi thay đổi `tasks.status` phải đi qua một hàm duy nhất `transitionTask(client, taskId, to)` trong `src/state.ts`, hàm này đọc status hiện tại trong cùng transaction và throw nếu cặp `(from, to)` không nằm trong bảng transition hợp lệ. Không có đường nào set `approved` ngoài `transitionTask` được gọi bởi handler approve (sau khi kiểm tra authorization + digest).

`preparing` bao gồm sub-step `advising` cho các route có advice; `advising` **không** phải một state riêng trong slice (tránh thêm state không có transition riêng).

---

## 4. Data model

PostgreSQL, migration SQL thuần (`migrations/001_init.sql`), runner ~20 dòng dùng `pg`. Thời gian lưu dạng `timestamptz` (instant); hiển thị theo `Asia/Saigon`.

| Bảng | Cột chính | Ghi chú |
|---|---|---|
| `users` | `id`, `username` (unique), `password_hash`, `role`, `created_at` | `password_hash` = scrypt của `node:crypto`, format `scrypt$N$r$p$salt$hash` |
| `tasks` | `id`, `title`, `description`, `target_files jsonb`, `status`, `route`, `current_revision`, `created_at`, `updated_at` | |
| `task_revisions` | `id`, `task_id`, `revision int`, `title`, `description`, `target_files jsonb`, `content_digest`, `created_at`, unique `(task_id, revision)` | sửa input = **insert revision mới**, không update |
| `advice_artifacts` | `id`, `task_id`, `task_revision_id`, `body`, `sha256`, `engine`, `created_at` | advice gắn cứng vào revision |
| `review_findings` | `id`, `task_id`, `task_revision_id`, `kind` (gap\|dependency\|risk), `severity` (info\|warn\|blocker), `detail`, `resolved boolean`, `created_at` | |
| `task_dependencies` | `task_id`, `depends_on_task_id`, `status` (pending\|satisfied\|waived), primary key `(task_id, depends_on_task_id)` | |
| `approvals` | `id`, `task_id`, `task_revision_id`, `route`, `digest`, `approved_by_user_id`, `created_at`, `revoked_at` | append-only; xem §5 |
| `runs` | `id`, `task_id`, `task_revision_id`, `route`, `status` (claimed\|running\|succeeded\|failed\|killed), `engine`, `worktree_path`, `log_path`, `diff_ref`, `exit_code`, `started_at`, `finished_at` | |
| `decisions` | `id`, `task_id`, `task_revision_id`, `kind`, `question_set_version`, `state_digest`, `answer_json`, `confidence`, `decided_by` (jev\|human\|llm-fallback), `guardrail_fired`, `usage jsonb`, `created_at` | audit + nhãn calibrate |

Constraint đắt giá nên để DB lo, không để app code:

```sql
-- Cấm claim trùng: tối đa 1 run đang hoạt động cho mỗi task
CREATE UNIQUE INDEX runs_one_active ON runs(task_id) WHERE status IN ('claimed','running');
-- Mỗi task chỉ có 1 revision hiện hành
CREATE UNIQUE INDEX task_revisions_current ON task_revisions(task_id, revision);
-- Approval chỉ hợp lệ khi chưa revoke
CREATE INDEX approvals_active ON approvals(task_id, task_revision_id) WHERE revoked_at IS NULL;
```

---

## 5. Approval semantics

Approval **không** lưu cờ boolean "hợp lệ". Nó lưu một **digest**, và tính hợp lệ được **tính lại rồi so sánh**:

```text
digest = sha256(stable_json({
  task:            { title, description, target_files },
  revision:        { id, revision },
  route:           "<route>",
  advice:          [ { id, sha256 } ... ]        # sort theo id
  findings:        [ { id, kind, severity, resolved } ... ]  # sort theo id
}))
```

`stable_json` = serializer JSON-only, key sort, NaN/Infinity/undefined/cycle/bigint → throw (mượn `stableJsonValue` của rakazo, xem §12).

Một approval **hợp lệ** khi và chỉ khi đồng thời:

1. `revoked_at IS NULL`, và
2. `approvals.digest = recomputeDigest(task)` tại thời điểm dispatch, và
3. không tồn tại `review_findings` với `severity='blocker' AND resolved = false`, và
4. mọi `task_dependencies` của task có `status IN ('satisfied','waived')`.

Hệ quả (đây là điểm load-bearing): sửa `title`/`description`/`target_files`, đổi `route`, thêm/sửa advice artifact, hoặc đổi trạng thái một finding → digest đổi → approval cũ **tự động vô hiệu**, không cần trigger hay code "nhớ đi invalidate". Không có đường nào set `approved` ngoài approve handler của người.

---

## 6. Dependency semantics (3 tầng)

1. **Bước trong một task** = state machine ở §3, **không** phải bảng.
2. **Task-blocked-by** = `task_dependencies`. Dispatch yêu cầu tất cả `satisfied` hoặc `waived`. Khi một task đạt `succeeded`, tự set `satisfied` cho mọi hàng trỏ tới nó; người có thể override thành `waived` qua CLI.
3. **Target-file overlap** = **hoãn**. Slice một worker nên không thể xung đột. Upgrade path: khi mở multi-worker, thêm lock theo `target_files` (ý tưởng của AgentDeck) tại đúng điểm dispatch.

Không có scheduler/priority/queue trong slice.

---

## 7. Dispatch — claim đúng một run

Toàn bộ trong **một transaction** (`src/dispatch.ts`):

```sql
BEGIN;
SELECT status FROM tasks WHERE id = $1 FOR UPDATE;   -- serialize trên hàng task
-- 1. assertTransition(status, 'running')  (task phải đang 'approved')
-- 2. assert approval hợp lệ theo §5 (đủ 4 điều kiện)
-- 3. assert chưa có run claimed|running  (partial unique index là chốt thứ hai)
INSERT INTO runs(task_id, task_revision_id, route, status, engine, ...) VALUES (..., 'claimed', ...);
UPDATE tasks SET status = 'running';
COMMIT;
```

Khoá hàng `tasks` làm hai dispatcher đồng thời nối tiếp nhau; dispatcher thứ hai thấy task đã `running` và bị `assertTransition` chặn. Partial unique index ở §4 là lớp thứ hai nếu logic app sai.

**Recovery (tối thiểu):** một job `reconcile` chạy khi server khởi động và theo interval: tìm `runs` ở `claimed`/`running` quá `RUN_STALE_MS` không còn tiến trình sống → đánh `failed` (kèm lý do `orphaned`) và đưa task về `failed`. **Không** rerun mù.

---

## 8. Jev — route decision layer

**Vai trò:** Jev chọn nhánh skill. Nó không chấm advice và **không có quyền approve**.

### 8.1 Năm route

| route | Dùng khi | Chuỗi pre-approval của slice |
|---|---|---|
| `research-spike` | chỉ điều tra, không code | advice → review → approve → **không cook**, task `succeeded` với artifact là report |
| `bug-fix` | bug / CI đỏ / lỗi đã biết | review → approve → cook |
| `direct-cook` | rõ, nhỏ, 1–2 file | review → approve → cook |
| `advise-then-cook` | còn câu hỏi thiết kế | **advice** → review → approve → cook |
| `plan-first` | nhiều phase / schema / contract | advice → review → approve → cook (plan là artifact của advice) |

### 8.2 Một call, nhiều câu atomic

Question set v1 (`question_set_version = 1`, lưu vào `decisions`):

- `route` (Choice, 5 lựa chọn) + confidence
- `complexity` (Score 0–3)
- `is_bug_or_failure` (Noul 0–1)
- `is_research_only` (Noul 0–1)
- `touches_schema_or_contract` (Noul 0–1)
- `has_unresolved_design_question` (Noul 0–1)
- `risk_level` (Choice low\|medium\|high)

### 8.3 Guardrail compose trong code — không để một câu quyết

```text
floor = direct-cook
if touches_schema_or_contract >= 0.8 or risk_level == high: floor = plan-first
elif has_unresolved_design_question >= 0.8:                 floor = advise-then-cook

candidate = research-spike if is_research_only >= 0.8
          = bug-fix        if is_bug_or_failure >= 0.8
          = choice.route   otherwise

if candidate in (research-spike, bug-fix):        # nhánh NGANG: không leo, không nuốt floor
    route = candidate if floor == direct-cook else HUMAN_CHOOSES
else:
    route = deeper(candidate, floor)              # deeper = max trên direct-cook < advise-then-cook < plan-first

if conflict(choice.route, floor) or confidence(choice.route) < 0.5: route = HUMAN_CHOOSES
```

Nếu viết `elif` gộp nhánh ngang chung với nhánh leo, nhánh ngang sẽ nuốt mất floor — đây là lỗi đã bị bắt ở checkpoint và **phải có test**.

**Diễn giải rule toàn cục `conflict(choice, floor) -> HUMAN` (đã chốt khi implement):** rule này được *thoả bởi nhánh NGANG*. Nhánh ngang không leo được trên thang độ sâu, nên nếu floor khác `direct-cook` thì nó trả cho người (`blocked` case: bug + chạm schema). Với nhánh DỌC, floor được áp tự động bằng `deeper()` và ghi lại vào `guardrail_fired` để audit; nếu áp rule conflict cho cả nhánh dọc thì `deeper()` trở nên vô nghĩa vì mọi lần leo thang đều thành "hỏi người". Hệ quả: leo thang dọc là tự động (audit qua `guardrail_fired`), leo thang ngang là do người quyết.

**Route không có bước advice:** `direct-cook` và `bug-fix` đi thẳng `preparing -> reviewing` (không sinh advice artifact). `advise-then-cook` và `plan-first` chạy bước advise trong `preparing` rồi mới sang `reviewing`.

### 8.4 Ngưỡng, fallback, audit

- Ngưỡng nằm trong config, **không hardcode**: `< 0.5` → người chọn route; `0.5–0.8` → dùng route nhưng UI ghi rõ "Jev đề xuất, độ tin cậy thấp" và người đổi được tại gate; `>= 0.8` → dùng route.
- Fallback (thiếu key / API lỗi / timeout) → escalate cho **người** chọn route. Không tự chọn nhánh rẻ nhất hay đắt nhất. Ghi `decided_by='human'`.
- Mọi quyết định ghi 1 hàng `decisions`, kể cả human override (`decided_by='human'`). Đây là **nhãn sở thích**, không phải evidence rằng route đúng.
- Kill switch `JEV_DISABLED=1`: bỏ qua toàn bộ call Jev, mọi task dừng ở `routing` chờ người chọn.

### 8.5 Redaction trước khi gửi

State gửi sang Jev **chỉ** gồm: `title`, `description`, `target_files`, tên repo. Không gửi env, token, hay nội dung file. Vì `title`/`description` do người gõ nên có thể tự chứa secret: phải chạy `redact()` (regex cho `sk-*`, `ghp_*`, `AKIA*`, `Bearer *`, PEM header, `postgres://user:pass@`) và **ghi lại** rằng đã redact. Việc loại trừ không được coi là hiển nhiên.

---

## 9. Engine invocation

**Chốt: `pi -p --skill <ak-cook>`.** Hình dạng lệnh (một dòng, không shell interpolation cho prompt — truyền qua `argv`):

```text
pi -p
   --skill /home/vif/.pi/agent/skills/ak-cook
   --provider <JEV_ENGINE_PROVIDER> --model <JEV_ENGINE_MODEL>
   --no-context-files --no-mcp
   --name <task-slug>
   "<objective + acceptance + target files> --fast --skip-journal"
```

Quy tắc bắt buộc:

- Tiến trình con chạy `detached: true` để có process group riêng; timeout (config `RUN_TIMEOUT_MS`, mặc định 30 phút) → `process.kill(-pid, 'SIGKILL')`.
- Prompt **không** đi qua shell; không nội suy chuỗi.
- stdout/stderr ghi thẳng vào `log_path`; lưu `exit_code`, `diff_ref` (`git diff` + danh sách file untracked) vào `runs`.
- Worktree dùng-một-lần: tạo mới từ base ref cho mỗi run; xoá khi `succeeded`; **giữ lại + ghi lại path** khi `failed` để debug.

Rủi ro đã ghi nhận (từ advice §9.5): trong `-p` không có kênh `ask_user`, nên `ak-advise` tự thoái hoá thành best-effort một-phát; output phải nói rõ interview bị bỏ. Chất lượng advice thấp hơn interview đầy đủ, bù bằng human approval gate. Upgrade path: nhánh `--interactive` khi cần đào sâu — **không cần đổi schema** vì artifact luôn gắn revision.

**Hạn chế đã biết của slice: worktree không có dependency.** Worktree được tạo từ base ref nên không có `node_modules`, và điều này là **cố ý**: advice cấm chia sẻ `node_modules` mutable giữa các run. Hệ quả: với repo cần cài dependency, bước cook không chạy được test suite của repo đó. Acceptance của slice vì vậy được chứng minh trên một repo tự chứa (`node --test`, không dependency) — nó kiểm chứng đường ống, không kiểm chứng việc cài dependency per-run. Muốn dùng cho repo thật thì phải cài dependency bên trong worktree theo từng run và chịu chi phí đó; đây là hạng mục của giai đoạn sau, không phải của slice.

**D3 (bắt buộc verify trước khi viết runner):** chứng minh `pi -p --skill ...` thoát đúng exit code, không treo chờ input, và sinh artifact/diff thật. Trạng thái và evidence: xem §11.

---

## 10. Bề mặt CLI + Web

### 10.1 Authorization — một hàm duy nhất

`src/auth.ts` export một hàm `requireApprover(claims)` và **cả CLI lẫn server đều gọi đúng hàm đó**. JWT HS256 (`jose`), secret `TASKDECK_JWT_SECRET`. Mật khẩu hash bằng `node:crypto` scrypt (không thêm dependency).

### 10.2 CLI

```text
taskdeck user create --username <u> --password <p>
taskdeck create --title <t> [--description <d>] [--target-file <f>]... [--depends-on <taskId>]...
taskdeck route <taskId> [--route <r>]        # không có --route = để Jev quyết; người chọn khi Jev escalate
taskdeck advise <taskId>                     # bước advice trong preparing (pi --skill ak-advise)
taskdeck review <taskId>                     # pass review (pi prompt thuần, KHÔNG load skill)
taskdeck approve <taskId> --as <username>    # đi qua requireApprover
taskdeck status [<taskId>]
taskdeck run <taskId>                        # dispatch + cook
taskdeck migrate
```

`taskdeck review` nhận cả `preparing` (route không có bước advice: `direct-cook`, `bug-fix`) lẫn `reviewing`; khi vào từ `preparing` nó tự chuyển sang `reviewing` trước.

Pass review chạy `pi` với **prompt thuần, không `--skill`**: không có skill nào chuyên cho việc review gap/dependency *trước khi* implement (`ak-code-review` thiết kế cho code đã có). Phần "compose trong code" của bước này là parse + phân loại severity: `reviewOutcome()` chỉ nhận item đúng schema, cắt detail, giới hạn 50 finding, và nếu output không parse được thì ghi một finding `warn` giữ nguyên output thô **thay vì im lặng bỏ qua**.

`--as <username>` + password prompt: CLI đi qua **cùng** `requireApprover`; không có bypass "vì là CLI".

### 10.3 Server + Web

```text
POST /api/auth/login            → { token }
GET  /api/tasks                 → danh sách + status
GET  /api/tasks/:id            → task + revision + advice + findings + approval state + run
POST /api/tasks/:id/route      → người chọn route (khi Jev escalate)
POST /api/tasks/:id/approve    → requireApprover
GET  /                         → public/index.html
```

`public/index.html`: một trang, `fetch` mỗi 3 giây, hiển thị task + artifact + trạng thái approval hợp lệ/vô hiệu + nút approve + select chọn route. Không build step, không React.

---

## 11. Acceptance evidence (contract kiểm chứng)

Mỗi dòng phải có test hoặc lệnh chạy lại được. Không chấp nhận "đã xem bằng mắt".

| # | Bước | Evidence bắt buộc |
|---|---|---|
| 1 | Create | CLI tạo task tiếng Việt; sau khi restart server, `GET /api/tasks/:id` trả đúng task theo Postgres ID |
| 2 | Route | Jev stub trả route typed; `decisions` có `question_set_version`, `state_digest`, `confidence`, `decided_by`, `guardrail_fired`; thiếu key/lỗi → escalate cho người |
| 2b | Guardrail | Test: nhánh ngang + floor cao → `HUMAN` (không tự đi `bug-fix`); conflict → `HUMAN`; confidence `< 0.5` → `HUMAN`; `floor` leo đúng cho schema/high-risk |
| 3 | Advise | Artifact advice gắn `task_revision_id`, lưu trong Postgres |
| 4 | Review | Findings persist; còn `blocker` chưa resolved → **không** approve được (test) |
| 5 | Approve | Approval có `approved_by_user_id` + digest; attempt không quyền → 401/403; attempt trên revision cũ (digest lệch) → bị từ chối (test) |
| 5b | Cook không tự duyệt | Tiến trình cook **không** approve được: (a) env con không có `TASKDECK_JWT*`; (b) ghi vào `approvals` bằng credential của runner → `insufficient_privilege` (test thật, có thử ghi) |
| 6 | Cook | `pi -p --skill ak-cook` thật trong worktree dùng-một-lần, sinh thay đổi nhỏ **có test**; `runs` lưu `exit_code`, `log_path`, `diff_ref` |
| 7 | Finish | Terminal state persist; CLI và Web báo cùng status |
| 8 | Safety | Dispatch đồng thời (2 tiến trình) chỉ tạo **đúng một** run (test); crash sau spawn → reconcile đánh `failed`, không rerun mù |
| 9 | Không regression | `npm test` ở root pass **không cần** PostgreSQL |

**Trạng thái: cả 9 dòng đã có evidence chạy lại được** (bảng test suite + E2E bên dưới). Dòng 6 và 7 chỉ có evidence từ E2E, không phải từ unit test.

### D3 evidence

Chạy bằng `bg_run` name `D3 smoke test pi skills`, scratch tại `/tmp/taskdeck-d3/`, log `cook.log` + `advise.log`. Trạng thái: **đóng, pass**.

| Skill | Exit code | Treo? | Artifact | Thời gian |
|---|---|---|---|---|
| `ak-cook` | 0 | không | `hello.txt` (6 bytes) + `test_hello.sh` trong worktree scratch | 21s |
| `ak-advise` | 0 | không | `advise.log` 3529 bytes / 33 dòng | 37s |

Kết luận: `pi -p --skill ...` thoát đúng exit code, không chờ input, và sinh file thật. Ghi chú: log không chứa mã ANSI khi stdout bị pipe — slice này không stream terminal nên không cần.

### Kết quả test suite

| Tier | Lệnh | Kết quả |
|---|---|---|
| Unit (không cần DB) | `cd taskdeck && npm test` | 62 pass / 6 file |
| Integration (cần Postgres) | `cd taskdeck && npm run test:integration` | 16 pass / 1 file |
| Typecheck | `cd taskdeck && npm run typecheck` | clean |
| Regression root | `npm test` ở repo root | 12 pass / 1 file, **không cần** Postgres |

### E2E evidence (dòng 6 và 7)

Repo fixture tự chứa (`/tmp/taskdeck-repo`, `node --test`, không dependency), task "Thêm hàm farewell vào src/greet.js", route `direct-cook` do người chọn:

| Bước | Kết quả thật |
|---|---|
| `create` | task `077e1bde-3843-448d-ac31-609e15c802df`, status `routing` |
| `route --route direct-cook` | route `direct-cook` (người chọn) |
| `review` | `exit=0 findings=3 unparsed=false` — 3 finding `info`: thiếu mở rộng named import, không cần thêm dependency, thiếu test edge case |
| `status` trước approve | `awaiting_approval`, `approval INVALID — no approval recorded` |
| `approve --as e2e` | `digest=9e6263ce94a5…` |
| `run` | `run f6aff6ee-… succeeded exit=0`, log + diff_ref persist |
| `status` sau run | `succeeded`, `approval valid (9e6263ce94a5…)` — CLI báo cùng trạng thái với DB |
| `runs` row | `succeeded\|0\|<diff_ref>` |
| Diff | 4 lần xuất hiện `farewell`; log cook: `npm test: 2/2 pass`, `greet()` không bị đụng |

### Evidence log HTTP (CLI + Web + authorization)

Chạy server thật trên `127.0.0.1:4311` và gọi bằng `curl`:

| Request | Kết quả |
|---|---|
| `GET /` | 200, `text/html`, 7381 bytes, tiêu đề Taskdeck |
| `GET /api/tasks` không token | 401 |
| `POST /api/tasks/:id/approve` không token | 403 |
| `POST /api/auth/login` sai mật khẩu | 401 |
| `POST /api/auth/login` đúng | 200, trả `role=approver` + JWT |
| `GET /api/tasks` có token | 200, 17 task |
| `GET /api/tasks/:id` | 200, kèm `approval: {valid, reason}` |
| `POST /approve` bằng token role `viewer` | 403 `approver role required` |
| `POST /route` khi task không ở `routing` | 409 kèm state thật |
| `POST /route` với route lạ | 400 kèm danh sách route hợp lệ |

### Bug do verification bắt được (đã sửa)

1. **`serve` đóng pool ngay khi server đang chạy.** `main()` có `finally { pool.end() }`; lệnh `serve` `await app.listen()` rồi return nên pool bị đóng, mọi request sau đó trả 500 `Cannot use a pool after calling end on the pool`. Sửa: `serve` chờ `SIGINT`/`SIGTERM` rồi `app.close()` trước khi return, nên `finally` chỉ chạy lúc tắt.
2. **Route không có bước advice bị kẹt ở `preparing`.** `review` chỉ nhận `reviewing`, nên `direct-cook`/`bug-fix` không đi tiếp được. Sửa: `review` nhận `preparing` và tự chuyển sang `reviewing`.
3. **`spawn` để stdin là pipe mở làm `pi` treo tới hết timeout.** `pi -p` đọc stdin khi stdin là pipe; một pipe không bao giờ được ghi/đóng khiến tiến trình chờ vô hạn. Triệu chứng: gọi `pi -p` trực tiếp từ shell chạy 27s xong, gọi qua `invokeSkill` thì đứng im. Sửa: mọi tiến trình con spawn với `stdio: ["ignore", "pipe", "pipe"]`, gom vào một hàm `childSpawnOptions()` có test regression.
4. **`skillOptions()` thiếu `skillPath` làm bước review gọi `pi --skill undefined`.** Lỗi này bị chính người viết che bằng cast `as never`. Sửa: `skillPath` là optional thật, `buildSkillArgs` bỏ hẳn `--skill` khi không có, và có test khẳng định không xuất hiện chuỗi `undefined` trong argv.
5. **Lệch một dòng trong CLI làm nổ unhandled rejection.** `taskdeck user create` với username đã tồn tại in ra `Node.js v22.x` kèm stack thay vì thông báo gọn. Sửa: kiểm tra trùng username trước khi insert, và bọc `main()` trong try/catch in `taskdeck: <message>`.
6. **ANSI escape làm hỏng parser review.** `FORCE_COLOR=1` khiến `pi` in mã màu vào log, mà escape dạng `\u001b[33m` **chứa ký tự `[`**. Parser cũ lấy `indexOf("[")` nên bám vào escape code thay vì khối JSON, làm `unparsed=true` dù JSON trong log hoàn toàn hợp lệ (kiểm chứng bằng cách đọc log thật: 3 finding đúng schema nằm ngay đó). Sửa hai phía: bỏ `FORCE_COLOR` (slice không stream terminal nên không cần màu) và `parseFindings` strip ANSI rồi quét lần lượt từng vị trí `[` cho tới khi gặp một khối parse được.

Bài học chung: cả 6 bug đều nằm ở đường biên (HTTP↔pool, state machine↔route không advice, Node↔tiến trình con, argv, CLI↔DB, ANSI↔parser) và **không** bug nào bị unit test bắt — chúng chỉ lộ ra khi chạy hệ thống thật và gọi bằng HTTP/CLI. Vì vậy HTTP smoke và E2E là một phần của acceptance, không phải phần thêm.

Bug 6 còn cho thấy giá trị của một quyết định thiết kế: `reviewOutcome()` **ghi lại finding `warn` giữ nguyên output thô thay vì im lặng bỏ qua** khi không parse được. Nếu nó bỏ qua im lặng, log review sẽ trông như "không có finding" và bug ANSI này đã bị che.

---

## 12. Pattern mượn từ rakazo (kèm con trỏ nguồn)

Clone read-only: `/home/vif/tuan-vu/rakazo`. Chỉ mượn cơ chế; **không** nhúng package, không Prisma, không Graphile worker.

| Pattern | Nguồn | Dùng ở slice này |
|---|---|---|
| Bất biến JSON để hash digest | `packages/core/src/approval-effect-key.ts` (`stableJsonValue`) | `stable_json` của §5, §8 (`state_digest`) |
| Idempotency key `run:tool:sha256(args)` | cùng file (`approvalEffectKey`) | shape của digest approval; occurrence suffix chưa cần |
| Lease + fence cho run | `packages/db/prisma/schema.prisma` (`Run.leaseOwner/leaseFence/leaseExpiresAt`, `ComputerExecutionLease`) | `runs` + partial unique index ở §4; fence **chưa** cần vì slice 1 worker |
| Reconciler một-leader bằng advisory lock | `packages/adapters/src/job-reconciler.ts` (`createPostgresReconciliationLeadership`, `pg_try_advisory_lock`) | job `reconcile` ở §7 — nâng lên advisory lock khi có nhiều node |
| Stall detection qua `status IN ('queued') OR (status IN ('leased','running') AND leaseExpiresAt <= now)` | cùng file, `run.findMany` | cùng predicate cho `runs` stale ở §7 |
| Allowlist env cho tiến trình con (không thừa hưởng secret) | `infra/updater/src/index.ts` (`commandEnvironment()`) | env của tiến trình `pi` ở §9/§10.1 |
| Runtime giả để test không cần mạng | `packages/adapters/src/scripted-runtime.ts`, `fake-sandbox.ts` | Jev `fetchImpl` injectable (§8.3 test stub) |
| Playbook artifact gắn revision | (thiết kế riêng của taskdeck) | `advice_artifacts`, `review_findings` |

**Không mượn:** scope AgentDeck (5–10 slot, xterm/WebSocket, Docker/DB per slot, label locking), Prisma, Graphile, sandbox provider layer. Lý do: đã nằm trong non-goals §1.

---

## 13. Số phận 3 doc AgentDeck

Nội dung **giữ nguyên** làm design reference (worktree lifecycle, process-group kill, file-ownership lock, DB/Docker sandbox per slot vẫn có giá trị cho giai đoạn sau). Chỉ thêm banner ở đầu mỗi file:

```text
> Superseded for the task-orchestration scope by docs/TASKDECK_SPEC.md; retained as design reference.
```

Áp dụng cho: `AGENTDECK_MVP_SPEC.md`, `AGENTDECK_CHECKLIST_AND_FUTURE_ROADMAP.md`, `AGENT_WORKER_PROJECT_SPEC.md`.

---

## 14. Postgres runtime

`taskdeck/docker-compose.yml`, service riêng, không dùng chung DB/container với project khác trên máy:

```yaml
services:
  postgres:
    image: postgres:17-alpine
    ports: ["55433:5432"]          # 5432/55432/15432 đã bị project khác chiếm
    environment: { POSTGRES_DB: taskdeck, POSTGRES_USER: taskdeck, POSTGRES_PASSWORD: taskdeck }
    volumes: ["taskdeck_pgdata:/var/lib/postgresql/data"]
volumes: { taskdeck_pgdata: }
```

`DATABASE_URL=postgresql://taskdeck:taskdeck@127.0.0.1:55433/taskdeck`

Migration `001_init.sql` tạo schema **và** role giới hạn cho runner:

```sql
-- role cho tiến trình cook: chỉ được đọc task/artifact và ghi vào chính run của nó
CREATE ROLE taskdeck_runner LOGIN PASSWORD 'runner';
GRANT SELECT ON tasks, task_revisions, advice_artifacts, review_findings, task_dependencies, runs
  TO taskdeck_runner;
GRANT UPDATE (status, exit_code, finished_at, log_path, diff_ref) ON runs TO taskdeck_runner;
-- KHÔNG grant gì trên approvals, và không grant UPDATE trên tasks
REVOKE ALL ON approvals FROM taskdeck_runner;
```

Đây là lớp enforce thứ hai cho "agent không được approve" (§11 dòng 5b). Khi chạy nhiều project khác trên máy, giữ nguyên port 55433 và DB `taskdeck`.

---

## 15. Upgrade path đã biết (không implement bây giờ)

| Khi nào | Thêm gì |
|---|---|
| Advice cần đào sâu | nhánh `--interactive` cho bước advise (schema không đổi) |
| > 1 worker | khoá theo `target_files` tại dispatch; `fence` cho `runs`; advisory lock cho reconciler |
| Cần xem log trực tiếp | WebSocket + xterm.js (AgentDeck reference) |
| Cần cách ly mạnh hơn git | sandbox provider (Docker/E2B) — đây là nơi mượn rakazo `SandboxProvider` |
| Schema lớn lên | chuyển plain SQL sang Drizzle |

---

## 16. Unresolved questions

1. **Ngưỡng + question set của Jev chưa calibrate.** Giá trị ở §8.4 là khởi đầu theo khuyến nghị docs, chưa có evidence trên dữ liệu thật. `decisions` tồn tại để calibrate sau.
2. **`research-spike` kết thúc ở đâu.** Spec §8.1 chốt: task `succeeded` với artifact là report, **không** cook. Nếu sau này cần phân biệt "xong mà không có code" với "xong có code", thêm cột `outcome` thay vì thêm state.
3. **Ngữ nghĩa `satisfied` của dependency** (§6) hiện là tự động khi task phụ thuộc `succeeded`, người override được. Chưa cần chốt cứng cho slice.
