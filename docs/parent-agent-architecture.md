# Kiến trúc: mausbot điều phối task qua Orca

> Thiết kế ngày 2026-11-19 · Nền: `docs/claude-code-subagents-research.md`, `docs/orca-cli-report.md`, khảo sát trực tiếp OpenMausBot (2 instance: mausbot `:8799`, habots `:8899`) và Orca 1.4.263 đang chạy trên máy này.
> Thay thế bản thiết kế trước (parent = session Claude Code). Lý do: hướng chốt là mausbot gọi Orca để chạy task.

## 0. Chốt với người dùng (2026-11-19)

1. **Watcher-first.** Bot không gọi Orca trong lượt của nó. Một watcher Node (systemd) làm toàn bộ: Run, Task, Dispatch, chờ, gate, retry; bot chỉ intake và trả lời chat.
2. **Intake hybrid.** `/run <project> [agent] <spec>` đi thẳng, không tốn token; input tự nhiên mới gọi 1 LLM call để map sang registry.
3. **Hai mốc chat**: "đã giao" là reply của chính lượt intake (0 lượt thêm); "xong" hoặc escalate là một `openmausbot send` (một lượt bot). Mốc "đang chạy" chỉ gửi khi retry. Tổng 2 lượt/assignment.
4. **Không sửa openmausbot**, không MCP server, không engine adapter.
5. **Retry 1 lần** rồi escalate; `worker-start` fail thì không relaunch.

## 1. Hợp đồng

**Outcome.** Khi một task được giao cho bot trong mausbot, mausbot chọn project + agent, dispatch sang Orca dưới dạng worker có worktree riêng, chờ kết quả bằng một tiến trình chờ (không phải vòng lặp LLM), gate bằng bằng chứng, rồi trả về chat một bản tóm tắt ngắn. Toàn bộ đường điều phối chạy bằng code; LLM chỉ xuất hiện đúng hai lần: hiểu assignment và viết tóm tắt cuối.

**Constraints.**

- Mausbot là **server systemd**, không phải terminal Orca: không có `ORCA_TERMINAL_HANDLE`, không có `AskUserQuestion`, không có permission prompt tương tác. Mọi phê duyệt phải đi qua UI/API của mausbot hoặc cấu hình sẵn trong Orca.
- Orca **fence consumer theo terminal**: `check --run` từ process không sở hữu binding trả `consumer_fenced`. Vì vậy mausbot phải có một terminal handle ổn định do chính nó tạo, không thể "mượn" Run của agent khác.
- Orca là nguồn sự thật cho Run/Task/Dispatch. mausbot chỉ giữ **pointer** (runId, taskId, dispatchId, handle, worktree path) và không tái tạo state từ tên.
- Version coupling: CLI `orca` 1.4.263 ↔ runtime 1.4.263. Nâng cấp phải kiểm tra `orca status --json` trước khi dispatch.
- Không đưa secret vào spec/report; repo có quyền riêng.

**Non-goals.**

- Không viết scheduler/queue/daemon mới: Orca đã có Run/Task/Dispatch/gate/retry.
- Không dùng subagent in-process của Claude Code làm executor chính (chỉ là fallback cho task cực ngắn, nếu sau này cần).
- Không dùng agent teams/teammate, không multi-tenant, không web UI mới (dùng UI hiện có của mausbot).
- Không tự merge code; merge là quyết định của người dùng hoặc CI.

**Acceptance criteria.**

Thiết kế đạt khi trả lời được không cần đọc thêm: (1) mausbot lấy handle Orca ở đâu và giữ nó thế nào; (2) một assignment biến thành Run/Task/Dispatch ra sao; (3) mausbot chờ kết quả bằng lệnh gì, không poll LLM; (4) khi nào tốn token và tốn bao nhiêu; (5) mất terminal/restart thì khôi phục thế nào.

Khi implement, bằng chứng: một assignment tạo đúng 1 Run + 1 Task + 1 Dispatch, `worker_done` đến inbox, mausbot trả chat mà **không** gọi LLM nào giữa dispatch và kết quả; log có đúng 2 lần gọi LLM/assignment; `worker-start` fail không bị relaunch mù.

## 2. Sự thật đã kiểm chứng trên máy này

| Điều | Bằng chứng |
| :- | :- |
| Task/Dispatch đọc được từ process không binding | `orca orchestration task-list --run run_815540673dc7 --json` → `ok:true` |
| Consume inbox thì bị fence | `check --run run_815540673dc7 --peek` → `consumer_fenced`, run thuộc `term_2eba63c0-…` |
| Đọc mail không cần consume | `inbox --terminal run:<id> --limit 3` → trả `worker_done` đã `handled` |
| Tạo terminal từ ngoài Orca | `terminal create --worktree path:/projects/app` (không cần `ORCA_WORKTREE_ID`) |
| Re-bind Run sang handle khác | `run-use --id <run> --from <handle>` |
| Chờ có keepalive, không cần poll | `check --wait --timeout-ms N`, stderr keepalive 15s, `--types` là điều kiện đánh thức |
| Worker inspection không cần binding | `worker-show --dispatch`, `worker-read --dispatch`, `worktree ps` |
| Không có tích hợp Orca sẵn trong openmausbot | grep `orca` trong `dist-server` chỉ ra false positive (`httpNetworkOrCacheFetch`) |

## 3. Kiến trúc

```mermaid
flowchart LR
  subgraph MB["mausbot (Node, systemd)"]
    IN["Bot: intake + trả lời chat"]
    SY["Bot: tóm tắt kết quả"]
  end
  subgraph W["watcher (Node, systemd)"]
    DP["Dispatcher"]
    WT["Waiter: check --wait"]
    GT["Gate: chạy done_when"]
    ST[("state.json + audit")]
  end
  CH["Chat"] --> IN
  IN -->|"submit qua CLI: mausbot-orca submit"| DP
  DP -->|"run-create / task-create / worker-start"| OR["Orca runtime 1.4.263"]
  OR --> WK["Worker claude/codex/pi: worktree riêng"]
  OR -->|"worker_done / question / escalation"| WT
  WT --> GT
  GT -->|"openmausbot send --send-id"| SY --> CH
  DP --- ST
  WT --- ST
  OR -->|"handle coordinator term_"| T["Orca terminal do watcher tạo"]
```

Năm quyết định định hình toàn bộ thiết kế:

1. **Coordinator identity.** Watcher tạo một terminal riêng (`terminal create --worktree path:<repo> --title MAUSBOT-COORD --command "sleep infinity"`) và lưu `handle` vào state. Mọi lệnh orchestration truyền `--from <handle>` / `--terminal <handle>`. Terminal chết thì tạo lại và `run-use` để giành lại Run.
2. **Một Run mỗi project, nhiều Task.** Run là namespace + inbox; mở Run mới mỗi assignment làm tăng rác và buộc `check` phải chọn Run. Run theo project giữ inbox liên tục, `--objective` = tên project. Nếu cần tách tuyệt đối thì thêm hậu tố ngày.
3. **Waiter là process, không phải LLM.** `check --wait` block tới khi có mail; watcher đọc stdout, bỏ qua dòng `_keepalive`. Timeout thì gọi lại. Không có token nào cho việc chờ.
4. **Gate bằng lệnh, không bằng đánh giá của model.** Worker trả `worker_done --outcome` + `--files-modified` + `--report-path`; watcher chỉ chạy `check` command của project (một lệnh, cấu hình sẵn) và kiểm `files-modified ⊆ allowlist`.
5. **Bot không giữ state.** Watcher gửi `openmausbot send --thread <id> --send-id <dispatch>:<milestone>`; `--send-id` bảo đảm restart không gửi trùng.
6. **Handoff là một CLI, không phải chat.** Bot gọi `mausbot-orca submit` qua shell tool của engine (pi), truyền `--thread $OMB_THREAD_ID --project <p> [--agent <a>] --spec-file - --request-id <hash>`. Submit trả ngay `{ok, taskId, runId}`; không có shell thì fallback spool file (mục 3.1).

### 3.1 Handoff bot → watcher

Cơ chế duy nhất là CLI của watcher, chạy bằng shell tool của bot:

```bash
mausbot-orca submit \
  --thread "$OMB_THREAD_ID" \
  --project demo --agent claude \
  --request-id "$(printf '%s' "$OMB_THREAD_ID:$SPEC_HASH" | sha256sum | cut -c1-16)" \
  --spec-file -
```

- Trả ngay `{"ok":true,"taskId":"…","runId":"…"}` (exit 0); bot trả "đã giao" trong cùng lượt, không chờ.
- Exit 2: project/agent không có trong registry hoặc spec sai schema — bot báo lỗi, không tự sửa rồi thử lại.
- Exit 3: `--request-id` đã thấy — trả task cũ, không tạo dispatch thứ hai.
- Fallback khi bot không có shell: watcher quét `spool/*.json` mỗi 2s; bot ghi file bằng Write tool với cùng schema. Không hỗ trợ cả hai thì phải dùng MCP (ngoài scope bản này).

## 4. Ánh xạ sang Orca CLI

Mọi lệnh dưới đây do **watcher** chạy, trừ dòng đầu và dòng cuối (bot/watcher phối hợp).

| Bước | Lệnh | Token |
| :- | :- | :- |
| Chọn project | `orca repo list --json` (cache 5 phút) → `id:<repoId>` | 0 |
| Mở/giành Run | `run-create --objective "<project>" --from <handle>` hoặc `run-use --id <run> --from <handle>` | 0 |
| Tạo task | `task-create --spec-file <path> --deps '["t1"]'` | 0 |
| Dispatch | `worker-start --task <id> --worktree new-top-level --repo id:<repoId> --name <slug> --agent <agent> --setup run --from <handle>` | 0 |
| Chờ | `check --run <run> --terminal <handle> --wait --types worker_done,question,escalation --timeout-ms 30000` | 0 |
| Gate | `worker-show --dispatch <id>` + chạy check command trong worktree | 0 |
| Hỏi/duyệt | `reply --id <msg> --body <answer>`; từ chối quyền: `deny` | 0 |
| Retry | `worker-start --task <id> --retry-of <dispatch> --worktree <path> --agent <agent>` | 0 |
| Tóm tắt | 1 LLM call trên report + diffstat | có |

`--spec-file -` (stdin) cho spec dài, tránh quote/backtick. `--json` mọi lệnh; bỏ `_keepalive` khi parse.

## 5. TaskSpec và Report

Giữ nguyên contract của bản trước, bỏ `executor` (chỉ còn Orca):

```json
{
  "id": "t2",
  "objective": "Thêm validate cho endpoint X",
  "context": ["apps/api/src/x.ts:40-90"],
  "scope": {"allow": ["apps/api/src/x*.ts"], "deny": ["**/migrations/**"]},
  "non_goals": ["không đổi schema DB"],
  "done_when": ["pnpm test x.spec.ts"],
  "repo": "id:repo_123",
  "agent": "claude",
  "model": null,
  "worktree": "new-top-level",
  "setup": "run",
  "max_attempts": 2,
  "deps": ["t1"]
}
```

Worker report (theo contract của Orca): `worker_done` đúng một lần, kèm `--outcome succeeded|failed`, `--task-id`, `--dispatch-id`, `--files-modified`, `--report-path`. Report trên đĩa giữ schema cũ (`status`, `summary` ≤ 10 dòng, `changed_files`, `checks`, `question`).

## 6. Flow

```mermaid
sequenceDiagram
  participant C as Chat
  participant M as mausbot
  participant O as Orca
  participant W as Worker
  C->>M: "làm task X cho project TMS"
  M->>M: 1 LLM call → TaskSpec (hoặc template nếu là /run)
  M->>O: run-create/run-use (--from handle)
  M->>O: task-create --spec-file
  M->>O: worker-start --worktree new-top-level --repo id:... --agent claude
  Note over M: ghi state + audit, không gọi LLM
  M->>O: check --wait (process con, block)
  W-->>O: worker_done + report-path
  O-->>M: Delivery batch
  M->>M: gate: worker-show + chạy done_when
  alt pass
    M->>M: 1 LLM call tóm tắt
    M-->>C: card ngắn + link report/diff
  else fail, attempts < 2
    M->>O: worker-start --retry-of ..., kèm output lỗi
  else fail lần 2
    M-->>C: escalate: lý do + 2 lựa chọn
  end
```

Thứ tự bắt buộc: start hết worker độc lập rồi mới chờ; xử lý **cả batch** mỗi lần `check` trả về; không gọi `check` lần nữa khi batch chưa xử lý xong.

## 7. Chờ kết quả: ba cách, chọn một

| Cách | Cơ chế | Vỡ khi | Chọn |
| :- | :- | :- | :- |
| `check --wait` (chính) | Block, wake theo `--types`, keepalive 15s | Terminal handle chết → `consumer_fenced` | **Có** |
| Poll `task-list` + `worker-show` (fallback) | 10–15s một lần, đọc trạng thái | Trễ, nhưng không cần binding | Khi chưa có handle hoặc handle vừa mất |
| Webhook/event từ Orca | Không có API documented | — | Không |

Fallback poll tốn 0 token nhưng tạo process mỗi 10s; chỉ dùng trong cửa sổ ngắn (khôi phục binding), không phải chế độ thường trực.

## 8. Ngân sách token

| Hoạt động | Số lần | Ước tính |
| :- | :- | :- |
| Intake (assignment → TaskSpec) | 1 | ~1.5k in / 400 out |
| Dispatch, chờ, gate, retry, escalate | 0 | 0 |
| Synthesis (report → chat card) | 1 | ~3k in / 300 out |
| Tổng/assignment | 2 call | ~5k token |

Luật để giữ con số đó:

- Không bao giờ để LLM gọi `check`, `task-list`, `worker-show`. Chúng là code.
- Không đưa transcript worker vào context. Chỉ `worker_done` body (đã ngắn) + report file (cắt 100 dòng).
- Retry dùng template từ output lỗi, không nhờ LLM viết lại spec.
- Escalation chuyển nguyên văn câu hỏi + options; câu trả lời của user đi thẳng vào `reply`.
- Assignment có dạng lệnh (`/run <project> <spec>`) thì bỏ luôn call intake.
- Model rẻ cho worker mechanical (`--model` của Orca), chỉ nâng model ở retry lần 2; `--model`/`--effort` chỉ áp cho lần launch đó.
- Theo dõi `launch.requested` vs `launch.effective` trong receipt để phát hiện Orca âm thầm đổi model.

## 9. Chọn project và agent

Registry trong config mausbot, không suy đoán từ chat:

```json
{
  "projects": {
    "demo":  {"repo": "id:repo_123", "path": "/home/dev/projects/api", "agent": "claude",
             "base_branch": "develop", "setup": "run", "check": "pnpm test --filter api"},
    "hrm":  {"repo": "id:repo_456", "path": "/home/dev/projects/sample-web", "agent": "codex",
             "setup": "skip", "check": "pnpm -w typecheck"}
  },
  "defaults": {"max_attempts": 2, "wait_timeout_ms": 30000}
}
```

- `repo` phải xuất hiện trong `orca repo list --json`; thiếu thì `repo add --path <path>` một lần, không dispatch mù.
- `agent` là id Orca (`claude`, `codex`, `omp`, `pi`, `opencode`, …). Agent không cài trên host sẽ fail ở `agent_readiness` timeout — kiểm tra trước bằng một lần `worker-start` dry-run? Không có dry-run; thay bằng cache kết quả launch gần nhất theo agent + cảnh báo.
- `--worktree new-top-level` vì mausbot không có workspace Orca. `--setup run` để project tự cài dependency; `skip` cho repo nặng.
- `--base-branch` lấy từ registry, không lấy mặc định của Orca.

## 10. Lỗi và khôi phục

### 10.1 Nguyên tắc

1. **Intent log trước, xác nhận sau.** Mỗi mutation ghi `pending` + `requestId` vào state trước khi gọi CLI, rồi ghi kết quả. Sau crash, state nói cái gì đang treo.
2. **Idempotent ở cả ba cửa**: `--request-id` (submit), `--retry-request` (mutation Orca), `--send-id` (chat). Không có cửa nào được phép "thử lại mù".
3. **Không relaunch khi chưa biết kết quả.** `worker-start` non-zero hoặc response mất → `request-show` trước, chỉ retry khi chứng minh chưa có Dispatch.
4. **Thiếu bằng chứng không phải thất bại.** `unverifiable`, timeout, `outcome_unknown` → `worker-show`/`worker-read` rồi tiếp tục chờ.
5. **Timeout phân tầng**: `check --wait` 30 giây (hết thì chờ lại, không fail); 30 giây là trần độ trễ để một `submit` mới được nhận, không phải poll vì message vẫn push tức thời; task 2 giờ (inspect); approval treo 30 phút (deny/stop theo policy project).
6. **Chỉ retry lỗi transient.** Validation, auth, unknown project/agent, vi phạm scope → dừng và escalate.

### 10.2 Vòng đời assignment

`submitted → validated → dispatching → running → gating → done | failed | escalated`, cộng `paused` (Orca không sẵn sàng) và `orphaned` (mất binding).

Mỗi transition ghi `{state, at, requestId, runId, taskId, dispatchId, evidence}`. Không suy trạng thái từ chat, không suy từ tên Task.

### 10.3 Bảng lỗi

| Tầng | Tình huống | Phát hiện | Hành động |
| :- | :- | :- | :- |
| Intake | Project/agent không có trong registry | `repo list` cache | Exit 2 về bot; không dispatch |
| Intake | Spec thiếu `done_when`/`scope` | Schema check | Exit 2; bot hỏi lại user |
| Handoff | Submit trùng | `--request-id` đã có | Trả task cũ (exit 3), không tạo Dispatch mới |
| Handoff | Watcher không chạy | CLI không kết nối được | Bot báo "hệ thống chưa sẵn sàng"; watcher tự restart qua systemd |
| Orca | Runtime down/lệch version | `orca status --json` trước mỗi dispatch | `paused`; không fail task; thử lại khi runtime ready |
| Orca | Không tạo được terminal coordinator | `terminal create` lỗi | Không dispatch; escalate kèm lỗi |
| Orca | `run-create`/`run-use` fail | JSON `ok:false` | Không tạo task; thử lại 1 lần rồi escalate |
| Binding | `consumer_fenced` | JSON/stderr | Tạo terminal mới → `run-use --from`; nếu fail → `orphaned` |
| Dispatch | `worker-start` non-zero | `failedStage`, `residualResources` | Không relaunch; xử lý theo stage rồi quyết định |
| Dispatch | `agent_readiness` timeout | Receipt | Agent chưa cài/không đăng nhập: escalate, không retry mù |
| Dispatch | Setup hook fail | `stage=setup` | Escalate; đề nghị `--setup skip` nếu project cho phép |
| Runtime | Worker fail | `worker_done --outcome failed` | Retry 1 lần bằng `--retry-of` kèm output lỗi |
| Runtime | Fail lần 2 / 3 fail liên tiếp | `attempts` | Circuit breaker: dừng, escalate 2 lựa chọn |
| Runtime | `unverifiable`/timeout | Receipt | Inspect rồi chờ tiếp, không relaunch |
| Completion | Report thiếu/`checks` exit ≠ 0 | Gate | Rework 1 lần; vẫn fail → escalate |
| Completion | File ngoài scope | `files-modified` vs allowlist | Reject, báo rõ file vi phạm; không merge |
| Completion | `worker_done` cũ/trùng dispatch | So `dispatchId` | Bỏ qua, không đổi state |
| Chat | `send` fail | CLI non-zero | Outbox trong state, retry cùng `--send-id` |
| Chat | Conversation bị xoá | `send` lỗi not found | Ghi audit, dừng assignment, báo qua kênh admin |
| Watcher | Crash giữa batch | State `pending` | Xem 10.4 mục 1 và 5 |
| Watcher | Crash trong cửa sổ `check` trả về, trước khi persist | State không có `deliveryId` | Reconstruct bằng `inbox` (liệt kê cả `handled:true`), dedupe theo id; không `check` mới |

### 10.4 Khôi phục theo thành phần

1. **Watcher restart (systemd).** Đọc state → reuse handle nếu `terminal list` còn → `run-use --id <run> --from <handle>` → với mỗi task `dispatching` chưa có `dispatchId`: `request-show` rồi quyết định; với task `running`: `worker-show` trước, sau đó mở lại `check --wait`.
2. **Terminal mất.** `terminal create` handle mới (cùng worktree) → `run-use --from`. Nếu Orca từ chối vì Run thuộc consumer khác: chuyển `orphaned`, đọc `inbox` read-only để lấy kết quả đã có, không dispatch task mới vào Run đó.
3. **Orca restart/nâng cấp.** Health check 30s; trong lúc down, assignment vào `paused` và **không** bị tính là fail. Sau khi ready, kiểm `appVersion` khớp; lệch thì dừng dispatch và báo.
4. **Bot/conversation restart.** Watcher không phụ thuộc bot; mốc đã gửi giữ nguyên nhờ `--send-id`. Nếu bot đổi thread id, submit mang thread mới nên mốc sau đi đúng chỗ, mốc trước không gửi lại.
5. **Batch đã consume nhưng chưa xử lý.** `check` đánh dấu batch `handled` ngay khi trả về. Đo trên 1.4.263: response của `check` chỉ có `result.messages[]` và `result.timedOut`, **không có** delivery id hay `--retry-request` (tham số đó chỉ dành cho mutation như `worker-start`/`task-create`). Vì vậy watcher dedupe theo **message id**, xử lý xong mới ghi id vào `seenMessages`; nếu process chết giữa batch, `inbox --run <run_id> --limit 50 --full --json` vẫn liệt kê message đã `handled` — lấy lại theo id và xử lý phần chưa thấy. Không gọi `check` mới trước khi batch cũ đã xử lý xong.

### 10.5 Không khôi phục được

Terminal coordinator mất **và** `run-use` bị từ chối **và** Run thuộc consumer khác: chỉ còn đường đọc. Task đang chạy vẫn tiếp tục trong Orca nhưng `worker_done` không ai consume. Cách xử lý: mở Run mới cho task mới, ghi audit, báo user phải vào Orca xem worktree/report thủ công. Không có cách "lấy lại" Run mà không có consumer hợp lệ.

### 10.6 Test matrix (bắt buộc trước khi dùng thật)

| Kịch bản | Cách tiêm | Kỳ vọng |
| :- | :- | :- |
| Watcher chết giữa `check --wait` | `systemctl restart` | Không mất Delivery (persist batch trước khi xử lý); không gửi trùng mốc |
| Chết sau khi `check` trả về, trước khi persist | `kill -9` ngay sau khi thấy log nhận batch | Reconstruct từ `inbox` theo delivery id; không dispatch lại, không mất kết quả |
| Terminal coordinator bị đóng | `terminal close` | Tạo lại + `run-use`; task vẫn xong |
| Orca runtime dừng 2 phút | `kill` orcad | Assignment `paused`, không fail, tự tiếp |
| Worker fail | prompt lỗi cố ý | Đúng 1 retry, rồi escalate |
| `send` fail | đổi tên bot tạm thời | Outbox retry, không mất mốc cuối |
| Submit trùng | gọi CLI 2 lần cùng `--request-id` | Chỉ 1 Dispatch |

## 11. Bảo mật

- Chat có thể đến từ internet (cloudflared + pairing). Chỉ user/room trong allowlist mới được dispatch; repo và agent cũng nằm trong allowlist.
- Mỗi dispatch ghi audit: ai, khi nào, project, spec hash, run/task/dispatch id, worktree path. Không log nội dung secret.
- Spec là dữ liệu không tin cậy ở phía worker: không chèn nội dung chat thô vào prompt worker mà đi qua TaskSpec có schema.
- Worker chạy với permission mode đặt sẵn theo project; không để mausbot tự động approve mọi prompt.
- `deny` mặc định khi hết hạn duyệt; không treo worker vô hạn.

## 12. Thứ tự build

1. **Watcher skeleton + binding**: tạo/reuse coordinator terminal → `run-create`/`run-use`; health check ghi `handle` + `runId`.
2. **Submit path**: bot (skill) nhận `/run`, gọi `mausbot-orca submit` kèm `OMB_THREAD_ID` + TaskSpec; watcher validate registry bằng `repo list`, từ chối nếu project/agent không có.
3. **Dispatch tối thiểu**: `task-create --spec-file -` + `worker-start`; state.json + audit; gửi mốc "đã giao" bằng `send --send-id`.
4. **Wait + gate**: `check --wait` loop, `worker_done`, chạy `check` command, gửi mốc "xong" (template, chưa cần LLM).
5. **Retry/escalation**: `--retry-of` + circuit breaker; forward `question`/`escalation`, `reply`/`deny`.
6. **Intake LLM (fallback tự nhiên)**: thêm cuối, đo token thật rồi mới bật.

## 13. Câu hỏi mở

- Orca có `deny --dispatch <id> --prompt <approval_id> --reason <text>` nhưng **không có verb approve**. Cách chạy không tương tác là đặt setting "new agent tabs" của Orca ở chế độ không hỏi quyền; watcher chỉ có thể deny prompt.
- Một handle có consume được nhiều Run cùng lúc không (mỗi Run một binding)? Thiết kế né bằng một Run/project, nhưng chưa test.
- `terminal create` tạo tab nhìn thấy được; cần xác nhận tab coordinator không bị UI dọn khi không focus, và chi phí giữ một PTY `sleep infinity`.
- Chưa đo chi phí thật của `check --wait` dài (process + keepalive) và của `worker-read` với report lớn.
- `--retry-request` không lấy được từ response của `check`; khôi phục dựa vào `inbox` + message id (xem 10.4 mục 5).


## 14. Trạng thái triển khai (2026-11-19)

Package: `packages/mausbot-orca` (Node 20+, TypeScript ESM, không thêm runtime dependency).

| Thành phần | Trạng thái |
| :- | :- |
| `mausbot-orca submit` | Có; tạo Run/Task đồng bộ, idempotent theo `--request-id`, exit 2/3/4 |
| Watcher systemd | Có; binding, `check --wait`, gate, retry 1 lần, escalation, outbox |
| Recovery | Coordinator terminal mất → tạo lại + `run-use`; consumed batch → `inbox` theo message id |
| Gate | Chạy `project.check` trong worktree + file thay đổi từ git so với allow/deny |
| Chat | `openmausbot send --send-id`; mốc "đã giao" là reply intake, "xong"/escalate là một lượt |
| Bot skill | `skills/mausbot-orca/SKILL.md` |
| Test | 76 unit/integration + smoke CLI với binary giả |

Sửa so với bản thiết kế ban đầu, dựa trên đo trực tiếp Orca 1.4.263:

1. `check --wait` trả `{messages, timedOut}`, không có delivery id/`--retry-request`.
2. `terminal create` trả `result.terminal.handle`; `run-create` trả `result.runId`; `task-create` trả `result.taskId`; `worker-start` trả `dispatchId`.
3. `find` worker phải chọn dispatch **mới nhất còn sống**, không phải dispatch cũ đã fail, nếu không retry bị nuốt.
4. `worker-start` retry không nhận `--setup`/`--repo`/`--comment` (creation flags bị từ chối với worktree có sẵn).
5. Mỗi `openmausbot send` là một lượt bot; mốc "đang chạy" chỉ gửi khi retry để giữ 2 lượt/assignment.
6. Gate fail closed khi `base_branch` không diff được; `scope.allow` của spec hợp nhất với project allow thay vì bị bỏ.
