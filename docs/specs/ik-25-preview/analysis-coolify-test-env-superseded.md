# Phân tích — Coolify preview + AI test sau khi task xong (BẢN CHỐT v7 — C1–C13 + tham vấn BA/QA lần 2, chờ PO duyệt để tạo ticket)

> Phỏng vấn đã xong (7/7 câu, 2026-12-08 00:51–01:24). Các phần "ĐỀ XUẤT" là preview, không phải spec đã duyệt.
> Bản v3 trước khi chốt: `/tmp/analysis-coolify-v3.bak` (chỉ tham khảo).

## 0. Quyết định PO đã chốt
| # | Câu | Chốt |
|---|---|---|
| C1 | Tích hợp qua MCP hay API | **Kết hợp**: queue gọi **REST API** Coolify; onboarding (agent đọc repo → tạo project/app) dùng **MCP Coolify**; dashboard có MỘT mục "Kết nối Coolify" (URL + token, file 0600). Không thêm MCP SDK vào lõi queue. (Thay C0/C0' cũ.) |
| C2 | Preview theo task hay env chung | **Mỗi task một preview** (theo PR nhánh task). Không có env chung sau merge. |
| C3 | Khi nào mở PR | **Chỉ dự án bật Coolify**: worker xong → queue push + mở PR **draft**; test + review đạt → chuyển **Ready** cho PO. Dự án khác giữ quy trình cũ. |
| C4 | Dự án thí điểm | **tms-web** (FMS-Software-Team/tms-web). tms-web do bot TMS dispatch → báo TMS trước khi bật. |
| C5 | AI test fail | Worker tự sửa: findings + bằng chứng → worker sửa → push → Coolify build lại → test lại; **tối đa 3 vòng** rồi `blocked` báo PO. Lỗi hạ tầng (build lỗi, preview không lên, quá hạn) → `blocked` báo PO **ngay**, không tính vòng. |
| C6 | Backend/dữ liệu của preview | Mọi preview tms-web trỏ `GRPC_HOST` vào **MỘT tms-be test chung** trên Coolify + DB test có seed + **tài khoản test cố định** cho AI đăng nhập. Task đổi cả backend phải chờ tms-be merge trước. |
| C7 | Đường webhook vào intec | **`https://intec.henmio.com/hooks/coolify/<token>`** (cloudflared → :4318 → intec web :4317 đã có). Chỉ route này bỏ qua login; token dài ngẫu nhiên; sai token → 404. |
| C9 | Tester song song trên DB test chung (PO chốt 2026-12-08 09:07, câu 8 → A) | Mỗi backend test chỉ chạy **1 AI tester một lúc** (slot riêng như `verifySlot`), task khác xếp hàng chờ; giữ đến khi thí điểm ổn rồi mới xét song song có dữ liệu riêng. |
| C8 | Dọn preview (mặc định, PO không phản đối 01:24) | Xoá preview qua API khi PR merge/đóng hoặc khi todo được approve. Idempotent. |
| C10 | Ai kích hoạt build preview (PO chốt 2026-12-08 15:37, phương án C) | **Coolify giữ LAN-only** (`http://192.168.1.75:8000`, không public, GitHub **không** gọi webhook vào Coolify). Sau mỗi lần queue push nhánh task, intec gọi `POST /api/v1/applications/{uuid}/previews` với `pull_request_id`, `git_type: github`, `commit: <head SHA>` (token cần quyền write + deploy). Preview dùng domain sslip LAN `*.192.168.1.75.sslip.io` — AI tester chạy cùng host. Webhook Coolify → intec (C7) giữ nguyên vì là chiều đi ra. |
| C11 | Hạ tầng backend test (PO chốt 2026-12-08 16:45) | **Một PostgreSQL dùng chung cho cả hệ thống** (`pg-shared`, image TimescaleDB PG17, project Coolify `shared-services`); mỗi dự án một database + role riêng. Dựng **cả tms-web (fe) và tms-be (be)** trên Coolify; tms-be nhánh `main`, alias mạng `tms-be`, mọi preview tms-web gọi `GRPC_HOST=http://tms-be:50051`. Chi tiết + phát hiện: spike-coolify-261208.md |
| C12 | Mongo của tms-be test (PO chốt 2026-12-08 20:3x) | **Giữ nối Mongo gốc** theo `config.yaml` của tms_application (code chỉ đọc danh mục đơn vị hành chính); không dựng Mongo test riêng. Rủi ro chấp nhận: chuỗi kết nối có thể mang quyền ghi — AI tester không được chạy kịch bản ghi vào danh mục hành chính; ghi rõ trong onboarding TMS. |
| C13 | Dữ liệu test dồn lại trên DB dùng chung (PO chốt 2026-12-08 20:37, phương án A) | **Không reset DB.** Tester tạo dữ liệu mới gắn tiền tố `ik<todo>r<vòng>-` và chỉ khẳng định trên dữ liệu mình tạo; verdict ghi `db_state`; FAIL do dữ liệu cũ/của todo khác ⇒ `inconclusive`, không tính vòng. |

## 1. Yêu cầu nguyên văn (PO, 2026-12-07 19:49)
> "Tôi đã nghĩ về một tính năng, đó chính là từ đọc một repo, sau đó nhận đọc một repo và tạo một setup project lên trên coolify, khi task dont coolify tự build và ai test trên môi trường test"

Bổ sung của PO: "Coolify chỉ là mcp" · "Tôi sẽ inter gate vào intec và sẽ có nơi để cấu hình mcp trong dashboard" · "Coolyfi có api ko" · "Phương án tích hợp nên đặt vào đâu mcp hay api" · "Coolify có webhook nữa vì thề nên vẽ thêm kiến trúc về điều này".

- Loại: **Story** (Epic nhỏ). Phần ảnh hưởng: queue/dispatcher (`src/todos.ts`, `src/verify.ts`), web (`src/dashboard/server.ts`, `web/src/pages/settings.tsx`), registry `projects.yaml` (`src/projects.ts`), skills (skill onboarding mới), docs.

## 2. Vấn đề
Hôm nay intec chỉ có verify lớp 1 (IK-9): chạy lệnh `verify:` trên máy local trong worktree, kết luận theo exit code. Không có môi trường chạy thật cho từng task, không có agent thử hành vi theo AC trước khi PO nhận PR. PO muốn: onboard repo lên Coolify một lần → mỗi task tự có preview build từ PR → AI test trên preview → chỉ đưa PR Ready khi test + review đều đạt.

## 3. Hiện trạng (scout `fix/review-master-switch` fff6cd2 ≈ dev)
- `src/` chưa có code Coolify. State machine đã có `work-done` / `verify-queued` (`src/todos.ts:35-41`, `:1751`, `:2066`, `:2793-2878`) → điểm cắm tự nhiên cho nhánh Coolify.
- intec web đã có login + session (`src/dashboard/server.ts:260`, `:1105`, `:1151`): mọi path chưa đăng nhập → 303 `/login`. Có sẵn đường công khai `intec.henmio.com` qua cloudflared → proxy :4318 → :4317.
- `~/.config/intec/projects.yaml` (key `sessions`) có tms-web, tms-be; chưa dự án nào khai `verify:`.
- tms-web: Next.js + pnpm, `Dockerfile` (node 22.14 alpine), gọi tms-be qua gRPC `process.env.GRPC_HOST`.
- Coolify (docs đọc 2026-12-07): REST `/api/v1` Bearer token; preview theo PR `POST /applications/{uuid}/previews`; webhook ra `deployment_success`/`deployment_failure` có `application_uuid`, `pull_request_id`, `preview_fqdn`, `deployment_uuid` — **không ký, không có commit SHA**; MCP bật bằng `POST /api/v1/mcp/enable`.

## 4. Yêu cầu (đánh số, kiểm chứng được)
**Cấu hình & bí mật**
- **R1** Opt-in theo dự án: khối `coolify:` trong entry `sessions.<alias>` của `projects.yaml` (tối thiểu `appUuid`, `maxTestRounds` mặc định 3, `previewTimeoutMin` mặc định 40 (định nghĩa duy nhất, xem R16), `fallbackPollMin` mặc định 5). Không có khối này → hành vi queue **giống hệt** hiện tại (test chứng minh).
- **R2** Kết nối Coolify toàn cục: URL + API token + webhook token + thông tin tài khoản test lưu ở file riêng quyền **0600** (vd `~/.config/intec/coolify.json`). Dashboard › Cài đặt › "Kết nối Coolify": nhập/sửa, hiển thị token dạng che `••••1234`, nút "Kiểm tra kết nối" (gọi API version/health); API dashboard **không bao giờ trả token**.
- **R3** Không token/mật khẩu nào xuất hiện trong `todos.yaml`, `projects.yaml`, brief, argv, log, notify (test grep).

**Luồng queue (chỉ dự án bật Coolify)**
- **R4** Worker xong (`work-done`) → queue push nhánh task + `gh pr create --draft` vào base của dự án; ghi số PR + head SHA lên todo, rồi **gọi API tạo/redeploy preview** cho PR đó kèm head SHA (C10; mỗi lần worker push lại cũng gọi lại). Push/PR/API lỗi → `blocked` báo PO.
- **R5** Webhook: `POST /hooks/coolify/<token>` trên intec web — route DUY NHẤT bỏ qua login; so token hằng-thời-gian, sai → 404; chỉ JSON, giới hạn kích thước (vd 64 KB); trả 200 nhanh rồi xử lý; log sự kiện nhưng không log token/URL đầy đủ. Webhook chỉ **đánh thức**.
- **R6** Xác minh bằng REST API trước khi tin: đúng `application_uuid` của dự án, đúng `pull_request_id` của todo, deployment xong và build từ **head SHA hiện tại** của nhánh. Không có webhook sau `fallbackPollMin` → lượt `todo run` tự hỏi API. Quá `previewTimeoutMin` → lỗi hạ tầng.
- **R7** Lỗi hạ tầng (`deployment_failure`, preview không healthy, quá hạn, API lỗi lặp) → todo `blocked` + notify PO ngay kèm link log build; **không** tính vào vòng test.
- **R8** AI tester: phiên agent **mới**, **cùng worktree** task; env `QA_BASE_URL=<preview_fqdn>` + tài khoản test lấy từ file 0600 (qua env, không qua brief); đọc AC từ brief; ghi `verdict.md` (pass/fail + từng AC) + bằng chứng (ảnh chụp/log) vào thư mục report của worktree.
- **R9** Fail → findings + bằng chứng gửi worker (như vòng review) → worker sửa, push → quay lại R6. Đếm vòng; quá `maxTestRounds` (3) → `blocked` báo PO.
- **R10** Pass → chạy review 2 phiên hiện có (tôn trọng công tắc tổng `defaults.review.enabled`); review đạt (hoặc review tắt) → `gh pr ready` + notify PO "PR sẵn sàng" kèm URL preview.
- **R11** Dọn preview qua API khi PR merge/đóng hoặc todo approve; idempotent, lỗi dọn chỉ cảnh báo không chặn approve.

**Onboarding**
- **R12** Skill onboarding mới (`skills/…`): agent đọc repo (Dockerfile/compose, port, env cần có, healthcheck) → **dry-run** in kế hoạch → khi được xác nhận mới dùng MCP Coolify tạo project/app, bật preview deployments cho PR, cấu hình webhook notification về R5, rồi ghi khối `coolify:` vào `projects.yaml`.

**Thí điểm tms-web (việc vận hành, tách khỏi phần code)**
- **R13** Trên Coolify: một tms-be test chung + DB test có seed + tài khoản test cố định; app tms-web bật preview với `GRPC_HOST` trỏ tms-be test. Báo bot TMS trước khi bật. Chạy 1 task tms-web thật đi trọn luồng.

**Tài liệu**
- **R14** README/DESIGN/docs mô tả khối `coolify:`, trạng thái mới, webhook route, cách onboard; CLI `--help` cập nhật.

### 4b. Chỉnh/bổ sung sau tham vấn BA + QA (2026-12-08 01:27, Intec Kit tự quyết trong phạm vi đã chốt)
- **R1+** Dự án có `coolify:` mà kết nối thiếu/lỗi ⇒ `blocked · coolify-config` ngay tại `work-done`, không lặng lẽ quay về luồng cũ. Tắt nhanh: xoá khối `coolify:` ⇒ lượt sau về luồng cũ.
- **R2+** Tài khoản test lưu theo dự án ở **một chỗ duy nhất** (sửa 2026-12-08, BA): `coolify.<alias>.testAccountFile` trỏ `~/.config/intec/<alias>-test-account.env` (0600); queue đọc file rồi inject vào env tiến trình tester; prompt tester chỉ có tên biến, không có giá trị lẫn đường dẫn file. Tester chỉ nhận `QA_BASE_URL` + user/pass test qua env, **không** nhận Coolify API token; redact trong prompt/verdict.
- **R4+** Chỉ **queue** push (worker chỉ commit); mỗi vòng sửa xong queue push + ghi head SHA. Base lấy từ `baseRef` dự án. Nhánh đã có PR mở ⇒ dùng lại. Có `verify:` (IK-9) ⇒ chạy verify lớp 1 trước, đạt mới push/PR draft.
- **R5+** Thêm rate limit theo IP; xử lý bất đồng bộ qua hàng đợi có giới hạn; handler **không** sửa `todos.yaml` trực tiếp — ghi sự kiện riêng, `todo run` xử lý dưới lock (theo pattern có sẵn). Đổi token ⇒ token cũ 404 ngay, dashboard nhắc cập nhật trên Coolify.
- **R6+** Quyết định chỉ dựa trên REST: so commit của deployment với `headSha` của todo; nếu API không có commit ⇒ dự phòng `created_at` sau thời điểm push (chốt cách nào sau spike IK-0). Healthy = `GET <preview><healthPath>` 2xx (`healthPath` khai trong `coolify:`, mặc định `/`). "API lỗi lặp" = 3 lần liên tiếp. `previewTimeoutMin` tính từ lúc push SHA hiện tại, đặt lại mỗi vòng. Hai timeout riêng: chờ ready (hạ tầng) và chạy test (tester). Fallback poll do dashboard daemon/`todo run` định kỳ bảo đảm (worker chốt cơ chế, ghi rõ trong docs).
- **R8+** Brief của dự án bật Coolify bắt buộc có `## Acceptance criteria` đánh số; thiếu ⇒ `blocked` trước khi test. `verdict.md` có header máy đọc được (todo id, project, branch, **SHA đã test**, preview_fqdn, deployment_uuid, vòng N/max, model tester, tài khoản test không mật khẩu, thời điểm ISO+tz, phần không test) + mỗi AC một dòng `AC-id | PASS/FAIL/BLOCKED | bước | evidence | kỳ vọng vs thực tế`. Kết luận tổng `pass|fail|inconclusive`; `inconclusive`/BLOCKED (không đăng nhập được, seed hỏng, phụ thuộc backend chưa có) ⇒ xử lý như lỗi hạ tầng R7, không tính vòng. Tester không commit; worktree bẩn sau test ⇒ `inconclusive`.
- **R9+** Tối đa **3 lần chạy tester**; fail ở lần thứ 3 ⇒ `blocked · test fail 3/3`. Một vòng = một lần tester chạy (dedupe theo `deployment_uuid`).
- **R10+** Review đòi sửa sau khi test pass ⇒ worker sửa → queue push → quay lại R6 test lại; vòng do review tính theo giới hạn review hiện có, không trừ `maxTestRounds`.
- **R11+** Cleanup chỉ theo `pull_request_id` của todo; 404 = đã xoá.
- **R12+** Kế hoạch dry-run do PO xác nhận; chạy lại không tạo trùng; lỗi giữa chừng ⇒ liệt kê tài nguyên đã tạo, không ghi `projects.yaml`; không ghi secret vào `projects.yaml`.
- **R15 (mới) — Không thêm state top-level.** Theo đúng pattern `verify`/`review`/`verifySlot` hiện có (`src/todos.ts:200-206`), luồng Coolify là **substate** optional `preview?: {...}` trên todo; `todo list`/dashboard/notify cũ không vỡ. Nhãn hiển thị: `pr-draft → preview-building → ai-testing 1/3 → fixing 1/3 → reviewing → pr-ready`; `blocked` luôn kèm lý do (`hạ tầng` / `test fail 3/3` / `PR bị đóng` / `coolify-config`). Notify gửi PO kèm nhãn tiếng Việt ("Đang build preview", "AI đang test (1/3)", "Worker đang sửa (1/3)", "PR sẵn sàng").
- **BR-CF-01** PR bị đóng/merge ngoài luồng ⇒ dừng build/tester, xoá preview, `blocked · PR bị đóng`, báo PO, không tự mở lại.
- **BR-CF-02** Có commit lạ trên nhánh ⇒ bỏ kết quả SHA cũ, quay lại R6 với SHA mới, không tính vòng, ghi cảnh báo.
- **BR-CF-03** Một todo ↔ một nhánh ↔ một PR; todo khác trỏ cùng PR ⇒ từ chối `pr-in-use`.
- **BR-CF-04 (mặc định Intec Kit chọn)** Todo bị cancel khi preview đang build ⇒ huỷ deployment nếu API hỗ trợ, xoá preview, bỏ webhook đến sau; **giữ PR draft** và báo PO (PO tự đóng nếu muốn).
- **BR-CF-05** Webhook trùng/sai thứ tự ⇒ idempotent theo `deployment_uuid`; đến sớm ⇒ buffer + replay.
- **BR-CF-07** Restart intec ⇒ lượt `todo run` đầu tiên poll API chạy tiếp.
- **BR-CF-08 (= C9, PO chốt)** Mỗi backend test (khóa theo `coolify.testBackend` của dự án) chỉ 1 phiên AI tester tại một thời điểm; todo khác chờ ở `preview-building`/`ai-testing (chờ slot)`, thời gian chờ slot không tính vào timeout test. Test: 2 todo cùng xong ⇒ tester chạy nối tiếp, không chồng.
- **BR-CF-09** Task cần đổi backend ⇒ brief khai phụ thuộc todo tms-be (`--after`), chưa merge thì không push/test.
- **BR-CF-10** Phiên tester chiếm slot riêng (không chiếm slot worker), giới hạn bởi BR-CF-08.

### 4c. Chỉnh/bổ sung sau tham vấn BA + QA lần 2 (2026-12-08 20:4x, Intec Kit tự quyết trong phạm vi đã chốt)
Sửa mâu thuẫn (BA): R1 timeout 20 → 40 (chỉ định nghĩa ở R16); R2+/R19 tài khoản test một chỗ (`testAccountFile`, xem R2+); R6+ thêm `basePath` + `healthPath` per-project — tms-web `basePath: /tms`, `healthPath: /tms/login` (`/` trả 404); IK-0 đánh Done.

- **R16+** Đồng hồ `previewTimeoutMin` chạy từ lúc `POST …/previews` thành công cho SHA hiện tại đến khi deployment `finished`/`failed`; **dừng ở `finished`**, thời gian chờ slot tester không tính. SHA mới ⇒ đặt lại. Deployment `failed` ⇒ `blocked · hạ tầng` ngay, không chờ hết giờ. Notify cảnh báo ở 75% (30'). Lỗi git auth (key hỏng) ⇒ blocked kèm lý do rõ trong ≤2 lượt poll.
- **R17+** `tenantHostPrefix` là một nhãn DNS hợp lệ và trùng mã tenant của tài khoản test, sai ⇒ onboarding từ chối ghi `coolify:`. Dự án không multi-tenant ⇒ bỏ trống, template `pr{{pr_id}}.{{domain}}`. `QA_BASE_URL` = host preview + cổng HTTPS + `basePath` (snapshot test: `https://intectest.pr210.tms-web.192.168.1.75.sslip.io:9443/tms`).
- **R18+** `ignoreHTTPSErrors` chỉ cho host khớp domain preview của dự án; mọi host khác vẫn verify TLS. Trước mỗi lượt test chạy **smoke probe** (HTTPS 200, đăng nhập bằng tài khoản test, cookie phiên được set, 1 trang sau đăng nhập 200); probe fail ⇒ `blocked · coolify-config`, **không tính vòng** (chặn trường hợp sai prefix/cấu hình bị đọc thành lỗi code).
- **R19+** Onboarding: submodule private ⇒ dry-run ghi "tắt submodule" + cảnh báo, phải có 1 lần build thử thành công mới ghi `coolify:`; verdict ghi `submodules: off`, AC phụ thuộc submodule ⇒ BLOCKED. Bootstrap DB test đóng gói thành **script tái chạy được** (lưu cạnh báo cáo onboarding, không sửa repo dự án) + dry-run liệt kê SQL/version đích, chạy khi PO xác nhận. Seed tài khoản test idempotent (chạy lại chỉ xoay mật khẩu), mật khẩu ngẫu nhiên không in ra log. Migration tms-be dirty ⇒ `blocked · hạ tầng`, không tự sửa `schema_migrations`.
- **R20+** Adapter Coolify của queue **không có** phương thức ghi env/sửa app (fake server assert không có `PATCH/POST …/envs` trong luồng queue); chỉ skill onboarding được sửa env. AC cần đổi env theo PR ⇒ tester trả BLOCKED (cần người). Ghi chú: `AUTH_TRUST_HOST=true` hiện chỉ áp trên app tms-web **test** trong Coolify LAN, không phải production thật của TMS; đưa lên production thật là việc của bot TMS, ngoài phạm vi.
- **R21 (mới, QA) — Verdict tái tạo được.** Header `verdict.md` thêm `be_sha`, `be_deployment_uuid`, `db_schema_version`, `submodules`, `tls: self-signed-ignored`, `env_fingerprint` (hash tên+giá trị env preview, không in giá trị). Thiếu trường ⇒ `inconclusive`.
- **R22 (mới, BA+QA) — Backend test dùng chung.** tms-be test (nhánh `main`) chỉ redeploy khi slot tester trống (khoá chung C9). Redeploy hoặc đổi `db_schema_version` giữa lượt test ⇒ `inconclusive`, không tính vòng, chạy lại.
- **R23 (mới, QA) — Cleanup có allowlist cứng.** Code queue chỉ gọi được `DELETE /applications/{appUuid của dự án}/previews/{pr của todo}`; uuid lạ/loại tài nguyên khác ⇒ từ chối (test inject). Token intec tối thiểu quyền; dashboard hiện ngày hết hạn token, cảnh báo trước 7 ngày; 401/403 ⇒ `blocked · auth` phân biệt với lỗi mạng.
- **R24 (mới, QA) — Bằng chứng là cơ chế, không phải niềm tin.** PASS của một AC chỉ được công nhận khi có ≥1 file evidence tồn tại, size>0, mtime trong cửa sổ test; AC đăng nhập phải có ảnh thấy tenant/user (chống prompt injection từ nội dung app).
- **R25 (mới, C12) — Mongo gốc.** Kiểm chứng 2026-12-08 trên tms_application `origin/main` ce327ff: Mongo chỉ dùng qua `pkg/adm` (`List`, `GetByCode` = `Find` trên `units_v2`), **không có đường ghi** ⇒ tester thao tác qua UI preview không thể ghi Mongo. Tester không nhận `config.yaml`/chuỗi Mongo/credential DB. Mỗi lần tms-be test redeploy, onboarding/queue chạy lại grep đường ghi Mongo (`InsertOne/UpdateOne/DeleteOne/ReplaceOne/BulkWrite/FindOneAnd*` trong code ngoài `ent/`); xuất hiện đường ghi mới ⇒ tạm dừng Coolify cho tms-web (`blocked · coolify-config`) và báo PO. Follow-up không chặn: đề xuất bot TMS cấp role Mongo read-only cho test.
- **Ngoài phạm vi thí điểm (Intec Kit quyết):** dự án chỉ có BE/API không UI — onboarding từ chối và nói rõ lý do; dockercompose/monorepo để sau.
- **Onboarding tổng quát (BA §3, gộp vào R12):** hồ sơ `coolify:` đủ trường (`basePath`, `healthPath`, cổng, `tenantHostPrefix`, `testAccountFile`, `testBackend`, `forbiddenAreas`, `maxTestRounds`, `previewTimeoutMin`); kiểm kê phụ thuộc ngoài theo 3 loại *dựng test / trỏ giả-tắt (mặc định) / giữ gốc (PO chốt riêng như C12)*; quét secret production đã commit ⇒ chỉ cảnh báo master bot dự án; kiểm cơ chế đăng nhập (callback suy từ host, cookie Secure, tenant theo host); DB theo C11; xác minh fetch `refs/pull/<id>/head`; đo build lần đầu ⇒ `previewTimeoutMin` ≈ 1,5× số đo; smoke test là điều kiện thoát; báo master bot dự án trước khi bật; offboarding gỡ ngược, mặc định không xoá dữ liệu khi chưa có PO xác nhận.
- **Done means bổ sung (QA 17–33, tối thiểu):** fake server — SHA đúng/sai, không có webhook vẫn ra verdict, deployment failed giữa chừng ⇒ blocked ngay, `finished` sớm + chờ slot lâu ⇒ không báo quá hạn, DELETE uuid lạ bị từ chối + 404 lần 2 = thành công, token hết hạn ⇒ `blocked · auth`, env fingerprint không đổi trong một vòng. E2E IK-B — cặp SHA (redeploy tms-be có migration ⇒ không tái dùng verdict cũ), tenant đúng/prefix sai ⇒ `coolify-config`, TLS (bỏ ignore thấy lỗi cert, bật lại đăng nhập OK), 2 todo xong cùng lúc ⇒ tester nối tiếp, `deployment_url` mở được từ máy PO, submodule off được ghi trong verdict.
- **R26 (C13) — Dữ liệu test cô lập bằng tiền tố.** Prompt tester bắt buộc: mọi bản ghi tạo mới mang tiền tố `ik<todo>r<vòng>-`; khẳng định chỉ trên bản ghi mang tiền tố của lượt này. Verdict header thêm `data_prefix`, `db_state: shared`. FAIL mà bằng chứng cho thấy do dữ liệu không mang tiền tố lượt này ⇒ `inconclusive`, không tính vòng. Done means: e2e chạy 2 vòng liên tiếp cùng một AC tạo dữ liệu ⇒ vòng 2 không fail vì dữ liệu vòng 1.

## 5. Done means
1. `npm run build` + `npm test` xanh (chạy FOREGROUND).
2. Test đơn vị: route webhook (đúng token / sai token 404 / quá cỡ / không phải JSON / không cần login), ghép sự kiện → todo, state machine (pass, fail ≤3 vòng rồi blocked, lỗi hạ tầng blocked ngay, fallback poll, timeout, SHA cũ bị bỏ qua).
3. Test tương thích ngược: `projects.yaml`/`todos.yaml` không có Coolify chạy y nguyên (snapshot luồng cũ).
4. Test e2e với **fake Coolify server** (mock API + bắn webhook): một todo đi trọn pass → PR ready; một todo fail 3 vòng → blocked.
5. Test bí mật: grep token giả không xuất hiện trong yaml/log/argv/notify.
6. Dashboard: mục "Kết nối Coolify" lưu file 0600, hiển thị token che, API không trả token.
7. Thí điểm tms-web (R13) chạy thật một task → PO thấy PR Ready kèm link preview và `verdict.md`.

### 5b. Bổ sung Done means (QA 01:27)
8. Race SHA: success cho SHA A → push SHA B → success A lặp lại ⇒ không test, không đổi state; fake server trả `commit` sai trong 1 kịch bản ⇒ test phải đỏ nếu bỏ check SHA (test ngược).
9. Webhook đến trước khi todo có PR#/SHA ⇒ buffer + replay; retry 5 lần/duplicate cùng `deployment_uuid` ⇒ một lần xử lý; `application_uuid` lạ ⇒ bỏ qua + log.
10. Không bao giờ có webhook ⇒ fallback poll tìm đúng deployment theo SHA; restart intec giữa `preview-building` ⇒ chạy tiếp đúng, không nhân vòng.
11. PR đóng/merge thủ công ⇒ không test, dọn preview, `blocked · PR bị đóng`.
12. API 500/429 lặp, 401 ⇒ `blocked · hạ tầng` có lý do, không retry vô hạn; push/`gh pr create`/`gh pr ready` lỗi ⇒ blocked, không treo.
13. Biên vòng: `maxTestRounds` 1; vòng 2 pass ⇒ ready; `defaults.review.enabled=false` ⇒ vẫn `gh pr ready`; review đòi sửa sau test pass ⇒ test lại.
14. Route: >64 KB, content-type sai, JSON hỏng, GET/HEAD ⇒ 4xx không stack trace; 1000 webhook song song ⇒ dashboard vẫn phản hồi < 1 s; `todo run` + 50 webhook đồng thời ⇒ không mất event, yaml hợp lệ.
15. Evidence: queue tự kiểm file bằng chứng tồn tại, kích thước > 0, mtime trong cửa sổ lần test; thiếu ⇒ FAIL dù `verdict.md` ghi PASS; SHA trong verdict khớp PR head.
16. Cleanup gọi 2 lần ⇒ lần 2 nhận 404 coi là thành công; lỗi cleanup chỉ cảnh báo.
- Phân bổ: DM 1–6, 8–16 thuộc IK-A (fake server qua HTTP thật); DM 7 thuộc IK-B. R12 trong IK-A chỉ kiểm dry-run (snapshot kế hoạch từ repo mẫu).

## 6. Ngoài phạm vi
- Env test chung sau merge `dev`; preview ghép 2 repo (tms-web + tms-be cùng task).
- Bật Coolify cho dự án khác ngoài tms-web (làm sau khi thí điểm ổn).
- Trang quản lý MCP server tổng quát trong dashboard (C1 chỉ cần "Kết nối Coolify").
- MCP SDK trong lõi queue; tự merge PR; publish package.

## 7. Ràng buộc
- intec-kit là queue của mọi master bot → opt-in tuyệt đối, không đổi shape `todos.yaml` theo kiểu phá tương thích; trạng thái mới (nếu có) phải hiển thị được ở `todo list`/dashboard/notify hiện có.
- Chi tiết endpoint Coolify chưa kiểm chứng trên instance thật → worker code sau một **adapter interface** + fake server; giá trị thật kiểm ở R13.
- Không thêm dependency nặng; MCP chỉ dùng ở phía agent onboarding.
- Build/test của worker chạy FOREGROUND (pi cắt background sau 1800s).

## 8. Ảnh hưởng dây chuyền
- Thêm nhánh mới vào state machine sau `work-done` → mọi master bot (DT Master, CB Master, TMS…) nhận thêm loại notify (preview lỗi, test fail vòng N, PR ready). Dự án không bật Coolify không đổi.
- PR draft sớm (C3) đổi thói quen review của PO với tms-web: PR xuất hiện trước khi test xong.
- Route công khai đầu tiên không cần login trên `intec.henmio.com` → bề mặt tấn công mới, cần review bảo mật riêng.
- Tải server Coolify + thời gian mỗi todo tăng (build vài phút/vòng).

## 9. Đề xuất chia ticket (ĐỀ XUẤT)
| Ticket | Nội dung | Ai làm |
|---|---|---|
| IK-0 (Task, spike) — **DONE 2026-12-08**, kết quả: spike-coolify-261208.md | Trên Coolify thật: lấy được commit SHA của deployment không; Coolify có build preview cho PR **draft** không; endpoint tạo/xoá preview; webhook có ký không. Kết quả ghi vào adapter contract cho IK-A | bot Intec Kit (cần key MCP/API Coolify) |
| IK-A (Story) | R1–R12, R14: code intec-kit (config, webhook, state machine, tester, cleanup, skill onboarding, docs) | worker intec qua todo |
| IK-B (Task, phụ thuộc IK-A; tiên quyết: key Coolify cho bot Intec Kit + đã báo bot TMS) | R13: onboard tms-be test + tms-web lên Coolify, chạy task thử | bot Intec Kit + quyền Coolify, báo TMS trước |

## 10. Preview luồng (ĐỀ XUẤT)
```mermaid
sequenceDiagram
  participant W as Worker
  participant Q as intec queue
  participant G as GitHub
  participant C as Coolify
  participant H as intec web /hooks/coolify/<token>
  participant T as AI tester (agent mới, cùng worktree)
  W->>Q: work-done
  Q->>G: push + PR draft (ghi PR#, head SHA)
  G->>C: PR event → build preview
  C->>H: deployment_success / failure
  H->>Q: đánh thức (không tin tuyệt đối)
  Q->>C: REST: đúng app, đúng PR, đúng SHA, healthy?
  alt lỗi hạ tầng / quá hạn
    Q-->>Q: blocked + báo PO ngay
  else healthy
    Q->>T: QA_BASE_URL + tài khoản test (env)
    T-->>Q: verdict.md + bằng chứng
    alt fail và vòng < 3
      Q->>W: findings → sửa → push (lặp)
    else fail vòng 3
      Q-->>Q: blocked + báo PO
    else pass
      Q->>Q: review 2 phiên → gh pr ready → báo PO
    end
  end
  Note over Q,C: Không có webhook sau 5 phút → todo run tự poll API
  Note over Q,C: PR merge/đóng hoặc approve → xoá preview
```

### Mockup dashboard (ĐỀ XUẤT)
```
Cài đặt › Kết nối Coolify
┌──────────────────────────────────────────────────────────────┐
│ URL Coolify     [https://coolify.<host>              ]       │
│ API token       ••••a91f   [Đổi]        (lưu 0600)           │
│ Webhook URL     https://intec.henmio.com/hooks/coolify/••••  │
│                 [Tạo token mới] [Sao chép]                   │
│ Tài khoản test  qa-bot@…   ••••   [Đổi]                      │
│ [Kiểm tra kết nối]  ● Kết nối OK — Coolify v4.x              │
└──────────────────────────────────────────────────────────────┘
Dự án bật Coolify: tms-web (app 9f3c…) · tối đa 3 vòng test · timeout 40'
```
Nhãn hiển thị (substate, xem R15): `pr-draft → preview-building → ai-testing 1/3 → fixing 1/3 → reviewing → pr-ready`.

## 11. Kết quả kiểm chứng trên Coolify thật (spike 2026-12-08, chi tiết: spike-coolify-261208.md)
Đã kiểm chứng: endpoint tạo/redeploy/xoá preview theo PR + ghim commit SHA; deployment API trả `status` + `commit` (đúng head SHA) ⇒ không cần webhook để biết SHA; xoá preview dọn container (C8); huỷ deployment; PR draft vẫn build (fetch `refs/pull/<id>/head`); đăng nhập trọn vòng qua preview HTTPS bằng tài khoản test, tms-web → tms-be gRPC qua alias mạng `tms-be`.
Phát hiện đưa vào adapter contract (R mới khi tạo ticket):
- **R16** `previewTimeoutMin` mặc định **40** (đo thực tế 15–30 phút/lần build tms-web).
- **R17** Cấu hình per-project `tenantHostPrefix` (tms-web lấy mã tenant từ nhãn đầu hostname ⇒ template `intectest.pr{{pr_id}}.{{domain}}`).
- **R18** Preview chạy HTTPS (cookie `Secure`); chứng chỉ LAN tự ký ⇒ tester bật `ignoreHTTPSErrors`.
- **R19** Onboarding dự án: phát hiện submodule private (Coolify 4.7.10 không clone được bằng key) → tắt hoặc cảnh báo; bước "bootstrap DB test" do người duyệt; seed tài khoản test, lưu file 0600, queue truyền cho tester bằng tham chiếu file.
- **R20** Đổi env preview trên Coolify ⇒ build lại toàn bộ image ⇒ queue **không** được sửa env theo từng PR; URL đăng nhập tự suy từ host: tms-web dùng `AUTH_TRUST_HOST=true` và bỏ hẳn `NEXTAUTH_URL` (đã kiểm chứng trên PR 210 và host giả pr999). Onboarding dự án Next.js/next-auth phải ghi bước này.
Còn mở: quyền MCP Coolify cho bot Intec Kit (đang dùng API token riêng ở ~/.config/intec/, 0600).

## 12. Nguồn tham vấn
- BA (2026-12-08 01:27): AC mơ hồ R1/R2/R4/R6/R8/R9/R10/R12/R13, BR-CF-01…10, spike IK-0, tên trạng thái → đã nhận vào 4b/5b/9/10.
- BA + QA lần 2 (2026-12-08 20:4x, về C10–C12, R16–R20): mâu thuẫn tài liệu, BR-CF-11…18, 14 rủi ro mới, case 17–33 → đã nhận vào 4c.
- QA (2026-12-08 01:27, scout fff6cd2): 8 rủi ro (race SHA, route công khai, false fail DB chung, infra vs code, tương thích ngược, lock, đếm vòng, secret tester), 10 case thiếu, schema verdict, fake server → đã nhận vào 4b/5b. Kiểm lại: `verify?`/`review?`/`verifySlot?` đúng là substate ở `src/todos.ts:200-206`.

## 13. Câu hỏi đã chốt (2026-12-08 20:37 → C13, phương án A)
Dữ liệu test dồn lại trên `tms_test` dùng chung: vòng 2 chạy trên dữ liệu vòng 1 để lại, todo sau chạy trên dữ liệu của mọi todo trước ⇒ nguồn false FAIL lớn nhất (QA). Phương án:
- **A (khuyến nghị):** không reset DB; tester bắt buộc tạo dữ liệu mới gắn tiền tố riêng `ik<todo>r<vòng>-` và chỉ khẳng định trên dữ liệu mình tạo; verdict ghi `db_state`; FAIL do dữ liệu cũ ⇒ `inconclusive`. Rẻ, không đụng DB.
- B: reset `tms_test` về bản seed trước mỗi lượt test (script per-project, chạy trong slot C9). Sạch nhất nhưng thêm ~1–2 phút/lượt và cần script reset cho từng dự án.
- C: DB riêng cho mỗi todo. Đắt, phải dựng nhiều tms-be ⇒ không khuyến nghị.
