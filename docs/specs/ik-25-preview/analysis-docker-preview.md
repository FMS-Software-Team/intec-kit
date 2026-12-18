# Phân tích — IK-25: bỏ Coolify, preview do intec tự build bằng Docker (v4 — bổ sung vòng đời, tài nguyên, Kanban, queue, lint, verify qua UI/API)

Ngày: 2026-12-09 · Ticket: IK-25 · PR #34 (chưa merge) · nhánh `feat/ik-25-coolify-preview-ai-test` · todo #116
Trạng thái: **Q1–Q3 đã chốt; v4 bổ sung 5 chiều theo yêu cầu 00:35, chờ BA phân tích spec/tài liệu và PO chốt cách chia việc.**

## 0. Yêu cầu nguyên văn
- "Có thể tự code luôn một tính năng như vậy không ? Không phụ thuộc vào coolify nữa"
- PO chốt (00:18): "Bỏ hẳn Coolify: sửa #34 thành Docker trước khi merge" — không merge bản Coolify; worker sửa PR #34, thay provider Coolify bằng provider Docker tự build, gỡ webhook và phần cài đặt Coolify.

Phân loại: Story, thay đổi phạm vi IK-25. Phần ảnh hưởng: queue (substate `preview`), web dashboard (gỡ Settings Coolify + route webhook, thêm xem log), kit skill onboarding, docs, và **mức tiêu thụ tài nguyên của cả máy** (build Docker chạy chung với worker các bot khác).

## 1. Giữ gì, bỏ gì so với PR #34

| Giữ nguyên (không phụ thuộc provider) | Bỏ hẳn |
|---|---|
| Substate `preview?`, vòng test/sửa tối đa `maxTestRounds`, AI tester (agent mới, cùng worktree, 1 tester/`testBackend`), smoke probe, `verdict.md` + header, kiểm bằng chứng theo cơ chế cũ, tiền tố dữ liệu `ik<todo>r<vòng>-`, `inconclusive` không tiêu vòng, review 2 phiên + công tắc tổng, notify tiếng Việt, file tài khoản test 0600 | Adapter HTTP Coolify, `coolify.json`, Settings "Coolify connection", route `POST /hooks/coolify/<token>`, event store webhook, polling deployment, quy tắc "SHA khớp deployment Coolify", `deploymentUuid`/`beDeploymentUuid` trong state, substate `pr-draft`, bước `gh pr ready` |

Khoá cấu hình đổi `coolify:` → `preview:` (chưa merge nên không cần migrate). Toàn bộ test của provider Coolify bị xoá cùng code; **không mang con số "845 test" sang done-means mới** — provider Docker có bộ test riêng.

## 2. Kiến trúc đề xuất

```mermaid
flowchart LR
  A[Worker commit xong<br/>worktree phải sạch] --> B[git archive sha → thư mục tạm<br/>build context = đúng commit]
  B --> C[docker buildx<br/>cap CPU/RAM, 1 build/lúc<br/>tag intec-preview/alias:todo-sha12]
  C --> D[docker run<br/>untrusted: cap-drop, read-only, non-root<br/>--env-file 0600, network backend]
  D --> E[Proxy TLS duy nhất<br/>https://tenantHost/todo → container]
  E --> F[Smoke + tenant probe] --> G[AI tester]
  G -- FAIL --> H[Worker sửa] --> A
  G -- PASS --> I[Review 2 phiên trên worktree] --> J[Push + PR Ready]
  J --> K[CI xanh?] -- đỏ --> H
  K -- xanh --> L[Notify PO: PR + link preview]
```

## 3. Yêu cầu kiểm chứng được

### 3.1 Build (nguồn gốc của image)
- **R-D1** Build từ `git archive <head-sha>` ra thư mục tạm, không build trực tiếp từ worktree; từ chối build khi `git status --porcelain` không rỗng (`blocked · preview-config`, không tiêu vòng).
- **R-D2** Build context không chứa `.git`, `node_modules` của host, `evidence/`, file log build, `.env*`. Có test khẳng định danh sách file trong context.
- **R-D3** Tag `intec-preview/<alias>:t<todo>-r<vòng>-<sha12>`; `image_digest` và `context_digest` ghi vào header `verdict.md`; thiếu một trong hai ⇒ `inconclusive`.
- **R-D4** Chỉ một build chạy tại một lúc (slot `previewBuild`), xếp FIFO theo thời điểm vào preview; chờ slot quá `previewTimeoutMin` ⇒ `blocked · infrastructure`.
- **R-D5** Build tiêu thụ chung `capacity.cpu_budget` (mặc định 3 trên máy 4 core), không có budget riêng; buildx bị cap `--cpu-quota`/`--memory` (mặc định 2 CPU / 3 GB).
- **R-D6** `previewTimeoutMin` mặc định 40 phút; "không tiến triển" = log không dài thêm và không có layer mới trong 10 phút; thời gian chờ slot không tính vào timeout.
- **R-D7** Secret chỉ đi qua `--env-file` (0600) lúc run; `--build-arg` chỉ nhận giá trị công khai (`NEXT_PUBLIC_*`). Test grep `docker history` với token giả phải rỗng.

### 3.2 Chạy container (code worker là untrusted)
- **R-D8** Container preview chạy với `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` + tmpfs cho thư mục cần ghi, user non-root, `--pids-limit`, `--ulimit nofile`; **không** `--privileged`, **không** bind mount host, **không** `--network host`.
- **R-D9** Không container nào publish cổng ra host; **chỉ container proxy** publish đúng một cổng cấu hình (mặc định 9543). Test khẳng định argv.
- **R-D10** Container nối `backendNetwork` cấu hình; trước khi test phải xác minh resolve được backend (vd `demo-be:50051`) và tenant host trỏ đúng container; sai ⇒ `blocked · preview-config`, không tiêu vòng.
- **R-D11** Mongo/PG dùng chung: cấu hình preview bắt buộc dùng **credential read-only** cho Mongo (C12). Onboarding từ chối lưu cấu hình nếu dự án khai Mongo mà không có credential read-only riêng; docs ghi rõ. Với IK-25 (chưa chạy thật) chỉ cần validate + test cấu hình; lần chạy thật đầu tiên ở IK-26 phải chứng minh bằng probe từ trong container (chạm được Mongo/PG với quyền ghi ⇒ finding chặn, dừng thí điểm).
- **R-D12** Lỗi khởi động: exit ≠ 0 trong 60 giây đầu = lỗi code (tính vòng); `OOMKilled` hoặc lỗi docker daemon = hạ tầng (không tính vòng, `blocked · infrastructure`).

### 3.3 Proxy, TLS, hostname
- **R-D13** Một container proxy (Caddy `tls internal`) cho mọi preview, có healthcheck; proxy chết ⇒ `blocked · proxy`, không phải test fail, và không làm sập route của host khác.
- **R-D14** Host preview theo mẫu `<tenantHostPrefix>.t<todo>-r<vòng>.<previewBaseDomain>` với `previewBaseDomain` cấu hình (mặc định `sslip.io` + IP LAN hiện tại, cho phép đổi sang DNS ổn định); giữ `X-Forwarded-Host/Proto`. Không hard-code IP ở nhiều nơi.
- **R-D15** Tester tin CA nội bộ của Caddy thay vì tắt kiểm TLS toàn cục; chỉ fallback `-k` theo từng dự án; verdict ghi `tls: caddy-internal` hoặc `tls: ignored`.
- **R-D16** Quyền xem link preview: ✅ chốt basic auth trên proxy, một tài khoản dùng chung, mật khẩu file 0600; **link gửi PO/notify không chứa `user:pass`**; tester nhận credential qua env như tài khoản test; request không credential trả 401 (có test).

### 3.4 Vòng đời, dọn dẹp, restart
- **R-D17** Mọi tài nguyên preview mang nhãn `intec.preview=1`, `intec.todo=<id>`, `intec.round=<n>`; mở rộng `planReap`/`todo stack list|reap` để thấy và dọn đúng nhãn đó; lệnh dọn từ chối mọi thứ thiếu nhãn (test 2 todo cùng lúc: dọn A không đụng B).
- **R-D18** Restart intec giữa luồng: lần `todo run` đầu tiên reconcile theo nhãn — todo đang ở substate preview ⇒ adopt; todo đã xong/không tồn tại ⇒ `rm -f` + xoá image cũ; nhãn lạ ⇒ không chạm, chỉ log.
- **R-D19** Rebuild vòng 2/3: `docker rm -f` container cũ **trước** khi run container mới, image tag mới.
- **R-D20** Cancel todo khi đang build ⇒ kill tiến trình build trong ≤ 30 giây và nhả slot.
- **R-D21** Giữ image vòng hiện tại + vòng trước, xoá cũ hơn khi dọn. Preview ở `blocked` giữ `previewKeepHours` (mặc định 4); sau approve giữ tới khi merge/PR đóng rồi dọn.
- **R-D22** Không tự chạy `docker builder prune`/`system prune` khi có build hoặc verify đang chạy; chỉ prune build cache (không prune image/volume) khi preflight dưới ngưỡng và không có việc nào chạy, rồi kiểm lại; vẫn dưới ngưỡng ⇒ `blocked · disk`.

### 3.5 Đĩa và an toàn queue
- **R-D23** Ngưỡng đĩa dùng chung thang `capacity.disk_floor_gb` (25, đo trên `DockerRootDir`); preview thêm `preview.diskFloorGb` mặc định 30 và phải ≥ `disk_floor_gb`; preflight yêu cầu thêm `max(30, imageSize×3)`. Gate fail ⇒ **không gọi `docker build` nào** (test trên runner giả).
- **R-D24** Ghi `todos.yaml` atomic (tmp + rename) và có test hành vi khi ghi lỗi/đầy đĩa — vì ENOSPC giữa lúc ghi làm hỏng queue của **mọi** bot, không riêng preview. Thay đổi này không đổi hành vi quan sát được, chỉ chống mất file.

### 3.6 Log, hiển thị, thông báo
- **R-D25** Log build ghi ngoài worktree: `~/.config/intec/preview-logs/<todo>-r<vòng>.log`, quyền 0600, che theo mẫu secret trước khi hiển thị, tail tối đa 2 MB, xoá cùng lúc dọn preview.
- **R-D26** Dashboard phục vụ log theo `todo id` trong phiên đã đăng nhập, **không** nhận đường dẫn tuỳ ý (chống directory traversal).
- **R-D27** Notify nêu rõ đang ở vòng nào và đang build (≈20–30 phút), để PO không thấy im lặng.

### 3.7 Push, PR, CI, review
- **R-D28** Review 2 phiên đọc diff **trên worktree** (chưa có PR); `gh pr ready` và substate `pr-draft` bị bỏ.
- **R-D29** Trước khi push: rebase lên `dev`; rebase không đổi nội dung ⇒ không chạy lại test, có đổi ⇒ chạy lại smoke (không chạy full test).
- **R-D30** CI đỏ sau khi mở PR ⇒ quay lại worker, **không** tiêu vòng test AI (dùng ngân sách review hiện có, tối đa 4 vòng).
- **R-D31** PR đã mở từ lần trước mà bị đóng giữa 2 vòng ⇒ `blocked · PR closed`, dọn container.

### 3.8 Onboarding và tài liệu
- **R-D32** Skill `ik-coolify-onboarding` đổi thành `ik-preview-onboarding` cùng lượt với code; `intec preview plan <repo>` in kế hoạch (port, env, submodule, DB test, tài khoản test, network backend) và chỉ làm thật khi người duyệt xác nhận.
- **R-D33** Template compose/network không chứa secret, được commit trong repo; giá trị thật ở `~/.config/intec/stacks/`.
- **R-D34** Docs: `docs/previews.md` (thay `coolify-previews.md`), README, DESIGN, `--help`; nêu rõ "dữ liệu test, không phải môi trường thật" nếu preview dùng DB dùng chung.

## 4. BA/QA chỉ ra lệch — đã sửa trong v2

| Điểm | Nháp v1 | v2 |
|---|---|---|
| Ngưỡng đĩa | 10 GB tự đặt | dùng `disk_floor_gb` 25 + `preview.diskFloorGb` 30, đo trên `DockerRootDir` |
| Nhãn, dọn | bộ dọn riêng | `intec.preview=1` + `intec.todo` + mở rộng `planReap`/`todo stack` |
| CPU | container 1.5 CPU, build không tính | build trừ vào `cpu_budget` 3, cap buildx 2 CPU |
| Cổng | "không publish cổng" | chỉ **proxy** publish 9543 |
| Build context | từ worktree | `git archive sha` ra thư mục tạm, worktree phải sạch |
| Danh tính bản test | SHA | `image_digest` + `context_digest` + `env_fingerprint` |
| Bảo mật container | vài flag | cap-drop ALL, no-new-privileges, read-only, non-root, pids/nofile |
| Mongo | "nên read-only" | **bắt buộc**, thiếu thì chặn giao |
| Log build | file trong worktree | ngoài worktree, 0600, che secret, phục vụ theo todo id |
| Link preview | không bàn | PO chốt: LAN-only / basic auth / allowlist IP |
| TLS | `ignoreHTTPSErrors` | tin CA Caddy, verdict ghi chế độ |
| PR/CI | PR nháp sớm | PO chốt thời điểm; CI đỏ có ngân sách riêng |
| Test cũ | "845 xanh" làm bằng chứng | bộ test provider Docker riêng; test Coolify xoá cùng code |

## 5. Done means (kiểm được)

1. `rg -i coolify src web docs skills --glob '!**/dist/**'` rỗng (miễn `plans/`, `CHANGELOG`, `dist`, `node_modules`).
2. Runner giả: build ok → run → proxy → tester PASS → PR Ready; build fail ⇒ `blocked · infrastructure` và **không có** lệnh `run`; FAIL ×3 ⇒ blocked.
3. Worktree bẩn ⇒ từ chối build, không tiêu vòng; context build không có `.git`/`node_modules`/`evidence`/log.
4. argv: không `-e KEY=VAL`, không secret; env-file 0600; thiếu quyền ⇒ refuse.
5. Flags container đúng R-D8/R-D9; `docker inspect` khớp; không `--privileged`, không `-v`, không `-p` (trừ proxy).
6. Dọn: đúng nhãn + đúng todo mới xoá; gọi 2 lần vẫn OK; nhãn lạ bị từ chối; dọn A không đụng B.
7. Reconcile sau restart: adopt / xoá / không chạm đúng 3 nhánh.
8. Cancel giữa build ⇒ kill ≤ 30 giây, slot nhả (đo bằng fake runner có timestamp).
9. Đĩa dưới ngưỡng ⇒ không lệnh `docker build` nào; prune chỉ chạm build cache (assert danh sách lệnh).
10. Hai todo xong cùng lúc ⇒ hai khoảng [start,end] build không giao nhau.
11. `todos.yaml` ghi atomic: test mô phỏng lỗi ghi giữa chừng ⇒ file cũ còn nguyên, queue đọc lại được.
12. Đổi SHA ⇒ tag mới, `image_digest` mới trong verdict; image cũ bị xoá.
13. Proxy: route theo host, host lạ 404, 1 host lỗi không ảnh hưởng host khác.
14. Dự án không có `preview:` ⇒ snapshot chuỗi lệnh y như cũ; toàn bộ test cũ vẫn xanh.
15. Docker thật: fixture nhỏ trong `tests/fixtures` chạy trọn build → run → proxy HTTPS → `curl` 200 → dọn.
16. Docker thật: fixture nhỏ trong `tests/fixtures` chạy trọn build → run → proxy HTTPS + basic auth (401 khi thiếu credential, 200 khi đủ) → dọn.
17. Từ trong container preview (fixture): probe Internet/PG/Mongo và **ghi lại** cái gì chạm được; nếu cấu hình cho phép credential ghi ⇒ test đỏ.
18. Handoff mới thay handoff cũ, có bảng bằng chứng (test, số đo, kết quả probe mạng).

## 5b. Điều kiện tiên quyết khi chạy thật (IK-26, không chặn IK-25)
- Mongo credential read-only cho preview; PG test dùng user hạn chế.
- Đĩa trống ≥ 30 GB (hiện 23 GB — cần dọn build cache 20,6 GB trước).
- Hostname preview ổn định (không phụ thuộc IP DHCP) hoặc chấp nhận đổi IP có kiểm tra.
- Network backend chứa `demo-be`; hiện máy này **không có** container demo nào đang chạy.
- File basic auth 0600 cho proxy.
- Số đo build demo-web thật (thời gian, delta đĩa, load, kích thước image) lấy tại đây để chốt `previewTimeoutMin` và ngưỡng đĩa.

## 6. Kế hoạch test
- **Unit, docker giả**: các mục 2–14, 15 (adapter tiêm được, không gọi docker thật).
- **Docker thật, tối thiểu**: fixture nhỏ; một lần build demo-web thật để lấy số đo; probe mạng từ trong container.
- **Không** lấy "845 test cũ" làm bằng chứng cho provider mới.

## 7. Ngoài phạm vi
Dời demo-be/PG/Redis khỏi Coolify và gỡ Coolify khỏi máy (IK-26/ops); preview nhiều repo trong một task; app dùng docker-compose; build từ xa; thay Caddy bằng dịch vụ khác.

## 8. Quyết định PO — đã chốt

| # | Quyết định | Hệ quả kéo theo |
|---|---|---|
| Q1 | Chỉ push + mở PR **Ready** khi test AI và review 2 phiên đều đạt | Bỏ `pr-draft` + `gh pr ready`; review đọc diff trên worktree; CI đỏ quay worker bằng ngân sách review, không tiêu vòng test; rebase trước push (R-D28…R-D30) |
| Q2 | Basic auth trên proxy, một tài khoản dùng chung, mật khẩu file 0600 | 401 khi thiếu credential; link gửi PO không chứa `user:pass`; tester nhận credential qua env (R-D16) |
| Q3 | intec chỉ seed dữ liệu test có tiền tố, **không** migrate/reset | Schema lệch ⇒ `inconclusive`, không tiêu vòng; migrate thuộc IK-26/ops (R-D11) |

## 9. Ảnh hưởng dây chuyền
- Chỉ dự án khai báo `preview:` đổi luồng; dự án khác giữ nguyên (có snapshot test).
- Bớt một route webhook không cần đăng nhập (giảm bề mặt tấn công), nhưng **tăng** rủi ro mới: code worker chạy trong container trên chính máy, cùng network với backend dùng chung.
- Build Docker chạy chung 4 CPU với worker của mọi bot: 1 build ≈ 20–30 phút full-load; phải cap và chỉ 1 build.
- Đĩa hiện 23 GB trống / 90% dùng, build cache 20,6 GB: preflight + prune cache + ghi `todos.yaml` atomic để không làm hỏng queue của mọi dự án.
- IK-26 (demo-web chạy thật) **bị chặn bởi** việc backend có network ổn định: trong lúc thí điểm có thể join network Coolify hiện có, nhưng muốn gỡ Coolify thì phải có compose riêng trước.

## 10. Rủi ro còn lại
| Rủi ro | Mức | Xử lý |
|---|---|---|
| Dockerfile do worker viết chạy trên host, chạm backend/Mongo | Cao nhất | R-D8, R-D11; nếu chưa có Mongo read-only ⇒ không giao |
| ENOSPC làm hỏng `todos.yaml` của mọi bot | Cao | R-D23, R-D24, prune cache có điều kiện |
| Build bóp CPU worker khác | Cao | R-D4, R-D5, notify có thời lượng |
| Image khác commit (worktree bẩn, log trong context) | Cao | R-D1, R-D2, R-D3 |
| Container/image mồ côi sau restart | TB-Cao | R-D17, R-D18 |
| Proxy là điểm chết duy nhất | TB | R-D13 |
| IP LAN đổi (DHCP) làm hỏng URL | TB | R-D14, probe tenant mỗi vòng |
| Secret lọt qua build-arg/image history | TB | R-D7 |
| TLS bị tắt kiểm toàn cục | TB | R-D15 |
## 11. Cách thực thi sau khi PO duyệt
- Worker sửa trên **đúng nhánh và worktree của #116** (`feat/ik-25-coolify-preview-ai-test`), commit theo từng bước để mất kết nối không mất việc; không tạo nhánh/worktree mới.
- Brief viết 100% tiếng Anh, chứa R-D1…R-D34, done-means mục 5, điều kiện tiên quyết 5b (ghi rõ IK-26 chịu phần chạy thật), lệnh verify chạy FOREGROUND.
- Worker **không push**; em kiểm handoff, tự chạy `npm run build` + `npm test`, soát diff không lộ secret và không dính `plans/`, rồi push và mở PR Ready vào `dev`.
- Không hỏi lại BA/QA: cả ba lựa chọn PO vừa chốt trùng đúng phương án họ đã đánh giá (BA đề xuất basic auth; QA yêu cầu Mongo read-only và ngân sách CI riêng).

## 12. Bổ sung v4 — năm chiều PO yêu cầu (00:35)

Mục tiêu PO nêu: **agent verify lại đúng tính năng vừa làm được ngay qua giao diện hoặc API của chính intec**, không phải hỏi PO hay mở worktree. Target: web dashboard + HTTP API.

### 12.1 Vòng đời (lifecycle)

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: có slot worker
  running --> linting: worker commit xong
  linting --> fixing: lint/typecheck fail
  fixing --> linting
  linting --> building: lint pass
  building --> starting: image xong
  starting --> testing: container health OK
  testing --> fixing: FAIL, vòng < 3
  fixing --> building: sửa xong
  testing --> blocked: FAIL vòng 3
  testing --> reviewing: PASS
  reviewing --> fixing: findings
  reviewing --> pr_open: review đạt
  pr_open --> fixing: CI đỏ
  pr_open --> ready: CI xanh
  ready --> merged: PO merge
  building --> blocked: hạ tầng / quá giờ
  starting --> blocked: exit≠0 / OOM
  queued --> cancelled
  merged --> [*]
```

- **R-V1** Một module state machine duy nhất (`preview-lifecycle`), mọi chuyển trạng thái ghi journal append-only `{from,to,at,actor,reason,round}` và cập nhật `todos.yaml`; state lạ đọc tolerant, không làm mất todo.
- **R-V2** Chuyển trạng thái sai thứ tự bị từ chối kèm lý do, không im lặng; chuyển lặp (idempotent) không tạo bản ghi trùng.
- **R-V3** Thời gian từng pha được tính và hiển thị (queue, build, test, fix, review, CI) — trả lời "thời gian đi đâu".
- **R-V4** Giữ preview 4 giờ khi `blocked`; sau `ready` giữ tới merge/PR đóng; trạng thái kết thúc giải phóng tài nguyên; journal giữ 30 ngày.
- **R-V5** Restart giữa luồng: dựng lại đúng trạng thái từ journal + nhãn Docker, không nhân đôi vòng, không mất round đã đếm.

### 12.2 Tài nguyên

- **R-V6** Một mô hình capacity duy nhất: slot worker, slot `previewBuild` (1), `cpu_budget`, `disk_floor_gb`, quota mỗi preview (mặc định 1.5 CPU / 2 GB / pids / nofile) — tất cả trong `capacity`, không có budget thứ hai.
- **R-V7** Lấy mẫu `docker stats` mỗi 15 giây cho container preview; hiển thị CPU/RAM/disk delta theo todo; cảnh báo ở 75% và 90% quota.
- **R-V8** Tính dung lượng theo `DockerRootDir`: trống, build cache, delta của todo; preflight trước build; prune chỉ build cache khi dưới ngưỡng và không có build/verify chạy.
- **R-V9** Build và verify chia sẻ `cpu_budget`: verify đang chạy thì build bị cap hoặc chờ, không để worker khác đói.
- **R-V10** Không tài nguyên mồ côi: nhãn `intec.preview=1`; `intec todo stack list` hiện preview + QA + container lạ; `reap` chỉ xoá đúng nhãn.

### 12.3 Kanban (web)

- **R-V11** Bảng Kanban trong dashboard, cột theo vòng đời: `Queue · Running · Build/Test · Fixing · Review · Ready · Blocked`; thẻ hiện id, tiêu đề, project, agent/model, vòng `n/3`, link preview (kèm tên đăng nhập basic auth, **không** mật khẩu), thời lượng từng pha, chip tài nguyên, lý do chặn.
- **R-V12** Kanban chỉ đọc, trừ các hành động đã có (approve/cancel/retry/send) với xác nhận.
- **R-V13** Dùng được ở 360 px: cột cuộn ngang trong khung, thẻ xếp dọc, không tràn trang.
- **R-V14** Cập nhật qua SSE như hiện có, không reload cả trang; mất kết nối thì tự nối lại và đồng bộ lại.
- **R-V15** Lọc theo project, trạng thái, agent, "chỉ của tôi".

### 12.4 Queue

- **R-V16** Màn queue: vị trí chờ, chờ từ khi nào, slot đang dùng (worker N/M, build 0/1), ETA; build FIFO theo thời điểm vào preview.
- **R-V17** Hành động queue: pause/resume (toàn cục hoặc theo project), cancel, retry, đổi ưu tiên (chỉ PO hoặc người có quyền); mọi hành động ghi journal.
- **R-V18** API ngang quyền với UI: `GET /api/queue`, `GET /api/todos`, `GET /api/todos/:id`, `GET /api/capacity` trả cùng dữ liệu Kanban/queue hiển thị, có `schemaVersion`.
- **R-V19** Thời gian chờ slot build không tính vào `previewTimeoutMin`; hiển thị "đang chờ slot build" thay vì "đang build".

### 12.5 Lint

- **R-V20** Trước build, chạy lint/typecheck của **repo đích** nếu `package.json` có script (`lint`, `typecheck`); fail ⇒ trả worker ngay, **không tiêu vòng test**, có trần riêng 5 lần sửa lint; log N lỗi đầu.
- **R-V21** intec-kit tự có lint + `npm run lint`, chạy trong CI; baseline cho code cũ (chỉ báo, không chặn), lỗi mới thì chặn.
- **R-V22** Lint chạy trong giới hạn tài nguyên, không cài mạng, dùng `node_modules` sẵn có; quá 10 phút ⇒ `blocked · infrastructure`.

### 12.6 Verify qua UI/API (mục tiêu chính)

- **R-V23** Mỗi tiêu chí nghiệm thu khai báo kiểu verify: `{type:"api", method, path, expectStatus, jsonPath}` hoặc `{type:"ui", steps, expectText/selector, screenshot:true}`; tiêu chí không khai báo kiểu ⇒ không được tính PASS.
- **R-V24** Tester chạy cả hai kiểu và ghi bằng chứng tương ứng: API ghi request/response tóm tắt + status; UI ghi DOM/screenshot. PASS thiếu bằng chứng đúng kiểu ⇒ FAIL (mở rộng cơ chế evidence hiện có).
- **R-V25** Repo chỉ có API phải có `/healthz` + build info (commit, `image_digest`) để tester và agent xác nhận đúng bản đang chạy; thiếu ⇒ `blocked · preview-config`.
- **R-V26** CLI và API trả cùng một shape: `intec todo show <id> --json` = `GET /api/todos/:id`; agent khác poll được mà không cần UI.
- **R-V27** Docs có công thức verify cho agent: URL preview + basic auth, lệnh curl API, cách đọc `verdict.md` và `GET /api/todos/:id`.

### 12.7 Done means bổ sung cho v4
20. Mọi chuyển trạng thái trong sơ đồ 12.1 có test; chuyển sai bị từ chối; journal đủ `{from,to,at,actor,reason,round}`.
21. Restart ở mỗi pha (queued/building/testing/reviewing/pr_open) ⇒ trạng thái và số vòng đúng, không nhân đôi.
22. `GET /api/queue|todos|todos/:id|capacity` trả đủ trường như Kanban; CLI `--json` khớp API (test so sánh).
23. Kanban render đúng 7 cột, 360 px không tràn, SSE cập nhật không reload.
24. Capacity panel hiện đúng số đo thật (so với `docker stats` và `df`); cảnh báo 75%/90%.
25. Queue pause/resume/priority có test; build FIFO; "chờ slot" không bị tính timeout.
26. Lint fail ⇒ không gọi `docker build` (assert runner giả), không tiêu vòng test, trần 5 lần.
27. Tiêu chí `api` chạy bằng HTTP thật trong fixture; PASS thiếu response evidence ⇒ FAIL; tiêu chí không khai kiểu ⇒ không PASS.
28. `intec lint` của chính repo xanh trong CI, baseline cũ không chặn.

## 13. Phân kỳ — PO chốt 2026-12-09 01:10: tách 2 todo trên **cùng nhánh**
Phần v4 làm khối lượng gần gấp đôi provider Docker, nên chia làm hai todo tuần tự trên cùng nhánh/worktree của #116 (`feat/ik-25-coolify-preview-ai-test`), mỗi todo một PR base `dev`:
- **IK-25a (bắt buộc trước):** provider Docker (R-D1…R-D34) + vòng đời (R-V1…R-V5) + tài nguyên (R-V6…R-V10) + lint gate (R-V20, R-V22) + API/CLI verify (R-V18, R-V23…R-V27). Đây là phần mở khoá IK-26.
- **IK-25b (sau khi 25a xanh):** Kanban + màn queue + capacity panel (R-V11…R-V17, R-V19, R-V21).
Lý do: phần máy chạy được (provider + API) là thứ agent cần để tự verify; Kanban là lớp hiển thị, làm sau không chặn ai và dễ review hơn.

Ràng buộc khi chia: 25a phải xanh build/test + review xong mới mở 25b; 25b không được sửa hành vi preview đã chốt ở 25a mà chỉ thêm lớp hiển thị + hành động queue; tài liệu §14.4 chia theo todo — `docs/previews.md`, skill, `--help`, API (25a) và Kanban/queue panel (25b) trong cùng PR tương ứng.

> **Sửa 01:35 — xem §15.2 #7.** Giữ nguyên ý PO (25b chỉ mở sau khi 25a xong) nhưng không dùng chung một nhánh: 25b cắt từ nhánh 25a và mở **PR xếp tầng** (base = nhánh 25a), 25a merge `dev` trước rồi PR 25b mới retarget về `dev`. Một todo ↔ một nhánh ↔ một PR, đúng Q1.

## 14. BA v3 — spec/BR/tài liệu đã gộp (01:05)

### 14.1 Tám quy tắc cũ mất dấu khi bỏ Coolify — khai lại thành R-D35…R-D42

| Mã | Quy tắc | Kiểm bằng |
|---|---|---|
| R-D35 | Slot tester (`testBackend`) vẫn là tài nguyên riêng: chờ slot **không** tính vào `previewTimeoutMin` | fake clock: chờ 40 phút trong hàng đợi tester → không `blocked` |
| R-D36 | Evidence enforcement giữ nguyên: file phải tồn tại, size > 0, mtime trong cửa sổ vòng; AC cần đăng nhập thì phải có ảnh chụp | fixture verdict thiếu ảnh → FAIL |
| R-D37 | Dữ liệu test theo prefix `ik<todo>r<vòng>-`; verdict ghi `db_state: shared` | grep verdict; đếm bản ghi sau seed |
| R-D38 | `pr-in-use` (1 todo ↔ 1 nhánh ↔ 1 PR) kiểm ở **lúc push**, không phải lúc build | test 2 todo cùng nhánh → todo thứ hai `blocked · pr-in-use` |
| R-D39 | `--after <backend>` vẫn là điều kiện chờ backend up trước khi build/smoke | fake runner: chưa up → 0 lệnh `docker build` |
| R-D40 | Dọn dẹp chỉ đụng tài nguyên đúng nhãn preview; tài nguyên lạ bị bỏ qua và ghi log, **không** xoá | test container không nhãn cạnh container preview |
| R-D41 | Verdict đổi `deployment_uuid` → `image_digest`, và giữ đủ bộ backend: `be_image_digest`, `be_sha`, `schema_fingerprint` | verdict thiếu 3 trường backend → `inconclusive` |
| R-D42 | Field webhook (`fallbackPollMin`, `appUuid`, route webhook) bị **xoá khỏi type**, không để parse im lặng; `coolify:` bị từ chối kèm hướng dẫn chuyển sang `preview:` | test parse: `coolify:` → lỗi có message hướng dẫn |

### 14.2 Mười bốn BR mới thành R-PV-01…R-PV-14

| Mã | Quy tắc | Kiểm bằng |
|---|---|---|
| R-PV-01 | Docs phải có **bảng trạng thái × tài nguyên** (container / image / log / route / seed còn hay mất ở `building|testing|fixing|reviewing|ready|merged|cancelled|blocked`); code phải khớp bảng từng ô | test từng ô + docs review |
| R-PV-02 | Nhãn tài nguyên mang cả vòng: `intec.preview=1`, `intec.todo=<id>`, `intec.round=<n>` | `docker inspect` 2 vòng → 2 nhãn khác nhau |
| R-PV-03 | Cùng todo nhiều vòng ⇒ một route duy nhất, proxy thay route cũ (không tạo host thứ hai) | 2 vòng liên tiếp → 1 route |
| R-PV-04 | Người xem link: PO, tester, worker; access log ghi user nhưng **không** ghi header `Authorization` | 401/200 + grep log |
| R-PV-05 | PO mở link qua nút "Mở preview" trong dashboard: đọc file 0600 phía server, trả credential qua API đã đăng nhập; notify **không** chứa `user:pass` | API không login → không trả credential |
| R-PV-06 | Xoay mật khẩu basic auth mỗi 30 ngày và mỗi lần offboard; credential cũ 401 ngay | reload proxy + curl |
| R-PV-07 | Build fail ⇒ notify có exit code + 100 dòng cuối **đã redact** | fixture build fail có token giả |
| R-PV-08 | Seed chạy **sau** container up, **trước** smoke; seed fail ⇒ `preview-config`, 0 vòng | fake runner đếm thứ tự |
| R-PV-09 | Mỗi vòng ghi `schema_fingerprint`; đổi giữa các vòng ⇒ `inconclusive` | đổi giá trị giả lập |
| R-PV-10 | Dữ liệu seed giữ tới khi dọn preview (kể cả sau PASS), không xoá ngay | đếm bản ghi sau approve |
| R-PV-11 | Seed tuyệt đối không `UPDATE`/`DELETE` bản ghi ngoài prefix (mọi câu SQL phải có `WHERE` prefix) | review SQL sinh ra + test |
| R-PV-12 | Push fail (auth/mạng/protected) ⇒ `blocked · push`, giữ container + log, **không** tiêu vòng test | fake `git push` exit 1 |
| R-PV-13 | PR chỉ tạo **một lần**; vòng review-fix sau dùng lại PR đó | 2 lần pass review → 1 PR |
| R-PV-14 | Verdict ghi `base_sha` sau rebase | header bắt buộc |

Sáu BR còn lại của BA đã trùng yêu cầu có sẵn, chỉ chốt thêm chi tiết: BR-PV-03 → R-D18; BR-PV-08/10 → R-D25/R-D26; BR-PV-17 → R-D27 (thêm link + cách mở); BR-PV-18 → R-D30 (chốt **4 vòng** riêng, reset mỗi lần push commit mới, CI đỏ do hạ tầng không tiêu vòng); BR-PV-19 → R-D29 (conflict ⇒ `blocked · rebase`, cần người).

Tổng yêu cầu kiểm chứng được của bản chốt: **83** (R-D1…R-D42, R-V1…R-V27, R-PV-01…R-PV-14).

### 14.3 Bảy điểm lệch hạ tầng — em tự chốt, không cần hỏi PO

| # | Điểm | Chốt |
|---|---|---|
| 1 | Ngưỡng đĩa | Dùng chung `capacity.disk_floor_gb` = 25 GB đo trên `DockerRootDir`; preview **không** có ngưỡng riêng |
| 2 | Nhãn + dọn | `intec.preview=1` + `intec.todo` + `intec.round`; mở rộng `planReap` sẵn có, **không** viết bộ dọn thứ hai; `intec todo stack list/reap` phải thấy preview |
| 3 | CPU | Build trừ vào `cpu_budget` = 3; buildx cap 2 CPU / 3 GB; chỉ 1 build tại một thời điểm (FIFO) |
| 4 | Cổng | **Chỉ** container proxy publish 9543; container preview không publish cổng nào |
| 5 | Cách PO mở link | Nút "Mở preview" trong dashboard (R-PV-05, phương án a của BA) |
| 6 | Seed | Giữ tới khi dọn preview; prefix `ik<todo>r<vòng>-`; cấm SQL không `WHERE` prefix; không migrate/reset (Q3) |
| 7 | Tên & file cấu hình | `~/.config/intec/preview.json` + `preview-logs/`; xoá `coolify.json`, `coolify-events.json` (không migrate) |

### 14.4 Đề cương tài liệu phải sửa trong **cùng PR**

- **`docs/previews.md`** (xoá `docs/coolify-previews.md`) — 13 mục: cảnh báo "dữ liệu test dùng chung"; what changed; block `preview:` + bảng đầy đủ field (và field bị bỏ); yêu cầu máy; kiến trúc + ranh giới tin cậy (code worker là untrusted); bảng vòng đời × tài nguyên + nhãn + reconcile sau restart; quyền xem & bảo mật (basic auth, file 0600, cách PO mở, rotation, redact); luồng queue + bảng lý do `blocked`; tester contract (env `QA_BASE_URL`, `QA_USERNAME/PASSWORD`, CA, prefix, bảng trường verdict, evidence); build log (path, retention, route, redact); onboarding/offboarding (`intec preview plan`, refusal, seed-only, `~/.config/intec/stacks/`); backward compat từ chối `coolify:`; known limitations + troubleshooting.
- **Skill** `ik-coolify-onboarding` → `ik-preview-onboarding` (sửa `kit.manifest.json` path + description), thêm bước refusal và offboarding không drop DB khi chưa xác nhận.
- **README / DESIGN.md / `--help`**: bỏ Coolify + webhook + Settings; thêm prerequisite host và `intec preview plan`.
- **`web/`**: xoá section Settings Coolify, thêm route log theo `todo id` và nút mở preview.
- **CHANGELOG**: một mục "replaced Coolify provider with local Docker preview".
- Chỗ phải ghi "dữ liệu test, không phải môi trường thật": đầu `docs/previews.md`, mục seed, block README, Step 3 skill, **badge trên thẻ preview ở dashboard**, header verdict `db_state: shared`.

### 14.5 Thuật ngữ thống nhất

`CoolifyProjectConfig`→`PreviewProjectConfig`; `parseCoolifyConfig`→`parsePreviewConfig`; `CoolifyConfigError`→`PreviewConfigError`; `COOLIFY_*`→`PREVIEW_*`; `src/coolify.ts` xoá, tách `src/preview-config.ts` + `src/docker-preview.ts` (giữ `src/preview.ts` làm flow); bỏ `appUuid`, `fallbackPollMin`, `previewHostTemplate`; `httpsPort: 9443`→`proxyPort: 9543`; `deployment_uuid`→`image_digest`; `deploymentUrl`→`preview_url`; bỏ phase `pr-draft`; lý do `coolify-config`→`preview-config`, `auth`→`proxy-auth` (giữ `auth` cho login app); verdict `tls: caddy-internal|ignored`.

### 14.6 Còn treo — đã đóng ở §15

1. ~~BA cắt mất mục 5 "5 điểm chặn giao worker"~~ → BA đã trả đủ; 8 điểm chặn được gỡ ở §15.2.
2. ~~PO chưa trả lời câu chia việc~~ → PO chốt 01:10: tách 2 todo (ghi ở §13, sửa nhánh ở §15.2 #7).

## 15. v5 — gỡ 8 điểm chặn của BA (01:40)

### 15.1 Sự thật đã kiểm trên `main` trước khi quyết

| Điều BA nói | Kiểm được | Bằng chứng |
|---|---|---|
| Repo không có lint | **Đúng** | `package.json` chỉ có `build`, `test`, `build:*`, `version`, `eval:live`; devDependencies chỉ `@types/node`, `typescript`, `vitest` |
| CI không có bước lint | **Đúng** | `.github/workflows/ci.yml` chỉ `version:check`, `build`, `test`, smoke CLI |
| Dashboard chỉ một mật khẩu, không role | **Đúng** | `src/dashboard/auth.ts:6` — "one password per machine"; không có user/role/scope |
| `/api/state` chưa có `schemaVersion` | **Đúng** | `grep -r schemaVersion src web/src` → 0 kết quả |
| `todo show` chưa có `--json` | **Đúng** | `src/commands.ts:405` — chỉ `todo list`, `project resolve`, `todo verify`, `todo wait` có `--json` |
| `capacity` đã có 3 CPU / 25 GB / band 3100–3999 | **Đúng** | `src/verify.ts:28–32`; `pickVerifySlot` chia cổng từ `port_band` (dòng 236) |
| API hiện có | **Đúng, rộng hơn BA nêu** | `/api/state`, `/api/state.md`, `/api/todos/<id>.md`, `/api/events` (SSE), `approve/cancel/retry/send` |
| `src/preview.ts`, `src/coolify.ts` trên `main` | **Không có** | Chỉ có ở nhánh 25; `main` không có `preview` trong `src/types.ts` |

Hệ quả: mọi yêu cầu dựa trên "đã có role", "đã có lint", "đã có `--json`" phải viết lại thành **việc phải làm**, không phải việc tận dụng.

### 15.2 Bảy quyết định gỡ chặn

| # | Điểm chặn | Quyết định | Kiểm bằng |
|---|---|---|---|
| 1 | **V1** tạo state machine thứ hai, `blocked` không có đường ra | Lifecycle là **hàm dẫn xuất**, không lưu: sự thật nằm ở `todos.yaml` (`state` + `run.phase` + `preview`), `preview-journal.jsonl` chỉ là audit append-only. Thêm `blocked → queued` (retry/unblock) và `cancelled` từ mọi trạng thái trừ `merged`. | Sửa tay journal → API/CLI vẫn đúng; xoá journal → state vẫn đúng; test từng cặp chuyển |
| 2 | **V23** thiếu khai kiểu ⇒ FAIL hay inconclusive; AC khai ở đâu | AC khai trong **cùng file brief**, block YAML `verify:` (id, type, request/expect hoặc steps). Thiếu/không parse ⇒ `inconclusive` + `blocked · verify-spec`, **0 vòng, không build**. Brief được lưu nguyên văn vào todo để worker và tester đọc một bản. | 4 kiểu sai (thiếu block, YAML hỏng, type lạ, AC không id) → 0 lệnh `docker build` |
| 3 | **V25/V18** `/healthz` chỉ API-only; chưa có `schemaVersion` | Proxy chèn `x-intec-image-digest` (đọc từ nhãn container) cho **mọi** response preview; verdict phải khớp, lệch ⇒ `inconclusive`. `/healthz` bắt buộc **chỉ** với repo API-only, trả `{commit, imageDigest, builtAt}`. `schemaVersion: "1"` thêm ở gốc `/api/state` và `/api/todos/:id`; chỉ thêm trường, không đổi/bỏ; `state.md` cũng là hợp đồng. | 3 preview (web, api, api thiếu healthz); sửa nhãn → 409; snapshot `state.md` |
| 4 | **V20** worktree không có `node_modules`, chưa chọn linter, `--fix` làm bẩn worktree, 4 bộ đếm | Lint chạy trên host trong worktree **sau** khi cài deps theo lockfile; repo không có script lint ⇒ `lint: none`, bỏ cổng và ghi vào verdict; **không bao giờ** `--fix`, `git diff` sau lint phải rỗng, nếu không ⇒ `inconclusive`; quá 10' ⇒ `blocked · lint`; lint fail ⇒ **0** lệnh `docker build`. Bộ đếm xem §15.4. **R-V21 (intec-kit tự lint) tách khỏi 25a/25b** — repo chưa cài linter, thêm vào đây là trộn chất lượng code với tính năng preview; mở ticket riêng (key Jira sẽ cấp sau; IK-28 đã dùng cho 25c). | Repo không deps; tool tự sửa; 5 lần lint fail; fake runner |
| 5 | **V15/V17/actor** không có role nên "chỉ PO", "chỉ của tôi" không thực thi được | **Bỏ hoàn toàn phân quyền theo vai.** Một mật khẩu dashboard = làm được mọi hành động queue. `actor` là enum `queue\|cli\|dashboard\|bot:<name>`, ghi để **truy vết**, không dùng để chặn. Preview dùng chung một tài khoản basic auth. Role/token là ngoài phạm vi, ticket riêng nếu PO muốn. | Pause bằng session thường vẫn được, journal ghi `actor: dashboard` |
| 6 | **V6 vs D5** 1,5 CPU/2 GB (run) lẫn 2 CPU/3 GB (build); `port_band` có bị preview chiếm | Ba tên riêng: `capacity.cpu_budget` = 3 (máy), `preview.build {cpu: 2, memoryGb: 3}` (buildx), `preview.run {cpu: 1.5, memoryGb: 2}` (docker run). Preview **không** lấy cổng từ `port_band` — chỉ proxy publish 9543, `port_band` để nguyên cho verify. R-V9 bỏ "cap hoặc chờ", chỉ còn **một** hành vi: build phải có `slots.previewBuild` + token capacity, không có thì xếp FIFO chờ. | `docker inspect` + argv buildx khớp; 3 preview + 1 verify cùng lúc |
| 7 | **§13** 25a và 25b "cùng nhánh" trái quy tắc một nhánh ↔ một PR và Q1 | Giữ ý PO (25b chỉ mở sau 25a) bằng **PR xếp tầng**: 25a ở `feat/ik-25a-docker-preview` (PR base `dev`); 25b cắt từ nhánh 25a ở `feat/ik-25b-kanban-queue`, PR base = nhánh 25a; sau khi 25a merge `dev`, PR 25b retarget về `dev`. Mỗi todo một nhánh, một PR; Q1 áp cho cả hai. | `git log --graph`; 25b không chứa file của 25a ngoài phần base |

### 15.3 Sửa chi tiết từng R-V (25/27 mã; V13, V14 giữ nguyên)

| Mã | Sửa |
|---|---|
| V1 | Như #1: projection + `blocked→queued` + cancel từ mọi trạng thái trừ `merged` |
| V2 | Khoá dedupe `(todo, from, to, round, actor)`; chuyển lặp không ghi thêm |
| V3 | `run.preview` lưu `startedAt/endedAt` từng pha; thời lượng là hiệu số, không đếm lại |
| V4 | Journal xoay theo **30 ngày hoặc 20 MB**, cái nào tới trước; giữ preview 4 h khi `blocked` |
| V5 | Journal thắng khi xem audit; **nhãn Docker thắng** khi hỏi "còn gì tồn tại"; lệch ⇒ `blocked · reconcile`, chỉ log, không xoá |
| V6 | Ba tên tài nguyên như #6 |
| V7 | Ring 10 phút/todo trong RAM; API trả mẫu cuối + max; container chết ⇒ `null`, không lỗi |
| V8 | "Disk delta của todo" = `docker ps -s` size container + size image của nó; không dùng chênh lệch overlay |
| V9 | Như #6: chỉ chờ, không cap |
| V10 | Reap preview tách khỏi reap QA; container nhãn lạ bị bỏ qua + ghi log, **không** xoá |
| V11 | Bảng map 13 state → 7 cột; cột Queue có badge phụ "chờ worker slot" vs "chờ build slot" |
| V12 | Kanban chỉ đọc; pause/priority chỉ ở màn Queue (BR-PV-31) |
| V15 | Bỏ lọc "chỉ của tôi" |
| V16 | ETA = p50 của 20 lần build gần nhất theo project; dưới 5 mẫu ⇒ `—` |
| V17 | Không role; `actor` chỉ để truy vết |
| V18 | `schemaVersion: "1"`; 4 endpoint `/api/queue`, `/api/todos`, `/api/todos/:id`, `/api/capacity` |
| V19 | Chờ slot build không tính `previewTimeoutMin`; nhãn UI "chờ slot build" |
| V20 | Như #4 |
| V21 | Chuyển sang ticket lint riêng (chưa có key; ngoài 25a/25b) |
| V22 | Lint quá 10' ⇒ `blocked · lint` (không phải `infrastructure`) |
| V23 | Như #2 |
| V24 | Evidence theo `type`: `api` = status + hash body + digest header; `ui` = screenshot + DOM |
| V25 | Như #3 |
| V26 | Một hàm serialize cho `GET /api/todos/:id` và `intec todo show <id> --json` (mới); test so key-by-key với `state.md` |
| V27 | Docs có recipe 3 bước cho agent: `curl -u` preview → đọc `verdict.md` hoặc `/api/todos/:id` → so digest |

### 15.4 Bốn bộ đếm — một bảng, một chỗ

| Bộ đếm | Trần | Reset khi | Hết thì |
|---|---|---|---|
| Vòng test (AI) | 3 | worker push commit mới | `blocked · test-fail` |
| Vòng review | 4 | worker sửa xong findings | `blocked · review` |
| Lần sửa lint | 5 | lint pass | `blocked · lint` |
| Vòng CI đỏ | 4 | push commit mới | `blocked · ci` |

Không bộ đếm nào tiêu vòng của bộ khác. Lỗi hạ tầng (daemon, OOM, runner fail, timeout mạng), `verify-spec`, `preview-config`, `proxy`, `push`, `rebase`, `pr-in-use` **không** tiêu vòng nào.

### 15.5 Tài liệu bổ sung vào §14.4

- `docs/previews.md` thêm mục 14–18: Lifecycle (13 state, bảng state × tài nguyên, journal + dedupe + retention, precedence), Capacity (3 tầng cap, ring `docker stats`, công thức disk delta, `port_band` không dùng cho preview), Queue (vị trí chờ, 2 loại chờ, pause/resume/priority, actor, ETA), Lint gate (thứ tự `worker → lint → build → test → review → push → CI`; phân biệt `verify:` của IK-9 với lint; 4 bộ đếm), Verify contract (schema YAML `verify:`, 2 ví dụ api/ui, evidence theo type, `x-intec-image-digest`, `/healthz` cho API-only, recipe cho agent).
- Trang mới `docs/api.md`: `schemaVersion`, envelope `{schemaVersion, generatedAt, data}`, 4 endpoint + trường bắt buộc + ví dụ JSON, quy tắc additive, shape lỗi, auth dùng session hiện có, `state.md` là hợp đồng.
- Trang mới `docs/kanban.md`: 7 cột, bảng map 13→7, 360 px, SSE, bộ lọc.
- `README` thêm mục "Verify a task yourself (agent recipe)" copy-paste được.
- Skill `ik-preview-onboarding` thêm Step 2b: ghi `verify:` cho từng AC, kiểm `/healthz`, phát hiện script lint, đo build, seed; refusal mới: AC không khai kiểu.
- `--help`: `intec preview plan`, `intec lint` (chỉ khi ticket lint xong — không hứa trước), `todo show <id> --json`.

### 15.6 Phân kỳ sau khi sửa

- **IK-25a** (`feat/ik-25a-docker-preview` → `dev`): R-D1…R-D42, R-V1…R-V10, R-V18, R-V20, R-V22…R-V27, R-PV-01…R-PV-14; docs `previews.md` + `api.md`; skill đổi tên; README/DESIGN/`--help`; web: route log + nút "Mở preview", xoá Settings Coolify.
- **IK-25b** (`feat/ik-25b-kanban-queue`, PR xếp tầng trên 25a): R-V11…R-V17, R-V19; `docs/kanban.md`; web: Kanban, màn Queue, panel Capacity.
- **Ticket lint** (mới, không chặn; chưa có key — IK-28 đã dùng cho 25c): thêm linter + `npm run lint` + bước CI + baseline chỉ-báo cho code cũ của chính intec-kit.

Tổng yêu cầu kiểm chứng được giữ nguyên **83** (không thêm mã mới; 25 mã R-V được viết lại chi tiết).

## 16. Trần RAM 10 GB — PO chốt 00:49: systemd slice trên host

Preview **vẫn chạy Docker trên host** (không chuyển sang Cua sandbox). Lý do đo được: sandbox Cua hiện chỉ 2 vCPU / 4 GB (`memory.max=4294967296`), chưa có Docker, đĩa là đĩa host, sau NAT nên link preview vẫn phải qua proxy trên host. Đổi sang Cua là thêm một tầng mà không bớt việc.

### 16.1 Cơ chế

`MemoryMax` đặt lên slice của tiến trình intec **không** chặn container, vì container chạy dưới `dockerd`. Phải đặt trần ở nơi container thực sự sống:

- Unit một lần: `/etc/systemd/system/intec-preview.slice`
  - `MemoryHigh=9G`, `MemoryMax=10G`, `MemorySwapMax=0`, `CPUQuota=300%`, `TasksMax=2048`
- Mọi container của preview và builder chạy với `--cgroup-parent=intec-preview.slice` (docker dùng cgroup driver systemd — mặc định trên Ubuntu 24.04 của máy này).
- Buildx: builder container cũng nhận `--cgroup-parent`; build cap trong 2 CPU / 3 GB như R-V6, nhưng tổng cả cụm không vượt 10 GB.
- Docker daemon không dùng systemd cgroup driver (rootless/khác) ⇒ ghi `capacity.slice: none`, chỉ còn cap per-container, verdict ghi `degraded` — **không** im lặng.
- `intec preview plan` kiểm slice: thiếu thì in đúng file unit và yêu cầu cài một lần bằng root (giống bước proxy), không tự `sudo`.
- `MemoryMax` vượt ⇒ OOM kill container (exit 137) ⇒ xếp `infrastructure`, **không** tiêu vòng test/lint/review (đã có ở R-D12/§15.4).

### 16.2 Vì sao 10 GB là đúng

| Thành phần | Trần |
|---|---|
| Build (1 tại một thời điểm) | 3 GB |
| Preview đang chạy (4 × 1,5 GB) | 6 GB |
| Proxy + tiến trình intec | ~0,5 GB |
| **Tổng** | **~9,5 GB < 10 GB** |

Host còn ~18 GB trống, nên 10 GB cho preview không đè worker agent (agent chạy ngoài slice).

### 16.3 Sửa vào spec

- R-V6 thành **bốn tầng**: `preview.slice` (10 GB / 300% CPU) → `capacity.cpu_budget` 3 → `preview.build` 2 CPU/3 GB → `preview.run` 1,5 CPU/2 GB. `port_band` vẫn chỉ của verify; preview chỉ publish qua proxy 9543.
- R-V7 (mẫu `docker stats`): thêm đọc `memory.current` của slice để hiện "10 GB dùng bao nhiêu" trên panel Capacity (25b).
- §15.5 `docs/previews.md` mục Capacity: thêm bảng 4 tầng + file unit + điều kiện `cgroup-parent` + hành vi `degraded`.
- Done means 24 (đo thật) thêm: `docker inspect` container preview có `CgroupParent=/intec-preview.slice`; `systemctl show intec-preview.slice -p MemoryMax` = 10G.
- **Dọn Coolify trên host trước khi chạy thật**: hiện còn `coolify-proxy` (traefik), `coolify-sentinel`; 25a phải dừng và xoá các container này cùng network của chúng, nếu không sẽ tranh 80/443/9543. Ghi thành bước riêng trong offboarding của skill và trong brief 25a (không xoá dữ liệu Coolify, chỉ container/network).

Tổng yêu cầu vẫn **83** — mục này là ràng buộc bổ sung cho R-V6/R-V7, không thêm mã.

## 17. Kanban 4 cột — PO yêu cầu 2026-12-09 09:27 (ĐỀ XUẤT, chưa chốt)

**Nguyên văn PO:** "Kanban status hiện đang quá nhiều: TODO, IN PROGRESS, IN QC, DONE. Kanban điều chỉnh lại mục tiêu để có mode xem mới cho dashboard cũng như làm rỏ status hơn cho hệ thống"

**Phân loại:** Story · ảnh hưởng: web (Todos page), API `/api/state` (thêm trường), docs; KHÔNG đổi state của queue, CLI, dispatch.

**Hiện trạng (scout `main`):** dashboard chỉ có bảng; `web/src/lib/status.ts` sinh ~15 nhãn (Chờ slot, Đang giao, Đang chạy, Chờ verify, Chờ tài nguyên, Xong chờ đồng bộ, Chờ duyệt, Agent chờ bạn, Thiếu báo cáo, Báo cáo thất bại, Thất bại, Bị chặn, Đã duyệt, Đã huỷ…); 4 chip lọc `approve|problem|running|closed` (`dashboard.ts:61`). v5 dự kiến thêm 7 cột/13 state → càng rối (GAP-07).

**Mô hình đề xuất — 3 tầng, mỗi todo đúng 1 cột:**
1. `column` (4, cái PO nhìn): TODO · IN PROGRESS · IN QC · DONE
2. `phase` (chi tiết, chip nhỏ trên thẻ): pha thật của hệ thống
3. `flag` (cờ đỏ/vàng, không phải cột): blocked · failed · cần anh · có thể treo

| Cột | Nghĩa (ai đang giữ) | State hiện có | Pha IK-25 |
|---|---|---|---|
| TODO | chưa ai bắt tay | `ready` (chờ slot / chờ phụ thuộc) | `queued` |
| IN PROGRESS | worker đang làm | `dispatching`, `running` | `running`, `linting`, `fixing` (kèm vòng n/3) |
| IN QC | đang được kiểm: máy, reviewer, PO | `work-done`, `verify-queued`, `done` (+ review queued/running, chờ duyệt) | `building`, `starting`, `testing`, `reviewing`, `pr_open`, `ready` |
| DONE | đã khép | `approved`, `cancelled` (mờ, ẩn sau 7 ngày) | `merged`, `cancelled` |

`blocked`/`failed` không thành cột: thẻ đứng ở cột nơi nó dừng + cờ đỏ + lý do; chip "Có vấn đề" vẫn lọc được toàn bộ.

**Yêu cầu (kiểm chứng được):**
- K1 Hàm thuần `columnOf(todo)` dùng chung cho Kanban, bảng, chip đếm; mọi state/phase đã biết có đúng 1 cột (test bảng đầy đủ); state lạ ⇒ IN PROGRESS + cờ "không rõ".
- K2 Todos page có công tắc **Bảng | Kanban**, lưu trong URL (`?mode=kanban`), mặc định giữ Bảng.
- K3 Thẻ: `#id`, tiêu đề, project, agent/model, chip pha, vòng n/3 (nếu có), thời gian ở cột, cờ. Bấm thẻ mở drawer có sẵn.
- K4 Bộ lọc project + ô tìm dùng chung với chế độ Bảng.
- K5 360 px: 4 cột thành tab/accordion dọc, không cuộn ngang trang.
- K6 SSE cập nhật thẻ chuyển cột không reload.
- K7 `/api/state` thêm `column` + `flags[]` cho mỗi todo (chỉ thêm trường); `todo show --json` (khi có) dùng cùng hàm.
- K8 Docs `docs/dashboard.md`: bảng map state/phase → cột + định nghĩa cờ.

**Done means:** mở dashboard, chuyển Kanban, mọi todo thật trong queue nằm đúng 1 trong 4 cột theo bảng trên; build + test xanh.

**Ngoài phạm vi:** kéo-thả đổi trạng thái; đổi state trong `todos.yaml`; đổi CLI `todo list`; Kanban riêng cho Jira.

**Ảnh hưởng dây chuyền:** chỉ thêm trường API; DT/CB Master đọc queue qua CLI ⇒ không đổi. Thay R-V11/V11/AC-23 (7 cột → 4 cột) và đóng GAP-07 của SRS.

```mermaid
flowchart LR
  T[TODO] --> P[IN PROGRESS] --> Q[IN QC] --> D[DONE]
  Q -- findings / test fail --> P
```

Mockup (đề xuất):
```
[ Bảng | Kanban ]   Project: tất cả ▾   🔍
TODO (2)        IN PROGRESS (3)      IN QC (2)             DONE (14)
#110 Lint gate  #108 Preview API     #103 Pi packages       #101 …
 chờ #108        running · codex      reviewing · vòng 1/3
                #109 Fix SSE 🔴 bị chặn: lint   chờ anh duyệt 🟡
```

## 18. Giới hạn tài nguyên không giết tiến trình — PO hỏi 2026-12-09 09:37 (ĐỀ XUẤT, chưa chốt)

PO: "Về phần 3.2.1 có cách nào để giới hạn tài nguyên, chứ không phải vượt ngưỡng là OOM."

### 18.1 Sự thật kỹ thuật (đã kiểm trên máy)

- **CPU vốn đã không giết**: `CPUQuota`/`--cpus` là bóp nhịp (CFS throttle) — chạy chậm lại, không bao giờ kill. Không cần đổi.
- **RAM không bóp nhịp được như CPU**: bộ nhớ đã cấp không thu hồi được nếu không có swap. Chỉ có 3 cách tránh kill: (1) không cho khởi chạy khi không đủ chỗ, (2) cho tràn sang swap để chậm lại thay vì chết, (3) chủ động dọn bớt thứ đang rảnh trước khi chạm trần.
- Máy: 31 GB RAM, **swap 11 GB (đang dùng ~5 GB)**, PSI bật (`/proc/pressure/memory`), Docker `CgroupDriver=systemd`, `CgroupVersion=2`, `SwapLimit=true` ⇒ cả 3 cách đều làm được, không cần cài thêm.

### 18.2 Đề xuất: 4 lớp, OOM chỉ còn là lưới an toàn cuối

| Lớp | Cơ chế | Khi chạm | Kết quả |
|---|---|---|---|
| L1 · Đặt chỗ trước (admission) | Mỗi build/preview phải giữ **phiếu RAM = đúng trần của nó** (build 3 GB, preview 2 GB). Tổng phiếu ≤ `capacity.memory_budget_gb = 9` (= `MemoryHigh`). | Không đủ phiếu | **Chờ** (`Chờ tài nguyên`, FIFO như `cpu_budget`), không khởi chạy — không kill. Thay luôn `maxRunningPreviews` cố định ⇒ đóng GAP-05. |
| L2 · Chậm thay vì chết | Slice `MemoryHigh=9G` (kernel bóp cấp phát + đẩy sang swap), `MemorySwapMax=2G` (thay `0`). Container: `--memory=<trần>` + `--memory-swap=<trần>+1g`. | Một container vượt trần RAM riêng | Bị đẩy sang swap, **chạy chậm** nhưng sống; panel Capacity cảnh báo vàng `memory-pressure`. |
| L3 · Tự giảm tải theo áp lực (PSI) | Đọc `memory.pressure` của slice mỗi 10 s. `some avg10 > 10%` ⇒ ngừng nhận build/preview mới. `> 25%` kéo dài 60 s ⇒ **đỗ** (docker stop êm, SIGTERM + 30 s) preview rảnh lâu nhất, **không** đỗ preview đang `testing`/`building`. | Cả cụm nặng | Preview bị đỗ giữ image + DB volume; bấm "Mở preview" bật lại (~vài giây, không build lại). Không tiêu vòng, journal ghi `parked · memory-pressure`. |
| L4 · Lỗi đọc được thay vì 137 | Build Node: tiêm `NODE_OPTIONS=--max-old-space-size=<75% trần build>` (chỉ khi brief/dự án chưa đặt). | Build tự phình heap | Node báo `heap out of memory` rõ trong log ⇒ `blocked · infrastructure` có lý do, thay vì exit 137 câm. |

**Còn lại một trường hợp vẫn OOM**: một container tự rò bộ nhớ vượt cả trần RAM + 1 GB swap riêng của nó. Đó là lỗi của app, nên xếp `test-fail` (tiêu vòng code, worker phải sửa) thay vì `infrastructure`; journal ghi `oom · self` kèm `memory.peak`. OOM do **cả cụm** (slice) không còn xảy ra vì L1 bảo đảm tổng trần ≤ 9 GB < 10 GB.

### 18.3 Ảnh hưởng spec / dây chuyền

- Sửa SRS §3.2.1 (bảng 4 tầng): Tầng 1 thêm `MemorySwapMax=2G` + L3; thêm `capacity.memory_budget_gb`; bỏ câu "Vượt MemoryMax ⇒ OOM kill ⇒ infrastructure", thay bằng phân loại `oom · self` → `test-fail`, `oom · slice` → `infrastructure` (chỉ khi slice bị ai khác đổi cấu hình).
- Thêm 1 pha hiển thị `parked` (thuộc cột **IN QC** trong Kanban §17, cờ vàng); không thêm state queue, không đổi CLI công khai, không đổi dispatch ⇒ DT/CB Master không bị ảnh hưởng.
- Swap dùng chung host (đang 5/11 GB): giới hạn 2 GB cho cả slice để preview không ăn swap của worker agent.
- Thuộc 25a (capacity nằm ở 25a); panel cảnh báo thuộc 25b.

## 19. Lõi quản lý tài nguyên: dừng agent rảnh + tầng QC theo stack — PO yêu cầu 2026-12-09 09:46 (ĐỀ XUẤT, chưa chốt)

### 19.1 Nguyên văn PO

> Thêm 1 phần core trong bộ quản lý tài nguyên: Sau khi worker chạy xong có thể stop agent đó để giải phóng ram. Khi cần thì resume hoặc khi cần fix bug spawn new agent để fix.
> Với tầng QC:
> - Testing sẽ tương tự test và review tính năng.
> - Stack sẽ được stop ngay khi test xong
> - Mổi group sẽ chỉ dựng được 1 stack với tag: test (bắt buộc)
> - queue config được (Đại điện số stack và số test đồng thời được spaw)
> - Xây dựng hệ thống estimate ram và worker đồng thời. monitor được ram realtime để kiểm xoát oom

Phân loại: **Story** (mở rộng IK-25, đụng hành vi queue/dispatch công khai). Phần ảnh hưởng: queue (vòng đời agent), CLI (`todo send`), web (panel Capacity), preview/stack.

### 19.2 Đo thực tế (2026-12-09 09:50)

- `orca agent list`: 7 agent, trong đó **5 pi ở trạng thái `done`** vẫn giữ tiến trình; có con sống 514 900 s (~6 ngày).
- RSS: pi rảnh 184–699 MB/con, tổng 6 tiến trình pi ≈ **1,9 GB**; claude 225–261 MB; mỗi agent kéo theo MCP con (context7 ~50–100 MB).
- pi hỗ trợ `--session <id>` (mở lại đúng phiên, transcript nằm ở `~/.pi/agent/sessions/--<cwd>--/`) ⇒ dừng rồi resume là khả thi, không mất ngữ cảnh.
- Ràng buộc code: `todo send` hiện **gửi thẳng vào terminal worker đang sống** (`orca terminal send`, src/todos.ts:3232); vòng review 2 phiên cũng đẩy findings vào terminal worker. Dừng worker mà không đổi hai đường này ⇒ gãy `todo send` của DT Master/CB Master.

### 19.3 Yêu cầu (đánh số kiểm chứng được)

**A. Vòng đời agent (giải phóng RAM)**
- R-AG-01: Khi worker kết thúc (`work-done`, handoff đã có), queue lưu `run.session = {agent, sessionId|sessionFile, worktree}` rồi đóng terminal (`orca terminal close`). Kiểm: sau ≤ 1 pass, `orca agent list` không còn agent của todo; RSS tiến trình về 0.
- R-AG-02: Không dừng khi agent đang `needsInput` (chờ PO trả lời) hoặc đang chạy turn.
- R-AG-03: **Resume** (cùng phiên, cùng worktree) khi có yêu cầu tiếp nối của PO/master: `todo send <id>` vào todo có agent đã dừng ⇒ tự `pi --session <id>` (codex/claude: lệnh resume tương ứng) rồi gửi nội dung. CLI giữ nguyên chữ ký ⇒ bot khác không phải đổi gì.
- R-AG-04: **Spawn agent mới** (cùng worktree, phiên mới) khi QC trả lỗi (test fail / review findings): prompt = brief gốc + handoff cũ + findings/evidence; không mang transcript cũ. Mỗi lần là 1 vòng code (trần 3 như §15.4).
- R-AG-05: Agent không resume được (mất session file, agent không hỗ trợ) ⇒ rơi về R-AG-04, journal ghi `resume-fallback`, không im lặng.
- R-AG-06: Cấu hình `queue.agentStopAfterDone: true|false` (mặc định true), có `idleGraceSec` (mặc định 120).

**B. Tầng QC (stack test)**
- R-QC-01: Test = cùng khuôn với "test + review tính năng" hiện có (verify L1 + agent tester + reviewer); stack chỉ là môi trường chạy của bước này.
- R-QC-02: Mọi stack phải mang tag `test`: nhãn Docker `intec.stack.tag=test` + biến môi trường `INTEC_ENV=test`; thiếu tag ⇒ không dựng, `blocked · preview-config`.
- R-QC-03: **[PO chốt 09:49] group = dự án** (alias `--project`, ví dụ `intec-kit`, `demo`): mỗi dự án tối đa **1 stack test đang chạy**; todo thứ hai cùng dự án xếp hàng `Chờ stack` (FIFO theo id). Dự án khác nhau chạy song song, tổng bị chặn bởi `qc.maxStacks`. Nhãn Docker thêm `intec.project=<alias>` để đếm.
- R-QC-04: Stack bị dừng + xoá container **ngay khi test kết thúc** (pass hay fail), giữ image + log + evidence. Link "Mở preview" cho PO dựng lại theo yêu cầu từ image (không build lại), tự dừng sau `previewIdleMin` (mặc định 30′) và cũng tính vào trần 1 stack/group.
- R-QC-05: Cấu hình queue: `qc.maxStacks` (tổng stack đồng thời toàn máy, mặc định 2), `qc.maxTests` (số tester/reviewer spawn đồng thời, mặc định 2). Sửa được qua `todos.yaml` và trang Cài đặt web; giá trị ngoài 1..10 bị từ chối (như `maxParallelReviews`).

**C. Ước lượng RAM + giám sát thời gian thực**
- R-RM-01: Ghi `memory.peak` của mỗi lần chạy (agent theo loại+model, stack theo dự án, build theo dự án) vào `capacity-stats.jsonl`; ước lượng = **p90 của 20 lần gần nhất**, chưa đủ dữ liệu dùng mặc định (pi 700 MB, codex/claude 400 MB, stack = `preview.run.memoryGb`, build = `preview.build.memoryGb`).
- R-RM-02: Admission (nối với §18 L1): trước khi spawn worker/tester/stack/build, cộng ước lượng vào tổng phiếu; vượt `capacity.memory_budget_gb` ⇒ chờ, không spawn. Worker agent dùng ngân sách riêng `capacity.agent_memory_budget_gb` (agent chạy ngoài slice preview).
- R-RM-03: Lấy mẫu mỗi 5 s: `MemAvailable` host, `memory.current` + `memory.pressure` của `intec-preview.slice`, RSS cây tiến trình của từng agent; đẩy qua SSE `/api/capacity` (schemaVersion "1").
- R-RM-04: Panel Capacity (25b): thanh RAM thời gian thực (đã dùng / phiếu đặt chỗ / trần), danh sách agent/stack kèm RAM thật vs ước lượng, cờ vàng khi PSI > 10%, đỏ khi > 25%.
- R-RM-05: Phiếu ước lượng tự sửa: lần chạy vượt ước lượng > 30% ⇒ ghi cảnh báo `estimate-miss` và dùng ngay giá trị thật cho lần sau.

### 19.4 Done means
1. Todo xong việc ⇒ ≤ 2 phút sau agent biến khỏi `orca agent list`, `todo send` vẫn trả lời được (resume) — đo trên 1 todo thật.
2. QC fail ⇒ agent mới được spawn trong cùng worktree, transcript phiên cũ không bị nối.
3. Hai todo cùng dự án ⇒ chỉ 1 container `intec.stack.tag=test` chạy; `docker ps` sau test = 0 container của todo.
4. `qc.maxStacks=1`, `qc.maxTests=1` ⇒ đúng 1 stack + 1 tester tại mọi thời điểm (kiểm bằng log journal).
5. Panel Capacity cập nhật ≤ 5 s; ép 1 stack vượt ước lượng ⇒ admission chặn spawn tiếp, không OOM.

### 19.5 Ngoài phạm vi
- Dừng/resume agent của master bot (DT Master, CB Master…) — chỉ agent do intec dispatch.
- CRIU checkpoint, tạm dừng container bằng freezer (không trả RAM).
- Tự scale `maxParallel` theo RAM ngoài trần do PO đặt (estimate chỉ được hạ, không được nâng).

### 19.6 Ảnh hưởng dây chuyền (phải nêu với PO)
- **Đổi hành vi queue/dispatch công khai**: worker không còn sống sau `done`. `todo send` giữ chữ ký nhưng đổi cách giao (resume). Master bot nào đang đọc terminal worker trực tiếp (không qua `todo send`) sẽ mất kênh đó.
- Vòng review 2 phiên (memory 2026-12-03) phải đổi từ "đẩy findings vào terminal worker" sang "spawn agent mới với findings" (R-AG-04).
- **[PO chốt 09:49] Tách IK-25c "agent lifecycle + RAM estimator + monitor", làm TRƯỚC 25a.** Phạm vi 25c: R-AG-01…06, R-RM-01…03, R-RM-05 (admission cho worker agent) + endpoint `/api/capacity` (dữ liệu). Không gồm: stack/Docker (R-QC-* thuộc 25a), panel UI R-RM-04 (thuộc 25b). 25a dùng lại admission + estimator của 25c cho build/stack.

### 19.7 Preview (đề xuất)

```mermaid
stateDiagram-v2
  [*] --> running: spawn (phiếu RAM đủ)
  running --> needsInput
  needsInput --> running: PO trả lời
  running --> stopped: work-done + handoff → đóng terminal
  stopped --> running: todo send → resume --session
  stopped --> qc: chờ stack của group
  qc --> stopped: test pass → dừng stack
  qc --> running: test fail → spawn agent MỚI + findings
```

```
Capacity                          RAM host 9,3 / 31 GB   PSI 0%
Agents (ngân sách 6 GB)   ███████░░░░  3,1 GB thật · 3,5 GB đặt chỗ
Preview slice (10 GB)     ████░░░░░░░  3,8 GB thật · 5,0 GB đặt chỗ
 #108 pi worker       620 MB (ước 700)    running
 #109 stack [test]    1,4 GB (ước 2,0)    testing · group intec-kit
 #110 —               đã dừng agent        stopped · resume được
QC: stacks 1/2 · tests 1/2   Chờ stack: #111 (group intec-kit)
```

### 19.8 Sửa sau tham vấn QA (2026-12-09 09:51) — thay các dòng tương ứng ở §19.3/§19.4

PM đã đối chiếu code (src/todos.ts @ `1055e7f`) và xác nhận các nhận định của QA:
- `assertSendable` (:3310): `todo send` **từ chối** todo `running`; chỉ nhận `done`/`failed` có worktree.
- `sendTodo` (:3395–3425): không có terminal sống ⇒ **đã** `orca agent launch` phiên MỚI với `buildContinuePrompt` + `clearRun`, trả `via:'launch'`. ⇒ Dừng agent **không làm gãy** `todo send`; 25c chỉ nâng nhánh này từ "phiên mới" lên "resume đúng phiên".
- Vòng review gõ findings/ack vào `mainTerminal_` của worker (:4644, :4667, :4682) ⇒ worker phải sống **suốt vòng review**.
- `orca agent launch` không nhận cờ session; resume phải đi `orca terminal create --worktree path:<wt> --command "pi --session <file> …"` (đã kiểm `--help`).

Yêu cầu sửa:
- **R-AG-01 (sửa)**: dừng khi `state=done` **và** review đã kết luận (`review` absent/disabled/`agreed`/`blocked`) **và** hết `idleGraceSec` — KHÔNG dừng ở `work-done`. Vòng review giữ nguyên cơ chế terminal sống (không đổi hợp đồng review 2 phiên).
- **R-AG-02 (bổ sung)**: không dừng khi `needsInput`, có `pendingSend`, agent `state≠done` trong `orca agent list`, review queued/running, hoặc `git status --porcelain` bẩn (journal lý do).
- **R-AG-03 (sửa)**: `sessionFile` của worker được ghi **một lần** ở pass đầu sau launch: file trong `~/.pi/agent/sessions/--<cwd>--/` có message user đầu tiên chứa nonce của brief todo. Cấm chọn "phiên mới nhất" (reviewer/fixer cùng cwd). Resume = `orca terminal create … --command "pi --session <sessionFile>"`, gửi text **sau** khi agent sẵn sàng, trả `via:'resume'` (khoá mới, khoá cũ giữ nguyên). codex/claude: dùng `resume <id>`/`--resume <id>` tương ứng; agent không xác định được phiên ⇒ R-AG-05.
- **R-AG-07 (mới)**: stop/resume/launch của một todo đi qua **một lock theo todo**; stop re-check điều kiện dưới lock; mọi `todo send` huỷ grace đang chờ; hai `send` đồng thời ⇒ đúng 1 resume.
- **R-AG-08 (mới)**: `run.session` sống qua restart intec; reconcile lúc boot không đóng lần 2; `clearRun`/`resetWorkerRun` không xoá `run.session` của worker gốc.
- **R-RM-02 (bổ sung)**: resume phiên đã dừng **không** bị từ chối thẳng khi thiếu RAM — chờ tối đa 60 s rồi thử lại, hết hạn mới báo lỗi rõ; RSS đo theo **cây tiến trình** (gồm MCP con).
- **R-RM-01 (bổ sung)**: mỗi mẫu ghi `source: cgroup-peak|sampled`; p90 không trộn hai nguồn. Cấu hình bị từ chối khi `memory_budget_gb` + dự trữ > trần slice.
- **R-AG-06 (sửa)**: cờ theo **dự án** (`projects.yaml` → `runner.stopAfterDone`), mặc định chờ PO chốt (§19.9).

Done means 25c (thay §19.4; mục 3–4 chuyển sang 25a, panel sang 25b):
1. Todo done + review kết luận ⇒ ≤ grace+60 s agent biến khỏi `orca agent list` và **cây RSS = 0** (kể cả MCP con).
2. `todo send` sau đó ⇒ `via:'resume'`; agent trả lời đúng câu chỉ phiên cũ biết ("branch hiện tại và lệnh cuối bạn chạy là gì?").
3. Xoá session file rồi `send` ⇒ fallback `via:'launch'` + journal `resume-fallback`, không lỗi cho caller.
4. Fixture 3 phiên cùng worktree (worker cũ, reviewer mới nhất, fixer) ⇒ resume chọn worker.
5. `needsInput`, review đang chạy, worktree bẩn ⇒ không dừng (3 test).
6. Hai `send` đồng thời ⇒ 1 resume, không có 2 agent; send trong grace ⇒ gõ terminal sống + huỷ grace.
7. Cờ tắt ⇒ hành vi và JSON giống hệt bản cũ (snapshot); JSON `send/reply/show` chỉ thêm khoá.
8. Admission: vượt budget ⇒ chặn spawn có lý do; vừa stop ⇒ spawn kế không bị chặn nhầm; estimator <20 mẫu ⇒ default, ≥20 ⇒ p90, miss >30% ⇒ `estimate-miss`.
9. `/api/capacity` SSE ≤ 5 s, `schemaVersion:"1"`, có rss/estimate/source; agent biến mất giữa 2 mẫu không làm sập stream.
10. Restart intec ⇒ `send` vẫn resume đúng phiên.

### 19.9 Câu hỏi PO đang mở
- Rollout `stopAfterDone`: QA khuyến nghị **pilot intec-kit** (mặc định false, bật riêng intec-kit) rồi mở rộng khi đạt ≥10 vòng done→send, 0 `resume-fallback`, 0 lỗi "answer it in Orca", RAM trả ≥50%.
- **[PO chốt 11:32] Rollout = pilot intec-kit.** Ship `runner.stopAfterDone` mặc định `false`; bật riêng dự án `intec-kit` trong `projects.yaml`. Nâng lên mặc định `true` cho mọi dự án chỉ khi đạt: ≥10 vòng done→send trên intec-kit, 0 `resume-fallback`, 0 lỗi "answer it in Orca", review pass bình thường, RAM trả ≥50% cây RSS. Việc nâng mặc định là một thay đổi riêng, PO duyệt lại.
- Mặc định PM chọn (PO có thể đổi): `idleGraceSec=120`, `capacity.agent_memory_budget_gb=8` (host 31 GB, pi đo được tối đa 0,7 GB/agent).
