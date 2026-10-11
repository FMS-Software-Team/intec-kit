// Thao tác dữ liệu vòng đời task. Tách khỏi cli.ts để test được mà không chạy CLI.
import { sha256Hex, stableJson } from "./approval.ts";
import { newId, withTransaction } from "./db.ts";
import type { Pool } from "pg";
import type { Queryable } from "./db.ts";
import type { FindingSeverity, FindingKind } from "./review.ts";
import { transitionTask } from "./state.ts";

export interface CreateTaskInput {
  title: string;
  description?: string;
  targetFiles?: string[];
  dependsOn?: string[];
}

export interface TaskRevisionInput {
  title: string;
  description?: string;
  targetFiles?: string[];
}

/** Tạo task + revision 1 và đưa ngay sang `routing` (created chỉ là trạng thái trong cùng transaction). */
export async function createTask(pool: Pool, input: CreateTaskInput): Promise<string> {
  const taskId = newId();
  const description = input.description ?? "";
  const targetFiles = input.targetFiles ?? [];
  await withTransaction(pool, async (client) => {
    await client.query(
      "INSERT INTO tasks (id, title, description, target_files) VALUES ($1, $2, $3, $4::jsonb)",
      [taskId, input.title, description, JSON.stringify(targetFiles)],
    );
    await client.query(
      `INSERT INTO task_revisions (id, task_id, revision, title, description, target_files, content_digest)
       VALUES ($1, $2, 1, $3, $4, $5::jsonb, $6)`,
      [newId(), taskId, input.title, description, JSON.stringify(targetFiles), revisionDigest({ title: input.title, description, targetFiles })],
    );
    const dependsOn = input.dependsOn ?? [];
    if (dependsOn.length > 0) {
      await client.query("INSERT INTO task_dependencies (task_id, depends_on_task_id) SELECT $1, unnest($2::text[])", [
        taskId,
        dependsOn,
      ]);
    }
    await transitionTask(client, taskId, "routing");
  });
  return taskId;
}

export function revisionDigest(input: { title: string; description: string; targetFiles: string[] }): string {
  return sha256Hex(
    stableJson({ title: input.title, description: input.description, target_files: input.targetFiles }),
  );
}

/**
 * Sửa input = insert revision mới và trỏ current_revision sang nó.
 * Đây là thao tác làm approval cũ vô hiệu (digest đổi).
 */
export async function addRevision(pool: Pool, taskId: string, input: TaskRevisionInput): Promise<number> {
  const description = input.description ?? "";
  const targetFiles = input.targetFiles ?? [];
  return withTransaction(pool, async (client) => {
    const locked = await client.query<{ current_revision: number }>(
      "SELECT current_revision FROM tasks WHERE id = $1 FOR UPDATE",
      [taskId],
    );
    const current = locked.rows[0];
    if (!current) throw new Error(`task ${taskId} not found`);
    const revision = current.current_revision + 1;
    await client.query(
      `INSERT INTO task_revisions (id, task_id, revision, title, description, target_files, content_digest)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [newId(), taskId, revision, input.title, description, JSON.stringify(targetFiles), revisionDigest({ title: input.title, description, targetFiles })],
    );
    await client.query("UPDATE tasks SET current_revision = $2, updated_at = now() WHERE id = $1", [taskId, revision]);
    return revision;
  });
}

export async function addDependency(pool: Pool, taskId: string, dependsOnTaskId: string): Promise<void> {
  await pool.query("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ($1, $2)", [taskId, dependsOnTaskId]);
}

export async function setDependencyStatus(
  pool: Pool,
  taskId: string,
  dependsOnTaskId: string,
  status: "pending" | "satisfied" | "waived",
): Promise<void> {
  await pool.query("UPDATE task_dependencies SET status = $3 WHERE task_id = $1 AND depends_on_task_id = $2", [
    taskId,
    dependsOnTaskId,
    status,
  ]);
}

export interface AddFindingInput {
  kind: FindingKind;
  severity: FindingSeverity;
  detail: string;
}

export async function addReviewFinding(client: Queryable, taskId: string, input: AddFindingInput): Promise<string> {
  const revision = await client.query<{ id: string }>(
    `SELECT r.id FROM tasks t JOIN task_revisions r ON r.task_id = t.id AND r.revision = t.current_revision WHERE t.id = $1`,
    [taskId],
  );
  const revisionId = revision.rows[0]?.id;
  if (!revisionId) throw new Error(`task ${taskId} has no current revision`);
  const id = newId();
  await client.query(
    `INSERT INTO review_findings (id, task_id, task_revision_id, kind, severity, detail)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, taskId, revisionId, input.kind, input.severity, input.detail],
  );
  return id;
}

export async function resolveFinding(pool: Pool, findingId: string): Promise<void> {
  await pool.query("UPDATE review_findings SET resolved = true WHERE id = $1", [findingId]);
}

export async function setRoute(pool: Pool, taskId: string, route: string): Promise<void> {
  await pool.query("UPDATE tasks SET route = $2, updated_at = now() WHERE id = $1", [taskId, route]);
}
