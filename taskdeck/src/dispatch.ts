import type { Pool } from "pg";
import { newId, withTransaction } from "./db.ts";
import type { Queryable } from "./db.ts";
import { evaluateApproval } from "./approval.ts";
import { transitionTask } from "./state.ts";

export type DispatchResult = { ok: true; runId: string } | { ok: false; reason: string };

export function runEngineLabel(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/**
 * Claim đúng một run cho một task, trong MỘT transaction.
 * Khoá hàng tasks làm hai dispatcher đồng thời nối tiếp nhau; dispatcher thứ hai
 * thấy run đang hoạt động và bị từ chối. Partial unique index ở migration là chốt thứ hai.
 */
export async function dispatchRun(pool: Pool, taskId: string, engine: string): Promise<DispatchResult> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<{ status: string; route: string | null }>(
      "SELECT status, route FROM tasks WHERE id = $1 FOR UPDATE",
      [taskId],
    );
    const task = locked.rows[0];
    if (!task) return { ok: false, reason: "task not found" };

    const active = await client.query<{ id: string }>(
      "SELECT id FROM runs WHERE task_id = $1 AND status IN ('claimed', 'running')",
      [taskId],
    );
    if (active.rows.length > 0) return { ok: false, reason: "a run is already active for this task" };

    const approval = await evaluateApproval(client, taskId);
    if (!approval.ok) return { ok: false, reason: approval.reason };

    if (task.status !== "approved") return { ok: false, reason: `task is ${task.status}, not approved` };

    await transitionTask(client, taskId, "running");
    const runId = newId();
    await client.query(
      `INSERT INTO runs (id, task_id, task_revision_id, route, status, engine, started_at)
       VALUES ($1, $2, $3, $4, 'running', $5, now())`,
      [runId, taskId, approval.revisionId, approval.route, engine],
    );
    return { ok: true, runId };
  });
}

export async function finishRun(
  client: Queryable,
  runId: string,
  outcome: { status: "succeeded" | "failed" | "killed"; exitCode: number | null; logPath?: string; diffRef?: string },
): Promise<void> {
  await client.query(
    `UPDATE runs
        SET status = $2, exit_code = $3, log_path = COALESCE($4, log_path), diff_ref = COALESCE($5, diff_ref),
            finished_at = now()
      WHERE id = $1`,
    [runId, outcome.status, outcome.exitCode, outcome.logPath ?? null, outcome.diffRef ?? null],
  );
}

/**
 * Recovery: run đang ở claimed|running nhưng không có tiến trình sống trong process này
 * và đã cũ hơn staleMs => đánh failed, đưa task về failed. KHÔNG rerun mù.
 * Truyền staleMs = 0 khi test để bắt cả run vừa tạo.
 */
export async function reconcileOrphanedRuns(
  pool: Pool,
  activeRunIds: ReadonlySet<string>,
  staleMs: number,
): Promise<string[]> {
  return withTransaction(pool, async (client) => {
    const stale = await client.query<{ id: string; task_id: string }>(
      `SELECT id, task_id
         FROM runs
        WHERE status IN ('claimed', 'running')
          AND created_at < now() - ($1::bigint * interval '1 millisecond')
        ORDER BY created_at`,
      [staleMs],
    );
    const reconciled: string[] = [];
    for (const run of stale.rows) {
      if (activeRunIds.has(run.id)) continue;
      const finished = await client.query(
        "UPDATE runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status IN ('claimed', 'running')",
        [run.id],
      );
      if (finished.rowCount === 0) continue;
      const task = await client.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1 FOR UPDATE", [
        run.task_id,
      ]);
      if (task.rows[0]?.status === "running") {
        await transitionTask(client, run.task_id, "failed");
      }
      reconciled.push(run.id);
    }
    return reconciled;
  });
}
