-- 001_init.sql — schema taskdeck + role giới hạn cho tiến trình cook.
-- Plain SQL, chạy bằng node --experimental-strip-types src/cli.ts migrate.

-- Runner tự bọc mỗi file trong một transaction; file này KHÔNG tự BEGIN/COMMIT.

CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  username      text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role          text NOT NULL DEFAULT 'approver',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tasks (
  id               text PRIMARY KEY,
  title            text NOT NULL,
  description      text NOT NULL DEFAULT '',
  target_files     jsonb NOT NULL DEFAULT '[]'::jsonb,
  status           text NOT NULL DEFAULT 'created',
  route            text,
  current_revision int NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Sửa input = insert revision mới, không update tại chỗ.
CREATE TABLE IF NOT EXISTS task_revisions (
  id            text PRIMARY KEY,
  task_id       text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  revision      int NOT NULL,
  title         text NOT NULL,
  description   text NOT NULL DEFAULT '',
  target_files  jsonb NOT NULL DEFAULT '[]'::jsonb,
  content_digest text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, revision)
);

CREATE TABLE IF NOT EXISTS advice_artifacts (
  id               text PRIMARY KEY,
  task_id          text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_revision_id text NOT NULL REFERENCES task_revisions(id) ON DELETE CASCADE,
  body             text NOT NULL,
  sha256           text NOT NULL,
  engine           text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS review_findings (
  id               text PRIMARY KEY,
  task_id          text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_revision_id text NOT NULL REFERENCES task_revisions(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('gap', 'dependency', 'risk')),
  severity         text NOT NULL CHECK (severity IN ('info', 'warn', 'blocker')),
  detail           text NOT NULL,
  resolved         boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id             text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id  text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'satisfied', 'waived')),
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);

-- Append-only. Hiệu lực được TÍNH LẠI (digest) tại thời điểm dispatch, không lưu cờ boolean.
CREATE TABLE IF NOT EXISTS approvals (
  id                   text PRIMARY KEY,
  task_id              text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_revision_id     text NOT NULL REFERENCES task_revisions(id) ON DELETE CASCADE,
  route                text NOT NULL,
  digest               text NOT NULL,
  approved_by_user_id  text NOT NULL REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  revoked_at           timestamptz
);

CREATE TABLE IF NOT EXISTS runs (
  id               text PRIMARY KEY,
  task_id          text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_revision_id text NOT NULL REFERENCES task_revisions(id) ON DELETE CASCADE,
  route            text NOT NULL,
  status           text NOT NULL CHECK (status IN ('claimed', 'running', 'succeeded', 'failed', 'killed')),
  engine           text NOT NULL,
  worktree_path    text,
  log_path         text,
  diff_ref         text,
  exit_code        int,
  started_at       timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS decisions (
  id                   text PRIMARY KEY,
  task_id              text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_revision_id     text NOT NULL REFERENCES task_revisions(id) ON DELETE CASCADE,
  kind                 text NOT NULL,
  question_set_version int NOT NULL,
  state_digest         text NOT NULL,
  answer_json          jsonb NOT NULL,
  confidence           double precision,
  decided_by           text NOT NULL CHECK (decided_by IN ('jev', 'human', 'llm-fallback')),
  guardrail_fired      text,
  usage                jsonb,
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- Chốt thứ hai cho "đúng một run đang hoạt động" (tầng app đã kiểm tra trong transaction).
CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active
  ON runs(task_id) WHERE status IN ('claimed', 'running');

CREATE INDEX IF NOT EXISTS approvals_active
  ON approvals(task_id, task_revision_id) WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS runs_stale ON runs(status, created_at);

-- Role giới hạn cho tiến trình cook: đọc được artifact, ghi được đúng run của nó,
-- KHÔNG có bất kỳ quyền nào trên approvals và không đổi được tasks.status.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'taskdeck_runner') THEN
    CREATE ROLE taskdeck_runner LOGIN PASSWORD 'runner';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO taskdeck_runner;
GRANT SELECT ON tasks, task_revisions, advice_artifacts, review_findings, task_dependencies, runs
  TO taskdeck_runner;
GRANT UPDATE (status, exit_code, finished_at, log_path, diff_ref) ON runs TO taskdeck_runner;

REVOKE ALL ON approvals FROM taskdeck_runner;
REVOKE INSERT, UPDATE, DELETE ON tasks, task_revisions, review_findings, task_dependencies, decisions
  FROM taskdeck_runner;

