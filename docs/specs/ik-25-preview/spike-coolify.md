# IK-24 spike — Coolify thật (tiến độ 2026-12-08 15:3x)

- Instance: http://192.168.1.75:8000 (LAN), Coolify v4.7.10, 1 server `localhost`, 1 project "My first project".
- Token: "intec-kit IK-24 spike" (Read/Write/Deploy/Delete, hết hạn 30 ngày), lưu `~/.config/intec/coolify-ik24.env` + `.hdr` quyền 0600. Gọi API bằng `curl -H @~/.config/intec/coolify-ik24.hdr` (token không qua argv).
- App hiện có: `inboxos-trial` (hvantoan/ChatbotX, dockercompose, exited:unhealthy, preview tắt, template `{{pr_id}}.{{domain}}`).
- Chưa có tms-be, tms-web, DB nào.

## Phát hiện chặn
1. **Chưa có GitHub App riêng** — chỉ source "Public GitHub". Preview theo PR cho repo private (FMS-Software-Team/tms-web, tms_application) cần tạo GitHub App trên Coolify và cài vào org FMS-Software-Team (cần quyền admin org).
2. Coolify chạy trong LAN (192.168.1.75). Webhook ra intec.henmio.com đi qua Internet nên được; còn domain preview (`{{pr_id}}.{{domain}}`) cần wildcard DNS/proxy để AI tester trên máy vif mở được — kiểm tiếp.

## Còn lại của spike
Commit SHA trong deployment API, preview cho PR draft, endpoint tạo/xoá preview, payload webhook thật → làm sau khi có GitHub App.

## Cập nhật 2026-12-08 — đường vào Coolify
- Settings → General: URL (fqdn) TRỐNG → Coolify chỉ có địa chỉ LAN http://192.168.1.75:8000.
- Coolify chạy cùng host với intec (192.168.1.75); tunnel `henmio` (/home/vif/.cloudflared/config-henmio.yml) đang phục vụ intec.henmio.com → :4318, chưa có route Coolify.
- Hệ quả: GitHub App webhook (push/PR → preview tự build) không tới được Coolify cho đến khi có hostname public.
- Preview cho AI tester: KHÔNG cần public — dùng domain sslip `*.192.168.1.75.sslip.io` (tester chạy cùng host).
- Đang chờ PO chọn: A) coolify.henmio.com chỉ ingress path ^/webhooks/ (khuyến nghị); B) public toàn bộ; C) không public, intec gọi API deploy thủ công.

## PO chốt 2026-12-08 15:37 — phương án C
Coolify KHÔNG public; GitHub không gửi webhook vào Coolify; intec tự gọi API để build preview (ghi C10 trong analysis).

### API v4.7.10 (đối chiếu openapi.yaml tag v4.7.10)
- `POST /api/v1/applications/{uuid}/previews` — tạo/redeploy preview cho PR: `pull_request_id`, `git_type` (github → fetch `pull/{id}/head`; bắt buộc nếu source không phải GitHub/GitLab App), `commit` (SHA, cần quyền write), `force`, `deploy` (false = chỉ tạo để set domain trước). Preview đã có → redeploy.
- `GET /api/v1/applications/{uuid}/previews` · `GET|DELETE|PATCH /api/v1/applications/{uuid}/previews/{pull_request_id}` (DELETE cần write + deploy; PATCH thay domain) · `GET .../previews/{pull_request_id}/logs`.
- `POST /api/v1/deploy?uuid=&pr=&cancel_previous=building` — deploy theo PR (thay thế).
- `GET /api/v1/deployments/{uuid}` → ApplicationDeploymentQueue có `commit`, `status`, `pull_request_id`, `deployment_url`, `is_api`, `logs` ⇒ **xác minh được head SHA** (gỡ nghi vấn "webhook không có SHA": poll deployment là đủ). `POST /deployments/{uuid}/cancel` có sẵn (BR-CF-04).

### Quyền đọc repo private (blocker còn lại)
- Tài khoản gh `hvantoan`: org FMS-Software-Team role **member**, quyền repo tms-web/tms_application = **WRITE** (không phải admin) → không tự thêm deploy key, không tự cài GitHub App lên org.
- Org owners: minhdzu, MinhVuFMS, ntduyfit — cần một người thao tác.
- tms-web base `dev`; tms_application base `main`.

### PO chốt 2026-12-08 15:39 — deploy key chỉ đọc (phương án A)
- Coolify private keys tạo bằng "Generate ED25519" (private key chỉ nằm trong Coolify): `deploy-tms-web` (uuid ujya35gpr5t6l6ze109lav8v), `deploy-tms-application` (uuid lxizs39tfnvssnfw1cqeynzu).
- Public key + link dán: plans/reports/coolify-deploy-keys-261208.md. Chờ owner org (minhdzu / MinhVuFMS / ntduyfit) thêm vào 2 repo, read-only.
- Sau khi có key: tạo app qua `POST /api/v1/applications/private-deploy-key` rồi thử preview bằng `POST /applications/{uuid}/previews` (git_type github, commit SHA).

### PO đổi 2026-12-08 15:42 — SSH key trên tài khoản GitHub hvantoan (thay deploy key)
- Giữ 1 key Coolify `github-hvantoan` (uuid ujya35gpr5t6l6ze109lav8v); đã xoá key `deploy-tms-application` (lxizs39…). File coolify-deploy-keys-261208.md đã lỗi thời.
- Rủi ro chấp nhận: key mang toàn quyền đọc/ghi repo của hvantoan; Coolify LAN-only. Khi owner org thêm deploy key được thì gỡ key này khỏi tài khoản.
- gh token thiếu scope admin:public_key → đang chạy `gh auth refresh -s admin:public_key` (device flow, chờ PO nhập mã).

### Kết quả thử thật 2026-12-08 15:45–16:00
- gh token thêm scope admin:public_key (PO xác nhận device flow 15:45); key Coolify `github-hvantoan` đã thêm vào tài khoản GitHub hvantoan (title "coolify-intec-preview (192.168.1.75)", id 172492123).
- Coolify project `intec-preview` (uuid eei023p5j2xo7t6j9pibdtqj), app `tms-web` (uuid gbvlmrweydkdr86lgua9ri0g): private-deploy-key, branch dev, dockerfile, port 4700, domain http://tms-web.192.168.1.75.sslip.io; Traefik của Coolify nghe :9080/:9443 (không phải 80/443) ⇒ URL truy cập thực = http://<host>:9080.
- Env: NEXTAUTH_SECRET (ngẫu nhiên, preview + prod), NEXTAUTH_URL, NEXT_DISABLE_TELEMETRY. CHƯA đặt GRPC_HOST (.env.sample trỏ staging-tms-api.fumydatacenter.com — cần TMS/PO đồng ý trước khi cho preview gọi staging; liên quan C6).
- `POST /applications/{uuid}/previews {pull_request_id:210, git_type:github, commit:<sha>}` → 201, trả `deployment_uuid` + preview domain `http://210.tms-web.192.168.1.75.sslip.io` (template `{{pr_id}}.{{domain}}`).
- `GET /deployments/{uuid}` trả `status` (in_progress/finished/failed), `commit` (đúng head SHA), `pull_request_id`, `is_api: true`, `deployment_url`. `logs` = null qua API ⇒ link log cho PO dùng `deployment_url` trên UI.
- Coolify fetch `refs/pull/<id>/head` bằng SSH key ⇒ trạng thái draft/merged của PR không ảnh hưởng (gỡ câu hỏi "Coolify có build PR draft không").
- Lần 1 FAIL: submodule `tms_application_proto` — Coolify 4.7.10 chạy `git submodule update` với `-o IdentityFile=none` ⇒ submodule SSH private không clone được (giới hạn Coolify, không phải quyền). tms-web không cần submodule để build (code sinh sẵn trong integration/) ⇒ đặt `is_git_submodules_enabled=false`. Ghi vào adapter contract: onboarding phải phát hiện submodule private và tắt/hoặc cảnh báo.
- Lần 2 (deployment ylqocdodrzt5iobwgnqlk9c8): đang build `next build` > 5 phút (preview timeout mặc định 20 phút trong R1 là hợp lý).
- 16:06: lần 2 vẫn `docker buildx build` (13+ phút), host load ~23 (máy đang chạy nhiều việc) ⇒ build tms-web trên host này có thể vượt 20 phút; xem lại `previewTimeoutMin` (đề xuất mặc định 30) sau khi có số đo thật. Watcher nền ghi kết quả vào /tmp/cf-openapi/dep2.done.
- 16:21: lần 2 **finished** (~29 phút, host load ~23). Preview phục vụ ở basePath `/tms` (`/` trả 404, `/tms/login` 200).

## PO chốt 2026-12-08 16:45 — dựng tms fe + be, một PG dùng chung cả hệ thống (C11)
Tài nguyên Coolify (không ghi mật khẩu; mật khẩu chỉ nằm trong Coolify hoặc file 0600 dưới ~/.config/intec/):
| Tài nguyên | uuid | Ghi chú |
|---|---|---|
| Project `shared-services` | otamojogpn8pciq2zkdijgl4 | Hạ tầng dùng chung |
| PG `pg-shared` | owjeefbyflonpd96knycqaye | `timescale/timescaledb:latest-pg17`, PG 17.12, timescaledb 2.32.2, không public. Mỗi app một database + role riêng |
| DB/role `tms_test` trong pg-shared | — | Mật khẩu ở `~/.config/intec/pg-shared-tms_test.env` (0600) |
| Redis `tms-redis` | zuvfqgeld46k3bxhyhdd0zzp | redis:7-alpine, có mật khẩu, không public |
| App `tms-be` | pusfudbmi7yu9ybmwcbzou0t | tms_application, nhánh `main`, Dockerfile, ports `8081,50051`, network alias `tms-be`, submodule tắt, https? không — `http://tms-be.192.168.1.75.sslip.io:9080` |
| App `tms-web` | gbvlmrweydkdr86lgua9ri0g | fqdn `https://tms-web.192.168.1.75.sslip.io`, preview template `intectest.pr{{pr_id}}.{{domain}}` |
| Preview PR 210 | bbsixnhcvt9ufzx5jenunuy2 | `https://intectest.pr210.tms-web.192.168.1.75.sslip.io:9443/tms` |

Biến môi trường tms-be (prod + preview): `APP_DATABASE_POSTGRES_DNS` (pg-shared/tms_test), `APP_REDIS_ADDR/PASSWORD/DB`, `APP_JWT_SECRET` (ngẫu nhiên), `APP_SENTRY_DSN` = DSN giả trỏ 127.0.0.1 (không gửi về Sentry thật), `SENTRY_ENVIRONMENT=preview`, `APP_CLOUDFLARE_BUCKET=tms-preview-disabled` (upload ảnh sẽ lỗi thay vì ghi vào bucket production `tms`). Mongo giữ nguyên cấu hình gốc (chỉ đọc danh mục đơn vị hành chính) — **PO chốt 2026-12-08 20:3x: giữ nối Mongo gốc (C12)**.
Biến tms-web: `GRPC_HOST=http://tms-be:50051`, `NEXTAUTH_URL` (prod `https://tms-web…:9443/tms/api/auth`, preview `https://intectest.pr210…:9443/tms/api/auth`).

### Kết quả kiểm chứng 2026-12-08 17:00–18:35
- tms-be build ~7 phút, chạy ổn: gRPC :50051, HTTP gateway thật ở **:8081** (log in ":8080", Dockerfile EXPOSE 8080 — lỗi nhỏ của repo tms_application). Swagger qua Traefik 200.
- Từ container preview tms-web: TCP `tms-be:50051` thông (cùng network `coolify`, alias cố định).
- **Đăng nhập trọn vòng** bằng tài khoản test qua preview HTTPS: callback 302, cookie phiên lưu được, session `tester@intectest`, trang sau đăng nhập `/tms/warehouses` 200.
- C8 kiểm chứng: `DELETE /applications/{uuid}/previews/{pr}` → 200 "deletion request queued", container bị xoá, GET preview → 404. `POST /deployments/{uuid}/cancel` → "cancelled-by-user".
- Thời gian build preview tms-web: 29 phút (load ~23), 30 phút, 16 phút, 15 phút (load ~6–10). ⇒ `previewTimeoutMin` mặc định đề xuất **40**.

### Phát hiện bắt buộc ghi vào adapter contract IK-25
1. **DB test mới trống**: migration golang-migrate của tms-be giả định schema staging có sẵn ⇒ lần đầu "Dirty database version 1". Bootstrap đã làm: để ent tạo schema, áp từng file `migrations/*.up.sql` (3 file lỗi vì bảng cũ không còn — vô hại), rồi đặt `schema_migrations` = 26/clean. Mỗi khi tms-be thêm migration mới, chạy bình thường. Onboarding dự án phải có bước "bootstrap DB test" do người duyệt.
2. **Tài khoản test cho AI tester (C6)**: `/api/v1/tenants/register` đòi JWT ⇒ seed thẳng DB theo đúng logic `tenantService.Register` (pbkdf2-sha256 10000 vòng, salt 32 byte, ULID). Tenant `intectest`, user `tester` (admin); thông tin đăng nhập ở `~/.config/intec/tms-test-account.env` (0600). Queue đưa vào tester bằng tham chiếu file, không chép vào brief.
3. **tms-web lấy mã tenant từ nhãn đầu của hostname** ⇒ preview template phải bắt đầu bằng mã tenant test: `intectest.pr{{pr_id}}.{{domain}}`. (Cấu hình per-project: `tenantHostPrefix`.)
4. **Cookie phiên `Secure` khi NODE_ENV=production** ⇒ preview phải chạy HTTPS. Đã dùng Traefik :9443 với chứng chỉ mặc định tự ký (LAN không xin được Let's Encrypt) ⇒ AI tester (Playwright/browser) phải bật `ignoreHTTPSErrors`.
5. **`NEXTAUTH_URL` phụ thuộc từng PR** — ĐÃ GIẢI QUYẾT 2026-12-08 20:30, không đổi code TMS: bỏ `NEXTAUTH_URL` ở **cả prod lẫn preview** (Coolify 4.7.10 tự lấy biến prod khi preview không khai báo khoá đó), thêm `AUTH_TRUST_HOST=true` ⇒ next-auth 4.24 suy origin từ `X-Forwarded-Host/Proto` của Traefik; client đã đặt `basePath=/tms/api/auth` trong `app/providers.tsx`, cookie phiên có tên cố định `tms-auth-token`. Để `NEXTAUTH_URL=` rỗng thì lỗi `ERR_INVALID_URL` ⇒ phải bỏ hẳn khoá. Kiểm chứng: image PR 210 chạy trên host giả `intectest.pr999…` → đăng nhập OK, session `tester@intectest`, `/tms/warehouses` 200; preview PR 210 thật qua Traefik :9443 → kết quả giống hệt. Đổi env có lúc build lại cả image (~15 phút), có lúc dùng lại image ⇒ queue không sửa env theo từng PR.
6. Backend dùng chung cho mọi preview qua network alias Coolify (`custom_network_aliases`), không dùng tên container (tên container app thường có hậu tố thời gian).
7. Redis/PG do Coolify tạo: API không trả mật khẩu ⇒ lấy từ env trong container khi cấu hình, không in ra.

### Rủi ro bảo mật cần báo PO / bot TMS
- `tms_application/config.yaml` đang commit thông tin kết nối production/staging (Mongo, Postgres staging trong dòng comment, R2, Sentry, JWT). Không chép lại các giá trị này; đề xuất bot TMS chuyển sang biến môi trường và xoay vòng khoá.
