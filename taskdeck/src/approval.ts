// Approval gate: authorization bền vững, không phải cờ CLI.
// Approval lưu DIGEST; hiệu lực được tính lại rồi so sánh tại thời điểm dispatch.
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { newId, withTransaction } from "./db.ts";
import type { Queryable } from "./db.ts";
import { transitionTask } from "./state.ts";

export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * Serializer JSON bất biến: key sort, chỉ nhận giá trị JSON.
 * Không dùng JSON.stringify trực tiếp vì thứ tự key và value không-JSON làm digest đổi vô cớ.
 */
export function stableJson(value: unknown): string {
  const ancestors = new WeakSet<object>();

  const serialize = (current: unknown): string => {
    if (current === null) return "null";
    if (typeof current === "string" || typeof current === "boolean") return JSON.stringify(current);
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new TypeError("digest input must contain finite numbers only");
      return JSON.stringify(current);
    }
    if (typeof current !== "object") throw new TypeError("digest input must contain JSON values only");
    if (ancestors.has(current)) throw new TypeError("digest input must not be cyclic");

    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        return `[${current.map((item) => serialize(item)).join(",")}]`;
      }
      const prototype = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("digest input must contain plain objects only");
      }
      const record = current as Record<string, unknown>;
      const entries = Object.keys(record)
        .sort()
        .map((keyName) => `${JSON.stringify(keyName)}:${serialize(record[keyName])}`);
      return `{${entries.join(",")}}`;
    } finally {
      ancestors.delete(current);
    }
  };

  return serialize(value);
}

export interface ApprovalInputs {
  digest: string;
  revisionId: string;
  revision: number;
  route: string;
}

/**
 * Digest của "trạng thái đã được review": nội dung revision hiện hành, route, advice đã sinh,
 * và tập finding (id, kind, severity, resolved). Sửa bất kỳ thứ nào => digest đổi => approval cũ vô hiệu.
 */
export async function computeApprovalDigest(
  client: Queryable,
  taskId: string,
): Promise<ApprovalInputs | undefined> {
  const task = await client.query<{ route: string | null; current_revision: number }>(
    "SELECT route, current_revision FROM tasks WHERE id = $1",
    [taskId],
  );
  const current = task.rows[0];
  if (!current) return undefined;

  const revision = await client.query<{
    id: string;
    revision: number;
    title: string;
    description: string;
    target_files: string[];
  }>(
    "SELECT id, revision, title, description, target_files FROM task_revisions WHERE task_id = $1 AND revision = $2",
    [taskId, current.current_revision],
  );
  const rev = revision.rows[0];
  if (!rev) return undefined;

  const advice = await client.query<{ id: string; sha256: string }>(
    "SELECT id, sha256 FROM advice_artifacts WHERE task_id = $1 ORDER BY id",
    [taskId],
  );
  const findings = await client.query<{ id: string; kind: string; severity: string; resolved: boolean }>(
    "SELECT id, kind, severity, resolved FROM review_findings WHERE task_id = $1 ORDER BY id",
    [taskId],
  );

  const digest = sha256Hex(
    stableJson({
      revision: { id: rev.id, revision: rev.revision },
      task: { title: rev.title, description: rev.description, target_files: rev.target_files },
      route: current.route,
      advice: advice.rows,
      findings: findings.rows,
    }),
  );

  return { digest, revisionId: rev.id, revision: rev.revision, route: current.route ?? "" };
}

export type ApprovalEvaluation =
  | { ok: true; approvalId: string; digest: string; revisionId: string; route: string; approvedBy: string }
  | { ok: false; reason: string };

/** Đủ 4 điều kiện của spec §5 mới coi là hợp lệ. */
export async function evaluateApproval(client: Queryable, taskId: string): Promise<ApprovalEvaluation> {
  const current = await computeApprovalDigest(client, taskId);
  if (!current) return { ok: false, reason: "task has no revision" };
  if (!current.route) return { ok: false, reason: "task has no route yet" };

  const blockers = await client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM review_findings WHERE task_id = $1 AND severity = 'blocker' AND resolved = false",
    [taskId],
  );
  const blockerCount = blockers.rows[0]?.n ?? 0;
  if (blockerCount > 0) return { ok: false, reason: `${blockerCount} blocker finding(s) unresolved` };

  const deps = await client.query<{ depends_on_task_id: string }>(
    "SELECT depends_on_task_id FROM task_dependencies WHERE task_id = $1 AND status NOT IN ('satisfied', 'waived')",
    [taskId],
  );
  if (deps.rows.length > 0) {
    return { ok: false, reason: `${deps.rows.length} dependency(ies) not satisfied` };
  }

  const approval = await client.query<{
    id: string;
    digest: string;
    task_revision_id: string;
    route: string;
    approved_by_user_id: string;
  }>(
    `SELECT id, digest, task_revision_id, route, approved_by_user_id
       FROM approvals
      WHERE task_id = $1 AND revoked_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1`,
    [taskId],
  );
  const row = approval.rows[0];
  if (!row) return { ok: false, reason: "no approval recorded" };

  if (row.digest !== current.digest) {
    if (row.task_revision_id !== current.revisionId) {
      return { ok: false, reason: "approval targets an older revision" };
    }
    if (row.route !== current.route) {
      return { ok: false, reason: `approval targets route ${row.route}, current route is ${current.route}` };
    }
    return { ok: false, reason: "approval is stale: task inputs, advice or findings changed since it was granted" };
  }

  return {
    ok: true,
    approvalId: row.id,
    digest: row.digest,
    revisionId: row.task_revision_id,
    route: row.route,
    approvedBy: row.approved_by_user_id,
  };
}

export type GrantResult = { ok: true; digest: string } | { ok: false; reason: string };

/**
 * Ghi approval. Chỉ gọi được từ handler approve của người (đã qua requireApprover).
 * Tiến trình cook không có quyền chạm bảng approvals (xem migrations/001_init.sql).
 */
export async function grantApproval(pool: Pool, taskId: string, userId: string): Promise<GrantResult> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<{ status: string; route: string | null }>(
      "SELECT status, route FROM tasks WHERE id = $1 FOR UPDATE",
      [taskId],
    );
    const task = locked.rows[0];
    if (!task) return { ok: false, reason: "task not found" };
    if (task.status !== "awaiting_approval") {
      return { ok: false, reason: `task is ${task.status}, not awaiting_approval` };
    }
    if (!task.route) return { ok: false, reason: "task has no route yet" };

    const blockers = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM review_findings WHERE task_id = $1 AND severity = 'blocker' AND resolved = false",
      [taskId],
    );
    if ((blockers.rows[0]?.n ?? 0) > 0) {
      return { ok: false, reason: "cannot approve while blocker findings are unresolved" };
    }

    const deps = await client.query<{ depends_on_task_id: string }>(
      "SELECT depends_on_task_id FROM task_dependencies WHERE task_id = $1 AND status NOT IN ('satisfied', 'waived')",
      [taskId],
    );
    if (deps.rows.length > 0) return { ok: false, reason: "cannot approve while dependencies are unsatisfied" };

    const current = await computeApprovalDigest(client, taskId);
    if (!current) return { ok: false, reason: "task has no revision" };

    await client.query("UPDATE approvals SET revoked_at = now() WHERE task_id = $1 AND revoked_at IS NULL", [taskId]);
    await client.query(
      `INSERT INTO approvals (id, task_id, task_revision_id, route, digest, approved_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [newId(), taskId, current.revisionId, current.route, current.digest, userId],
    );
    await transitionTask(client, taskId, "approved");
    return { ok: true, digest: current.digest };
  });
}
