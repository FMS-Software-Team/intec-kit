# taskdeck

Task orchestration pipeline (create → route → prepare → review → approve → cook) với Postgres làm source of truth. Code comments và docs dùng **tiếng Việt có dấu** — giữ convention này.

## Stack

- Node ≥22.6, chạy TypeScript trực tiếp qua `node --experimental-strip-types` (KHÔNG có build step, KHÔNG dùng tsx/ts-node).
- `"type": "module"` — imports nội bộ bắt buộc đuôi `.ts` (vd `import { x } from "./db.ts"`).
- Fastify 5 (`src/server.ts` + `public/` static UI), `pg` driver, `jose` JWT.
- CLI entrypoint duy nhất: `src/cli.ts` (`npm run taskdeck -- <cmd>`).
- Docker selfhost: postgres + migrate + app, engine `pi` chạy advise/review/cook trong git worktree — chi tiết `@docs/SELFHOST.md`.

## Commands

| Lệnh | Dùng khi |
|---|---|
| `npm run migrate` | Áp migration `.sql` chưa chạy (idempotent) |
| `npm run dev` | Serve + watch, UI http://127.0.0.1:4310 |
| `npm test` | Unit tests (`test/**/*.test.ts`, không cần DB) |
| `npm run test:integration` | Cần Postgres thật (`docker compose up -d`), serial |
| `npm run typecheck` | `tsc -p tsconfig.json` |
| `npm run taskdeck -- <cmd>` | `create/route/advise/review/approve/run/status/user/migrate/serve` |

## Kiến trúc

```
src/cli.ts        CLI + orchestration các stage (advise/review/approve/run)
src/server.ts     Fastify API + UI
src/state.ts      State machine 11 trạng thái — file chuẩn, xem TRANSITIONS
src/tasks.ts      createTask
src/jev.ts        Route decision (Typesafe API; key trống → escalate người chọn)
src/review.ts     Parse findings JSON array từ engine
src/runner.ts     Spawn `pi` skill (ak-advise/ak-cook) trong worktree, activeRunIds in-process
src/dispatch.ts   dispatchRun + reconcileOrphanedRuns
src/approval.ts   Quorum/approve logic
src/auth.ts       User + JWT
src/config.ts     Mọi env var (mặc định dev an toàn, xem trước khi thêm env mới)
src/db.ts         Pool, migrate, withTransaction, Queryable
migrations/       SQL thuần, chỉ thêm file mới
```

Pipeline: `created → routing → preparing → reviewing → awaiting_approval → approved → running → succeeded|failed`. `blocked` thoát về `reviewing`; `cancelled` từ mọi trạng thái non-terminal.

## Env chính

- `DATABASE_URL` (host: `127.0.0.1:55433`; compose: `postgres:5432`) — hai giá trị KHÁC nhau tùy nơi chạy.
- `TASKDECK_RUNNER_DSN` — role `taskdeck_runner` giới hạn quyền cho engine.
- `TASKDECK_JWT_SECRET` (bắt buộc trong compose), `TASKDECK_REPO`, `TASKDECK_WORKTREES`, `TASKDECK_BASE_REF`.
- `JEV_DISABLED=1` / `TYPESAFE_API_KEY` trống → escalate cho người chọn route.
- `ENGINE_PROVIDER`/`ENGINE_MODEL`, `COOK_SKILL_PATH`/`ADVISE_SKILL_PATH` (trỏ vào `~/.pi/agent/skills/`).

## Conventions

- Hàm quyết định thuần (pure): nhận threshold/config qua tham số, KHÔNG đọc `process.env` bên trong — test stub được mà không đổi môi trường (pattern `config.ts`).
- DB role tách: app ghi, runner DSN hạn chế — đừng dùng `DATABASE_URL` cho code path của engine.
