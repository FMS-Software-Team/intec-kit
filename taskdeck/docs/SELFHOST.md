# Selfhost taskdeck bằng Docker Compose

Stack gồm 3 service: `postgres` (source of truth), `migrate` (chạy migration một lần),
`app` (API + UI + engine `pi` chạy advise/review/cook trong git worktree).

## Yêu cầu

- Docker + Docker Compose v2
- `pi` CLI đã cài và có auth trên host (credential nằm trong `~/.pi/agent/auth.json` —
  container mount nguyên `~/.pi` nên dùng chung auth với host)
- Repo mục tiêu là git repo (pipeline tạo worktree từ `TASKDECK_BASE_REF`)

## Cài đặt

```bash
cd taskdeck

# 1. Tạo .env cho compose (khác với .env chạy CLI trên host)
cp .env.selfhost.example .env
# Sửa tối thiểu: TASKDECK_JWT_SECRET (openssl rand -hex 32), TASKDECK_REPO,
# TASKDECK_WORKTREES, PI_HOME.

# 2. Tạo sẵn thư mục worktree bằng USER THƯỜNG (để owner = uid 1000 = 'node' trong container)
mkdir -p "$TASKDECK_WORKTREES"   # đọc giá trị từ .env

# 3. Build + start (migrate chạy trước, app chờ migrate xong)
docker compose up -d --build

# 4. Tạo approver user đầu tiên (đăng nhập UI + taskdeck approve)
docker compose exec app node --experimental-strip-types src/cli.ts \
  user create --username admin --password '<mật khẩu>'
```

UI: http://127.0.0.1:4310 — đăng nhập bằng user vừa tạo.

## Luồng vận hành trong container

Pipeline (`advise`/`review`/`run`) phải chạy **trong cùng container `app`** để
`activeRunIds` + reconcile stale-run hoạt động đúng; KHÔNG chạy `docker compose run`
cho `taskdeck run` (process khác nhau không chia sẻ active-run set).

```bash
exec="docker compose exec app node --experimental-strip-types src/cli.ts"
$exec create --title "..." --description "..." --target-file src/foo.ts
$exec route <taskId>            # hoặc --route <route> nếu Jev escalate
$exec advise <taskId>
$exec review <taskId>
$exec approve <taskId> --as admin
$exec run <taskId>
$exec status [taskId]
```

Log từng run: `$TASKDECK_WORKTREES/_logs/*.log` (path cũng lưu trong `runs.log_path`).

## Kiến trúc mount

| Host | Container | Mode | Mục đích |
|---|---|---|---|
| `TASKDECK_REPO` | `/repo` | rw | Repo nguồn; `git worktree add` ghi vào `/repo/.git/worktrees/` nên không mount ro được |
| `TASKDECK_WORKTREES` | `/worktrees` | rw | Worktree dùng-một-lần + `_logs/` |
| `PI_HOME` (`~/.pi`) | `/home/node/.pi` | rw | pi auth + skills (`ak-cook`, `ak-advise`); pi ghi session state |

Quan hệ uid: container chạy user `node` = uid 1000. Trên host Linux user đầu tiên
thường là 1000 nên khớp; nếu uid khác, `chown -R 1000:1000` các mount rw.
Git `safe.directory '*'` đã set sẵn trong image vì `.git` thuộc uid khác.

## Biến môi trường quan trọng

- `POSTGRES_PASSWORD` / `RUNNER_PASSWORD`: chỉ áp khi khởi tạo volume DB lần đầu
  (runner password nằm trong `migrations/001_init.sql`; đổi phải đổi cả migration
  hoặc `ALTER ROLE`).
- `DATABASE_URL`/`TASKDECK_RUNNER_DSN` trong compose trỏ `postgres:5432` (mạng nội bộ)
  — KHÔNG phải `127.0.0.1:55433` như khi chạy CLI trên host.
- Postgres trên host vẫn expose `127.0.0.1:${DB_PORT}` cho `psql`/backup.
- `TYPESAFE_API_KEY` trống => Jev escalate cho người chọn route (không fail).

## Backup / nâng cấp

```bash
# Backup DB
docker compose exec postgres pg_dump -U taskdeck taskdeck > backup-$(date +%F).sql

# Nâng cấp code mới (migrate chạy lại tự động, chỉ áp file .sql chưa có)
docker compose up -d --build
```

Dữ liệu cần backup: volume `taskdeck_pgdata` (DB) và `$TASKDECK_WORKTREES/_logs`
(log + diff của các run).

## Troubleshooting

- `taskdeck listening` không xuất hiện / app unhealthy: `docker compose logs app` —
  hay gặp nhất là thiếu `TASKDECK_JWT_SECRET` hoặc mount `TASKDECK_WORKTREES` không
  ghi được (tạo bằng sudo => root-owned).
- `git worktree add` báo "dubious ownership": image đã cấu hình `safe.directory *`;
  nếu rebuild image cũ hơn, build lại.
- Run bị failed với `spawn pi ENOENT`: image thiếu pi — build lại, kiểm tra `PI_VERSION`.
- pi báo lỗi auth/engine: chạy `pi auth check --provider 9router` trên host; đảm bảo
  `PI_HOME` mount đúng và `~/.pi/agent/auth.json` có key.
